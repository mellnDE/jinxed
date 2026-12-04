import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { GatewayError } from '@jinxed/worker-runtime';
import { SYSTEM_PRINCIPAL_ID, TaskEngine } from '@jinxed/task-engine';
import { withScope, type Queryable } from '@jinxed/persistence';
import { SEED } from '../support/api';
import { addMember } from '../support/governance';
import { ACME, adminQuery, inScope } from '../support/tasks';
import {
  createTask,
  createWorkerTestEnv,
  issueToken,
  startWorker,
  tick,
  type TestWorker,
  type WorkerTestEnv,
} from '../support/worker';
import {
  defineAgent,
  drive,
  orchestratedProject,
  planRows,
  startRequest,
} from '../support/orchestration';

// WP-07 security: the database (not only the service) refuses every shortcut around the orchestration rules —
// replayed as the runtime role jinxed_app with humans, the system principal and worker principals in scope.
let env: WorkerTestEnv;
let P: string;
let OTHER: string;
let w: TestWorker;
let R: string; // request task (VERIFYING, plan UNDER_REVIEW: only one worker, so the Co task cannot be leased)
let plan: Awaited<ReturnType<typeof planRows>>[number];
const ALICE = SEED.users.alice.id;
const ARNO = SEED.users.arno.id;
const engine = new TaskEngine();

const as = <T>(who: string, fn: (q: Queryable) => Promise<T>, project = P) =>
  inScope(env.api.db.appPool, who, project, (s) => fn(s.q));
const code = (p: Promise<unknown>) =>
  p.then(
    () => 'OK',
    (e: { code?: string }) => e.code ?? 'ERR',
  );

beforeAll(async () => {
  env = await createWorkerTestEnv();
  await defineAgent(env, { ref: 'sec-exec', modelFamily: 'fake-family-x' });
  const assignments = [{ role: 'executor', mode: 'DYNAMIC' as const, ref: null }];
  P = await orchestratedProject(env, 'WP07 sec', { assignments });
  OTHER = await orchestratedProject(env, 'WP07 sec other', { assignments });
  await addMember(env.api, P, 'arno', ['contributor']);
  w = await startWorker(env, await issueToken(env, P), { name: 'sec-1' });
  R = (await startRequest(env, P, { goal: 'FAKE security' })).taskId;
  await drive(env, [w], async () => (await planRows(env, R))[0]?.status === 'UNDER_REVIEW');
  plan = (await planRows(env, R))[0]!;
}, 180_000);
afterAll(async () => {
  await env?.close();
});

