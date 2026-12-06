import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { SEED, withScope } from '@jinxed/persistence';
import { addMember } from '../support/governance';
import { adminQuery } from '../support/tasks';
import {
  createTask,
  createWorkerTestEnv,
  issueToken,
  projectWithBudget,
  startWorker,
  tick,
  type TestWorker,
  type WorkerTestEnv,
} from '../support/worker';

// WP-09 review round 1 (M3a): the WP-09 read models (global overview, sessions, Deep Inspection, task graph, global
// activity) on the real path, as a PENDING HUMAN BLIND REVIEWER: no count, id or text of the subject tree may reach
// it. Also covers the broker tables that had no RESTRICTIVE blind policy before migration 0029 (action_requests,
// action_executions, approvals, budget_reservations) and pins the documented project-level tables (agent_instances,
// budgets: no task linkage, no subject content).
let env: WorkerTestEnv;
let P: string;
let exec: TestWorker;
const ORG = SEED.orgs.acme.id;
const VERA = SEED.users.vera.id;
const ALICE = SEED.users.alice.id;
const GOAL = 'fake-scenario:success wp09 blind read-model subject';

beforeAll(async () => {
  env = await createWorkerTestEnv();
  P = await projectWithBudget(env, 'WP09 blind read models');
  // reviewer: may decide approvals in general (WP-09 review round 2 m1 checks the blind refusal in the DB)
  await addMember(env.api, P, 'vera', ['viewer', 'reviewer']);
  exec = await startWorker(env, await issueToken(env, P), { name: 'wp09-blind-exec' });
}, 120_000);
afterAll(async () => {
  await env?.close();
});

const scoped = <T>(principalId: string, fn: (q: pg.PoolClient) => Promise<T>) =>
  withScope(env.api.db.appPool, { principalId, organizationId: ORG, projectIds: [P] }, (q) =>
    fn(q as pg.PoolClient),
  );