describe('plans and reviews cannot be forged or approved around the Co', () => {
  it('humans cannot insert or update plans or reviews (RLS: system only)', async () => {
    expect(
      await code(
        as(ALICE, (q) =>
          q.query(
            `INSERT INTO jinxed.orchestration_plans (organization_id, project_id, request_task_id, round, source_attempt_id,
               primary_instance_id, primary_session_id, profile_revision, kind, status, proposal_digest, created_by)
             SELECT organization_id, project_id, request_task_id, 9, gen_random_uuid(), primary_instance_id,
               primary_session_id, profile_revision, 'invalid', 'REJECTED', proposal_digest, $1
             FROM jinxed.orchestration_plans WHERE id = $2`,
            [ALICE, plan.id],
          ),
        ),
      ),
    ).toBe('42501');
    const upd = await as(ALICE, (q) =>
      q.query(
        `UPDATE jinxed.orchestration_plans SET status = 'APPROVED', version = version + 1 WHERE id = $1`,
        [plan.id],
      ),
    );
    expect(upd.rowCount).toBe(0);
    expect(
      await code(
        as(ALICE, (q) =>
          q.query(
            `INSERT INTO jinxed.plan_reviews (organization_id, project_id, plan_id, plan_hash, co_task_id, co_attempt_id,
               reviewer_instance_id, reviewer_session_id, decision, created_by)
             SELECT p.organization_id, p.project_id, p.id, p.plan_hash, p.co_task_id, p.source_attempt_id,
               p.co_instance_id, p.co_session_id, 'APPROVE', $1 FROM jinxed.orchestration_plans p WHERE p.id = $2`,
            [ALICE, plan.id],
          ),
        ),
      ),
    ).toBe('42501');
  });

  it('even the system principal cannot approve without the bound Co verdict, nor bind a verdict of the wrong attempt', async () => {
    const sys = <T>(fn: (q: Queryable) => Promise<T>) => as(SYSTEM_PRINCIPAL_ID, fn);
    expect(
      await code(
        sys((q) =>
          q.query(
            `UPDATE jinxed.orchestration_plans SET status = 'APPROVED', version = version + 1 WHERE id = $1`,
            [plan.id],
          ),
        ),
      ),
    ).toBe('JX409');
    // a "review" from the PLANNING attempt (the Primary approving itself)
    expect(
      await code(
        sys((q) =>
          q.query(
            `INSERT INTO jinxed.plan_reviews (organization_id, project_id, plan_id, plan_hash, co_task_id, co_attempt_id,
               reviewer_instance_id, reviewer_session_id, decision, created_by)
             SELECT p.organization_id, p.project_id, p.id, p.plan_hash, p.co_task_id, p.source_attempt_id,
               p.co_instance_id, p.co_session_id, 'APPROVE', $1 FROM jinxed.orchestration_plans p WHERE p.id = $2`,
            [SYSTEM_PRINCIPAL_ID, plan.id],
          ),
        ),
      ),
    ).toBe('JX409');
    // a review for a different hash / by the Primary instance
    for (const [col, val] of [
      ['plan_hash', `'${'0'.repeat(64)}'`],
      ['reviewer_instance_id', 'p.primary_instance_id'],
    ] as const) {
      const sql = `INSERT INTO jinxed.plan_reviews (organization_id, project_id, plan_id, plan_hash, co_task_id,
          co_attempt_id, reviewer_instance_id, reviewer_session_id, decision, created_by)
        SELECT p.organization_id, p.project_id, p.id, ${col === 'plan_hash' ? val : 'p.plan_hash'}, p.co_task_id,
          p.source_attempt_id, ${col === 'reviewer_instance_id' ? val : 'p.co_instance_id'}, p.co_session_id, 'APPROVE', $1
        FROM jinxed.orchestration_plans p WHERE p.id = $2`;
      expect(await code(sys((q) => q.query(sql, [SYSTEM_PRINCIPAL_ID, plan.id])))).toBe('JX409');
    }
    // immutable plan content
    expect(
      await code(
        sys((q) =>
          q.query(
            `UPDATE jinxed.orchestration_plans SET plan_hash = $2, status = 'ESCALATED', version = version + 1 WHERE id = $1`,
            [plan.id, 'a'.repeat(64)],
          ),
        ),
      ),
    ).toBe('42501'); // no column privilege (and the guard would refuse it: JX409)
    expect((await planRows(env, R))[0]!.status).toBe('UNDER_REVIEW');
  });

  it('a plan under review cannot be decided by anyone; an escalation only by a human owner/admin', async () => {
    const decide = (who: string) =>
      as(who, (q) =>
        q.query('SELECT jinxed.orchestration_plan_decide($1, $2, $3, true, $4)', [
          ACME,
          P,
          plan.id,
          plan.version,
        ]),
      );
    expect(await code(decide(ALICE))).toBe('JX409'); // UNDER_REVIEW
    // escalate legitimately (system), then: contributor refused, system refused, owner allowed
    await as(SYSTEM_PRINCIPAL_ID, (q) =>
      q.query(
        `UPDATE jinxed.orchestration_plans SET status = 'ESCALATED', version = version + 1 WHERE id = $1`,
        [plan.id],
      ),
    );
    const v = plan.version + 1;
    const decide2 = (who: string) =>
      as(who, (q) =>
        q.query('SELECT jinxed.orchestration_plan_decide($1, $2, $3, true, $4)', [
          ACME,
          P,
          plan.id,
          v,
        ]),
      );
    expect(await code(decide2(ARNO))).toBe('42501');
    expect(await code(decide2(SYSTEM_PRINCIPAL_ID))).toBe('42501');
    // the system cannot "approve" an escalation by a plain UPDATE either (decided_by must be the human caller)
    expect(
      await code(
        as(SYSTEM_PRINCIPAL_ID, (q) =>
          q.query(
            `UPDATE jinxed.orchestration_plans SET status = 'APPROVED', decided_by = $2, decided_at = now(),
               version = version + 1 WHERE id = $1`,
            [plan.id, ALICE],
          ),
        ),
      ),
    ).toMatch(/^(42501|JX409)$/);
    expect(await code(decide2(ALICE))).toBe('OK');
    const after = (await planRows(env, R))[0]!;
    expect(after.status).toBe('APPROVED');
  });
});