describe('WP-09 read models: a pending blind reviewer sees nothing of its subject tree', () => {
  it('overview, sessions, session detail, task graph, activity and the broker tables', async () => {
    // subject to VERIFYING, candidate frozen, vera assigned as the blind reviewer
    const S = await createTask(env, P, GOAL);
    await tick(env);
    expect((await exec.agent.runOnce())?.taskId).toBe(S);
    await tick(env);
    const run = (
      await adminQuery<{ id: string }>(
        env.api.db,
        `SELECT id FROM jinxed.verification_runs WHERE subject_task_id = $1 AND status = 'OPEN'`,
        [S],
      )
    )[0]!;
    const assigned = await env.api
      .as('alice')
      .post(`/api/v1/projects/${P}/verification/runs/${run.id}/reviewers`, { reviewerId: VERA });
    expect(assigned.statusCode, assigned.body).toBe(201);
    const visibleTask = await createTask(env, P, 'unrelated task stays visible');

    const attempt = (
      await adminQuery<{ id: string }>(
        env.api.db,
        'SELECT id FROM jinxed.task_attempts WHERE task_id = $1',
        [S],
      )
    )[0]!.id;
    // budget reservations of the subject's attempt exist (real path)
    const reservations = await adminQuery<{ c: number }>(
      env.api.db,
      'SELECT count(*)::int AS c FROM jinxed.budget_reservations WHERE task_id = $1',
      [S],
    );
    expect(reservations[0]!.c).toBeGreaterThan(0);
    // plant a tool action of the subject's attempt with a PENDING approval and an execution (admin fixture: the
    // fake harness raises no approval-gated action)
    const requestId = randomUUID();
    const c0 = new pg.Client({ connectionString: env.api.db.adminUrl });
    await c0.connect();
    try {
      await c0.query('BEGIN');
      await c0.query(`SET LOCAL session_replication_role = 'replica'`);
      await c0.query(
        `INSERT INTO jinxed.action_requests (id, organization_id, project_id, principal_id, task_id, attempt_id,
           action, resource_id, payload_hash, risk_class, classification, idempotency_key, decision,
           policy_revision, reason_codes)
         VALUES ($1, $2, $3, $4, $5, $6, 'repo.push', 'blind-subject-resource', repeat('b', 64), 'high',
           'internal', $7, 'REQUIRE_APPROVAL', 'r1', '{}')`,
        [requestId, ORG, P, ALICE, S, attempt, `blind-${randomUUID()}`],
      );
      await c0.query(
        `INSERT INTO jinxed.approvals (organization_id, project_id, action_request_id, action, resource_id,
           payload_hash, policy_revision, risk_class, requested_by, expires_at)
         VALUES ($1, $2, $3, 'repo.push', 'blind-subject-resource', repeat('b', 64), 'r1', 'high', $4,
           now() + interval '1 hour')`,
        [ORG, P, requestId, ALICE],
      );
      await c0.query(
        `INSERT INTO jinxed.action_executions (organization_id, project_id, action_request_id, idempotency_key,
           action, resource_id, payload_hash, executor, executed_by, status, result_digest, policy_revision)
         VALUES ($1, $2, $3, $4, 'repo.push', 'blind-subject-resource', repeat('b', 64), 'fake.blind', $5,
           'SUCCEEDED', repeat('c', 64), 'r1')`,
        [ORG, P, requestId, `blind-exec-${randomUUID()}`, ALICE],
      );
      await c0.query('COMMIT');
    } finally {
      await c0.end();
    }

    // the subject tree as blind_hidden_tasks_for computes it (root tree + verification tasks about it; vera holds
    // no attempt)
    const hidden = (
      await adminQuery<{ id: string }>(
        env.api.db,
        `SELECT t.id FROM jinxed.tasks t, jinxed.tasks s WHERE s.id = $1 AND t.project_id = s.project_id
           AND (t.root_task_id = s.root_task_id OR t.verification_subject_id IN
                (SELECT id FROM jinxed.tasks WHERE root_task_id = s.root_task_id))`,
        [S],
      )
    ).map((r) => r.id);
    expect(hidden).toContain(S);
    expect(hidden).not.toContain(visibleTask);
    const hiddenAttempts = (
      await adminQuery<{ id: string }>(
        env.api.db,
        'SELECT id FROM jinxed.task_attempts WHERE task_id = ANY($1::uuid[])',
        [hidden],
      )
    ).map((r) => r.id);
    expect(hiddenAttempts).toContain(attempt);
    const secrets = [S, ...hidden, ...hiddenAttempts, GOAL, 'blind-subject-resource'];
    const clean = (body: string) => {
      for (const s of secrets) expect(body).not.toContain(s);
    };

    const vera = env.api.as('vera');
    const alice = env.api.as('alice');

    // ---- broker tables (runtime role, vera's scope vs alice's)
    const count = (who: string) =>
      scoped(who, async (q) => ({
        requests: (await q.query('SELECT 1 FROM jinxed.action_requests WHERE id = $1', [requestId]))
          .rowCount,
        approvals: (
          await q.query('SELECT 1 FROM jinxed.approvals WHERE action_request_id = $1', [requestId])
        ).rowCount,
        executions: (
          await q.query('SELECT 1 FROM jinxed.action_executions WHERE action_request_id = $1', [
            requestId,
          ])
        ).rowCount,
        reservations: (
          await q.query(
            'SELECT 1 FROM jinxed.budget_reservations WHERE task_id = ANY($1::uuid[])',
            [hidden],
          )
        ).rowCount,
      }));
    expect(await count(ALICE)).toEqual({
      requests: 1,
      approvals: 1,
      executions: 1,
      reservations: expect.any(Number),
    });
    expect((await count(ALICE)).reservations).toBeGreaterThan(0);
    expect(await count(VERA)).toEqual({
      requests: 0,
      approvals: 0,
      executions: 0,
      reservations: 0,
    });

    // ---- global overview: counts exclude the subject tree, nothing of it is named
    const ov = await vera.get('/api/v1/global/overview');
    expect(ov.statusCode, ov.body).toBe(200);
    clean(ov.body);
    const agg = (
      ov.json().portfolio as {
        id: string;
        aggregates: {
          tasks: { total: number; byState: Record<string, number> };
          openApprovals: number;
          activeAgents: number;
          budget: { limit: { tokens: number } } | null;
          usage: { records: number };
          verification: Record<string, number>;
        };
      }[]
    ).find((p) => p.id === P)!.aggregates;
    const allTasks = await adminQuery<{ id: string }>(
      env.api.db,
      'SELECT id FROM jinxed.tasks WHERE project_id = $1',
      [P],
    );
    expect(agg.tasks.total).toBe(allTasks.filter((t) => !hidden.includes(t.id)).length);
    expect(agg.tasks.byState.VERIFYING ?? 0).toBe(0);
    const aliceAgg = (
      (await alice.get('/api/v1/global/overview')).json().portfolio as {
        id: string;
        aggregates: { tasks: { total: number }; openApprovals: number; usage: { records: number } };
      }[]
    ).find((p) => p.id === P)!.aggregates;
    expect(aliceAgg.openApprovals).toBe(1); // the planted approval is real and pending...
    expect(agg.openApprovals).toBe(0); // ...but not to the blind reviewer
    expect(aliceAgg.tasks.total).toBeGreaterThan(agg.tasks.total);
    const usageVisible = await adminQuery<{ c: number }>(
      env.api.db,
      `SELECT count(*)::int AS c FROM jinxed.usage_records WHERE project_id = $1
         AND (task_id IS NULL OR NOT (task_id = ANY($2::uuid[])))`,
      [P, hidden],
    );
    expect(agg.usage.records).toBe(usageVisible[0]!.c);
    expect(agg.verification).toEqual({
      open: 0,
      escalated: 0,
      accepted: 0,
      rejectedOrBlocked: 0,
      invalidated: 0,
    });
    // project-level tables (documented, ADR-0025): the root budget and the active agent count carry no task
    // linkage and no subject content — same for every member
    const root = await adminQuery<{ limit_tokens: string }>(
      env.api.db,
      `SELECT limit_tokens FROM jinxed.budgets WHERE project_id = $1 AND parent_budget_id IS NULL
        ORDER BY created_at LIMIT 1`,
      [P],
    );
    expect(agg.budget?.limit.tokens).toBe(Number(root[0]!.limit_tokens));
    const agents = await adminQuery<{ c: number }>(
      env.api.db,
      `SELECT count(*)::int AS c FROM jinxed.agent_instances WHERE project_id = $1 AND status = 'ACTIVE'`,
      [P],
    );
    expect(agg.activeAgents).toBe(agents[0]!.c);

    // ---- sessions (project + global): none of the subject tree's attempts
    const sessions = await vera.get(`/api/v1/projects/${P}/sessions`);
    expect(sessions.statusCode, sessions.body).toBe(200);
    clean(sessions.body);
    expect(
      ((await alice.get(`/api/v1/projects/${P}/sessions`)).json().items as { id: string }[]).map(
        (s) => s.id,
      ),
    ).toContain(attempt);
    const global = await vera.get('/api/v1/global/sessions?limit=200');
    expect(global.statusCode).toBe(200);
    clean(global.body);

    // ---- Deep Inspection: identical to a missing session
    const ghost = randomUUID();
    const nf = async (url: string) => {
      const r = await vera.get(url);
      expect(r.statusCode).toBe(404);
      const b = r.json() as { error: Record<string, unknown> };
      delete b.error.requestId;
      return b;
    };
    expect(await nf(`/api/v1/projects/${P}/sessions/${attempt}`)).toEqual(
      await nf(`/api/v1/projects/${P}/sessions/${ghost}`),
    );
    expect((await alice.get(`/api/v1/projects/${P}/sessions/${attempt}`)).statusCode).toBe(200);

    // ---- task graph: the subject tree is omitted, the unrelated task stays
    const graph = await vera.get(`/api/v1/projects/${P}/task-graph`);
    expect(graph.statusCode, graph.body).toBe(200);
    clean(graph.body);
    expect((graph.json().nodes as { id: string }[]).map((x) => x.id)).toContain(visibleTask);

    // ---- activity (global and filtered to the project)
    for (const url of ['/api/v1/global/activity', `/api/v1/global/activity?projectId=${P}`]) {
      const a = await vera.get(url);
      expect(a.statusCode, a.body).toBe(200);
      clean(a.body);
    }
    expect((await alice.get(`/api/v1/global/activity?projectId=${P}`)).body).toContain(S);

    // ---- m1 (round 2): deciding it is refused exactly like a missing approval (approval_decide re-checks the
    // blind lock in the DB; the API's authz alone would let a reviewer through)
    const approvalId = (
      await adminQuery<{ id: string; version: number }>(
        env.api.db,
        'SELECT id, version FROM jinxed.approvals WHERE action_request_id = $1',
        [requestId],
      )
    )[0]!;
    const decide = async (id: string) => {
      const r = await vera.post(
        `/api/v1/projects/${P}/approvals/${id}/approve`,
        { note: 'blind reviewer tries' },
        {
          'if-match': `"${approvalId.version}"`,
          'idempotency-key': `blind-decide-${randomUUID()}`,
        },
      );
      const b = r.json() as { error: Record<string, unknown> };
      delete b.error.requestId;
      return { status: r.statusCode, b };
    };
    // directly at the definer (runtime role, vera's scope): refused as not found, never a role error
    await expect(
      scoped(VERA, (q) =>
        q.query('SELECT jinxed.approval_decide($1, $2, $3, true, $4, $5)', [
          ORG,
          P,
          approvalId.id,
          approvalId.version,
          'blind reviewer tries',
        ]),
      ),
    ).rejects.toMatchObject({ code: 'JX404' });
    const mine = await decide(approvalId.id);
    expect(mine.status).toBe(404);
    expect(mine).toEqual(await decide(randomUUID()));
    expect(
      (
        await adminQuery<{ status: string }>(
          env.api.db,
          'SELECT status FROM jinxed.approvals WHERE id = $1',
          [approvalId.id],
        )
      )[0]!.status,
    ).toBe('requested');

    // ---- m-c (round 3): revoking is refused the same way, even with project_admin (who may revoke any approval).
    // Fixture: vera is temporarily project_admin (admin role change, restored below).
    const setRoles = (roles: string[]) =>
      adminQuery(
        env.api.db,
        'UPDATE jinxed.project_memberships SET roles = $3 WHERE project_id = $1 AND user_id = $2',
        [P, VERA, roles],
      );
    await setRoles(['viewer', 'reviewer', 'project_admin']);
    try {
      await expect(
        scoped(VERA, (q) =>
          q.query('SELECT jinxed.approval_revoke($1, $2, $3, $4)', [
            ORG,
            P,
            approvalId.id,
            approvalId.version,
          ]),
        ),
      ).rejects.toMatchObject({ code: 'JX404' });
      const revoke = async (id: string) => {
        const r = await vera.post(
          `/api/v1/projects/${P}/approvals/${id}/revoke`,
          { note: 'blind reviewer tries to revoke' },
          {
            'if-match': `"${approvalId.version}"`,
            'idempotency-key': `blind-revoke-${randomUUID()}`,
          },
        );
        const b = r.json() as { error: Record<string, unknown> };
        delete b.error.requestId;
        return { status: r.statusCode, b };
      };
      const rv = await revoke(approvalId.id);
      expect(rv.status).toBe(404);
      expect(rv).toEqual(await revoke(randomUUID()));
    } finally {
      await setRoles(['viewer', 'reviewer']);
    }
    expect(
      (
        await adminQuery<{ status: string }>(
          env.api.db,
          'SELECT status FROM jinxed.approvals WHERE id = $1',
          [approvalId.id],
        )
      )[0]!.status,
    ).toBe('requested');

    // ---- approvals API: the pending approval of the subject's action is not listed
    const ap = await vera.get(`/api/v1/projects/${P}/approvals`);
    if (ap.statusCode === 200) clean(ap.body);
    else expect([403, 404]).toContain(ap.statusCode);
  });
});