describe('orchestration tasks, instances and events cannot be forged', () => {
  const engineScope = (q: Queryable, who: string, project = P) => ({
    q,
    organizationId: ACME,
    projectId: project,
    actorId: who,
  });

  it('a member cannot create co-review or plan tasks, nor a request for another role/project instance', async () => {
    const inst = await adminQuery<{ id: string; role: string; project_id: string }>(
      env.api.db,
      `SELECT id, role, project_id FROM jinxed.agent_instances WHERE project_id = $1 AND status = 'ACTIVE'`,
      [P],
    );
    const coInst = inst.find((i) => i.role === 'co_orchestrator')!.id;
    const primInst = inst.find((i) => i.role === 'primary_orchestrator')!.id;
    const base = {
      title: 'forged',
      kind: 'general' as const,
      input: { goal: 'forged' },
      acceptanceCriteria: ['x'],
      budget: { tokens: 1000, costMicros: 0 },
    };
    // forged Co-review task (would let a member pick the reviewer)
    expect(
      await code(
        as(ALICE, (q) =>
          engine.createTask(engineScope(q, ALICE), {
            ...base,
            zone: 'B_BLIND',
            verificationSubjectId: R,
            orchestration: { role: 'co_orchestrator', agentInstanceId: coInst },
          }),
        ),
      ),
    ).toBe('42501');
    // forged plan-step task
    expect(
      await code(
        as(ALICE, (q) =>
          engine.createTask(engineScope(q, ALICE), {
            ...base,
            orchestration: {
              role: 'executor',
              agentInstanceId: primInst,
              planId: plan.id,
              planStep: 'x',
            },
          }),
        ),
      ),
    ).toBe('42501');
    // primary request bound to the Co instance (role mismatch)
    expect(
      await code(
        as(ALICE, (q) =>
          engine.createTask(engineScope(q, ALICE), {
            ...base,
            orchestration: {
              role: 'primary_orchestrator',
              agentInstanceId: coInst,
              profileRevision: 2,
            },
          }),
        ),
      ),
    ).toBe('JX409');
    // primary request of ANOTHER project's instance
    const otherInst = (
      await as(
        ALICE,
        (q) =>
          q.query<{ o_instance_id: string; o_role: string }>(
            'SELECT o_instance_id, o_role FROM jinxed.orchestration_instances_ensure($1, $2)',
            [ACME, OTHER],
          ),
        OTHER,
      )
    ).rows.find((r) => r.o_role === 'primary_orchestrator')!.o_instance_id;
    expect(
      await code(
        as(ALICE, (q) =>
          engine.createTask(engineScope(q, ALICE), {
            ...base,
            orchestration: {
              role: 'primary_orchestrator',
              agentInstanceId: otherInst,
              profileRevision: 2,
            },
          }),
        ),
      ),
    ).toMatch(/^(23503|JX409)$/);
  });

  it('orchestration columns are immutable and orchestration feed events cannot be written by the runtime role', async () => {
    expect(
      await code(
        as(ALICE, (q) =>
          q.query('UPDATE jinxed.tasks SET orchestration_role = NULL WHERE id = $1', [R]),
        ),
      ),
    ).toBe('42501');
    expect(
      await code(
        as(ALICE, (q) => q.query('UPDATE jinxed.tasks SET plan_id = NULL WHERE id = $1', [R])),
      ),
    ).toBe('42501');
    for (const type of [
      'orchestration.plan_approved',
      'orchestration.co_reviewed',
      'session.started',
    ]) {
      expect(
        await code(
          as(ALICE, (q) =>
            q.query(
              `INSERT INTO jinxed.project_events (organization_id, project_id, type, actor_id, aggregate_id, correlation_id)
               VALUES ($1, $2, $3, $4, gen_random_uuid(), 'x')`,
              [ACME, P, type, ALICE],
            ),
          ),
        ),
      ).toBe('42501');
    }
    // instances/sessions are written by definers only
    expect(
      await code(
        as(ALICE, (q) =>
          q.query(
            `UPDATE jinxed.agent_instances SET status = 'RETIRED', retired_at = now() WHERE project_id = $1`,
            [P],
          ),
        ),
      ),
    ).toBe('42501');
  });

  it('system-only definers refuse humans; non-members see no orchestration data', async () => {
    const human = (sql: string, params: unknown[]) => code(as(ALICE, (q) => q.query(sql, params)));
    expect(await human('SELECT * FROM jinxed.agent_definition_usage($1, $2)', [ACME, P])).toBe(
      '42501',
    );
    expect(
      await human('SELECT jinxed.agent_instance_allocate($1, $2, $3, gen_random_uuid(), $4, 1)', [
        ACME,
        P,
        'executor',
        'DYNAMIC',
      ]),
    ).toBe('42501');
    expect(await human('SELECT * FROM jinxed.supervisor_project_overview()', [])).toBe('JX403');
    expect(await human('SELECT * FROM jinxed.orchestration_due_projects(10)', [])).toBe('JX403');
    // a viewer cannot ensure instances (not a task writer)
    await addMember(env.api, P, 'vera', ['viewer']);
    expect(
      await code(
        as(SEED.users.vera.id, (q) =>
          q.query('SELECT * FROM jinxed.orchestration_instances_ensure($1, $2)', [ACME, P]),
        ),
      ),
    ).toBe('42501');
    // bob (other org) sees nothing through the API or the DB
    for (const path of ['plans', 'questions', 'instances']) {
      expect(
        (await env.api.as('bob').get(`/api/v1/projects/${P}/orchestration/${path}`)).statusCode,
      ).toBe(404);
    }
    const bobView = await withScope(
      env.api.db.appPool,
      { principalId: SEED.users.bob.id, organizationId: SEED.orgs.globex.id, projectIds: [P] },
      async (q) => ({
        plans: (await q.query('SELECT 1 FROM jinxed.orchestration_plans')).rowCount,
        instances: (await q.query('SELECT 1 FROM jinxed.agent_instances')).rowCount,
        defs: (await q.query('SELECT 1 FROM jinxed.agent_definitions')).rowCount,
      }),
    );
    expect(bobView).toEqual({ plans: 0, instances: 0, defs: 0 });
  });

  it('the worker gateway refuses a proposal on a non-orchestration task (audited)', async () => {
    const t = await createTask(env, P, 'fake-scenario:success plain task');
    await tick(env);
    const acq = await w.client.acquire(30, P);
    expect(acq?.lease.taskId).toBe(t);
    await w.client.start(acq!.lease);
    const lease = {
      projectId: P,
      taskId: t,
      attemptId: acq!.lease.attemptId,
      fencingToken: acq!.lease.fencingToken,
    };
    const err = await w.client
      .report({
        lease,
        outcome: 'succeeded',
        output: {
          summary: 'x',
          artifacts: [],
          rejectedOutputs: [],
          proposal: { schemaVersion: 1, kind: 'plan' },
        },
        criteria: [true, true],
        usage: null,
      })
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(GatewayError);
    expect((err as GatewayError).status).toBe(400);
    const denied = await adminQuery(
      env.api.db,
      `SELECT 1 FROM jinxed.audit_events WHERE action = 'task.report' AND decision = 'DENY'
         AND 'PROPOSAL_NOT_ORCHESTRATION_TASK' = ANY(reason_codes)`,
    );
    expect(denied.length).toBeGreaterThan(0);
  });
});
