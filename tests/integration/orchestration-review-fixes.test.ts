import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { OrchestrationLoop, OrchestrationService } from '@jinxed/orchestration';
import { SYSTEM_PRINCIPAL_ID, TaskEngine } from '@jinxed/task-engine';
import { SEED } from '../support/api';
import { adminQuery, inScope } from '../support/tasks';
import {
  cancelOpenTasks,
  createWorkerTestEnv,
  issueToken,
  startCoWorker,
  startWorker,
  tick,
  type TestWorker,
  type WorkerTestEnv,
} from '../support/worker';
import {
  defineAgent,
  drive,
  fakePlan,
  orchestratedProject,
  orchestrationLoop,
  planRows,
  setProfile,
  startRequest,
  stateOf,
  step,
  withPlan,
} from '../support/orchestration';

// WP-07 review round 1 — regression tests on the real path (API, Postgres, scheduler tick, enrolled workers with the
// FakeHarness, production orchestration loop). Each block names the finding it reproduces.
let env: WorkerTestEnv;
let PA: string;
let workers: TestWorker[];
const engine = new TaskEngine();
const BASE_PROFILE = {
  kind: 'development',
  primary: { harness: 'fake-harness', modelFamily: 'fake-family-a' },
  coOrchestrator: { harness: 'fake-harness', modelFamily: 'fake-family-b' },
  verificationProfile: null,
};

beforeAll(async () => {
  env = await createWorkerTestEnv();
  // the only executor definition: STANDARD trust (restricted work needs HIGH)
  await defineAgent(env, {
    ref: 'rf-std',
    modelFamily: 'fake-family-x',
    capabilities: ['repo.read', 'issue.create'],
    trustLevel: 'standard',
  });
  PA = await orchestratedProject(env, 'WP07 round1', {
    profile: BASE_PROFILE,
    assignments: [{ role: 'executor', mode: 'DYNAMIC', ref: null }],
  });
  workers = [
    await startWorker(env, await issueToken(env, PA), { name: 'rf-1' }),
    await startWorker(env, await issueToken(env, PA), { name: 'rf-2' }),
    await startWorker(env, await issueToken(env, PA), { name: 'rf-3' }),
    // WP-08 review round 1 (0023): plan reviews are leased to an operator-granted Co-Orchestrator worker only
    await startCoWorker(env, PA),
  ];
}, 180_000);
afterAll(async () => {
  await env?.close();
});

const childrenOf = (requestId: string) =>
  adminQuery<{ plan_step: string; classification: string; risk_class: string }>(
    env.api.db,
    `SELECT plan_step, classification, risk_class FROM jinxed.tasks WHERE root_task_id = $1 AND id <> $1
       AND plan_id IS NOT NULL ORDER BY plan_step`,
    [requestId],
  );
const firstPlan = async (requestId: string) => (await planRows(env, requestId))[0];

describe('MAJOR 1: the plan cannot lower the trust floor / classification', () => {
  it('a restricted request with an unclassified step is NOT allocated to a standard-trust definition', async () => {
    const r = await startRequest(env, PA, {
      goal: 'FAKE restricted',
      classification: 'restricted',
      details: withPlan(fakePlan([step('a')])),
    });
    await drive(env, workers, async () => (await planRows(env, r.taskId)).length > 0);
    const p = (await firstPlan(r.taskId))!;
    expect(p.status).toBe('REJECTED');
    expect(p.reason_codes).toContain('NO_ELIGIBLE_AGENT');
    expect(await childrenOf(r.taskId)).toEqual([]);
    await cancelOpenTasks(env, PA);
  }, 120_000);

  it('a step declaring `public` does not skip the classification rule of a restricted request', async () => {
    // FIXTURE (admin, bypassing the four-eyes governance path which is not under test here): a supervised preset
    // with external issue writes enabled, so the ONLY difference between the two requests below is the classification.
    await adminQuery(
      env.api.db,
      `INSERT INTO jinxed.autonomy_profiles (organization_id, project_id, revision, preset, preset_version,
         external_enabled, external_targets, created_by)
       SELECT $2, $1, COALESCE((SELECT max(revision) FROM jinxed.autonomy_profiles WHERE project_id = $1), 0) + 1,
              'supervised', 1, true, ARRAY['issue:tracker'], $3`,
      [PA, SEED.orgs.acme.id, SEED.users.alice.id],
    );
    const details = withPlan(
      fakePlan([
        step('a', {
          classification: 'public',
          requestedCapabilities: ['issue.create'],
          toolActions: [
            { action: 'issue.create', resourceId: 'issue:tracker/new', classification: 'public' },
          ],
        }),
      ]),
    );
    const restricted = await startRequest(env, PA, {
      goal: 'FAKE restricted issue',
      classification: 'restricted',
      requestedCapabilities: ['issue.create'],
      details,
    });
    await drive(env, workers, async () => (await planRows(env, restricted.taskId)).length > 0);
    const p = (await firstPlan(restricted.taskId))!;
    expect(p.status).toBe('REJECTED');
    expect(p.reason_codes).toContain('POLICY_DENIED');
    await cancelOpenTasks(env, PA);
    // control: the identical plan for an INTERNAL request passes validation (reaches the Co review)
    const internal = await startRequest(env, PA, {
      goal: 'FAKE internal issue',
      classification: 'internal',
      requestedCapabilities: ['issue.create'],
      details,
    });
    await drive(env, workers, async () => (await planRows(env, internal.taskId)).length > 0);
    const c = (await firstPlan(internal.taskId))!;
    expect(c.reason_codes).not.toContain('POLICY_DENIED');
    expect(c.status).toBe('UNDER_REVIEW');
    await cancelOpenTasks(env, PA);
  }, 180_000);

  it('materialised children carry the effective (floored) classification and risk class', async () => {
    const r = await startRequest(env, PA, {
      goal: 'FAKE confidential',
      classification: 'confidential',
      riskClass: 'high',
      details: withPlan(
        fakePlan([
          step('a', { classification: 'public', riskClass: 'low' }),
          step('b', { parent: 'a', budget: { tokens: 500, costMicros: 0 } }),
        ]),
      ),
    });
    await drive(env, workers, async () => (await firstPlan(r.taskId))?.status === 'MATERIALIZED');
    expect(await childrenOf(r.taskId)).toEqual([
      { plan_step: 'a', classification: 'confidential', risk_class: 'high' },
      { plan_step: 'b', classification: 'confidential', risk_class: 'high' },
    ]);
    await cancelOpenTasks(env, PA);
  }, 180_000);
});

describe('MINOR: starvation, backoff, obsolete Co tasks', () => {
  it('more than 20 waiting (NEEDS_INPUT) requests do not starve a new request', async () => {
    const waiting: string[] = [];
    for (let i = 0; i < 21; i++) {
      waiting.push((await startRequest(env, PA, { goal: `FAKE fake-plan:questions ${i}` })).taskId);
    }
    const allWaiting = async () => {
      const n = await adminQuery<{ n: number }>(
        env.api.db,
        `SELECT count(*)::int AS n FROM jinxed.orchestration_plans WHERE request_task_id = ANY($1::uuid[])
           AND status = 'NEEDS_INPUT'`,
        [waiting],
      );
      return n[0]!.n === waiting.length;
    };
    await drive(env, workers, allWaiting, { rounds: 40 });
    // a waiting request is not work: a tick selects none of them
    const idle = await orchestrationLoop(env).tickOnce();
    expect(idle.totals.requests).toBe(0);
    const fresh = await startRequest(env, PA, { goal: 'FAKE fresh' });
    for (let i = 0; i < 10 && (await stateOf(env, fresh.taskId)) !== 'VERIFYING'; i++) {
      await tick(env);
      await Promise.all(workers.map((w) => w.agent.runOnce()));
    }
    expect(await stateOf(env, fresh.taskId)).toBe('VERIFYING');
    // ONE tick processes the new request although 21 older VERIFYING requests exist
    const rep = await orchestrationLoop(env).tickOnce();
    expect(rep.totals.requests).toBe(1);
    expect((await firstPlan(fresh.taskId))?.status).toBe('UNDER_REVIEW');
    await cancelOpenTasks(env, PA);
    // the sweep cancels the plans/questions of the cancelled requests
    await orchestrationLoop(env).tickOnce();
    const open = await adminQuery(
      env.api.db,
      `SELECT 1 FROM jinxed.orchestration_plans WHERE project_id = $1 AND status IN ('NEEDS_INPUT', 'UNDER_REVIEW')`,
      [PA],
    );
    expect(open).toEqual([]);
  }, 300_000);

  it('a failing request backs off and is failed (audited) after maxItemFailures; others are unaffected', async () => {
    const r = await startRequest(env, PA, { goal: 'FAKE failing' });
    const other = await startRequest(env, PA, { goal: 'FAKE healthy' });
    for (let i = 0; i < 10; i++) {
      if (
        (await stateOf(env, r.taskId)) === 'VERIFYING' &&
        (await stateOf(env, other.taskId)) === 'VERIFYING'
      )
        break;
      await tick(env);
      await Promise.all(workers.map((w) => w.agent.runOnce()));
    }
    const boom = (p: string) => {
      if (p === `reconcile:${r.taskId}`)
        throw Object.assign(new Error('fault'), { code: 'FAULT_INJECTED' });
    };
    // default backoff: the second tick does not retry the failing item
    const slow = orchestrationLoop(env, new OrchestrationService({ engine, faultHook: boom }));
    await slow.tickOnce();
    await slow.tickOnce();
    const work = () =>
      adminQuery<{ failures: number; last_error: string | null }>(
        env.api.db,
        'SELECT failures, last_error FROM jinxed.orchestration_work WHERE request_task_id = $1',
        [r.taskId],
      );
    expect(await work()).toEqual([{ failures: 1, last_error: 'FAULT_INJECTED' }]);
    expect((await firstPlan(other.taskId))?.status).toBe('UNDER_REVIEW'); // the healthy request moved on
    // no backoff, limit 3: the next two failures fail the request
    await adminQuery(
      env.api.db,
      'UPDATE jinxed.orchestration_work SET next_attempt_at = NULL WHERE request_task_id = $1',
      [r.taskId],
    );
    const fast = orchestrationLoop(
      env,
      new OrchestrationService({
        engine,
        faultHook: boom,
        itemBackoffMs: () => 0,
        maxItemFailures: 3,
      }),
    );
    await fast.tickOnce();
    expect(await stateOf(env, r.taskId)).toBe('VERIFYING');
    const last = await fast.tickOnce();
    expect(last.totals.failedItems).toBe(1);
    const t = (
      await adminQuery<{ state: string; failure_kind: string; failure_detail: string }>(
        env.api.db,
        'SELECT state, failure_kind, failure_detail FROM jinxed.tasks WHERE id = $1',
        [r.taskId],
      )
    )[0]!;
    expect(t).toMatchObject({ state: 'FAILED', failure_kind: 'INTERNAL' });
    expect(t.failure_detail).toContain('FAULT_INJECTED');
    const audit = await adminQuery(
      env.api.db,
      `SELECT 1 FROM jinxed.audit_events WHERE action = 'orchestration.request_failed' AND resource_id = $1
         AND decision = 'FAILED'`,
      [`task:${r.taskId}`],
    );
    expect(audit).toHaveLength(1);
    await cancelOpenTasks(env, PA);
  }, 180_000);

  it('a Co task whose request was settled is cancelled instead of staying VERIFYING', async () => {
    const r = await startRequest(env, PA, { goal: 'FAKE settle' });
    await drive(env, workers, async () => {
      const p = await firstPlan(r.taskId);
      return !!p?.co_task_id && (await stateOf(env, p.co_task_id)) === 'VERIFYING';
    });
    const p = (await firstPlan(r.taskId))!;
    await inScope(env.api.db.appPool, SEED.users.alice.id, PA, (s) =>
      engine.cancel(s, r.taskId, null),
    );
    const rep = await orchestrationLoop(env).tickOnce();
    expect(rep.totals.cancelled).toBe(2);
    expect((await firstPlan(r.taskId))!.status).toBe('CANCELLED');
    expect((await firstPlan(r.taskId))!.reason_codes).toContain('REQUEST_SETTLED');
    expect(await stateOf(env, p.co_task_id!)).toBe('CANCELLED');
  }, 120_000);

  it('due projects rotate: the least recently ticked project is served first', async () => {
    const Q1 = await orchestratedProject(env, 'WP07 rot 1', {
      assignments: [{ role: 'executor', mode: 'DYNAMIC', ref: null }],
    });
    const Q2 = await orchestratedProject(env, 'WP07 rot 2', {
      assignments: [{ role: 'executor', mode: 'DYNAMIC', ref: null }],
    });
    const q1w = await startWorker(env, await issueToken(env, Q1), { name: 'rot-1' });
    const q2w = await startWorker(env, await issueToken(env, Q2), { name: 'rot-2' });
    const r1 = await startRequest(env, Q1, { goal: 'FAKE rot 1' });
    const r2 = await startRequest(env, Q2, { goal: 'FAKE rot 2' });
    for (let i = 0; i < 10; i++) {
      if (
        (await stateOf(env, r1.taskId)) === 'VERIFYING' &&
        (await stateOf(env, r2.taskId)) === 'VERIFYING'
      )
        break;
      await tick(env);
      await Promise.all([q1w.agent.runOnce(), q2w.agent.runOnce()]);
    }
    // Q1 was ticked a moment ago, Q2 never: Q2 comes first
    await adminQuery(
      env.api.db,
      `INSERT INTO jinxed.orchestration_project_ticks (organization_id, project_id, last_tick_at) VALUES ($1, $2, now())`,
      [SEED.orgs.acme.id, Q1],
    );
    const loop = new OrchestrationLoop(env.api.db.appPool, new OrchestrationService({ engine }), {
      projectLimit: 1,
    });
    const due = (await loop.supervisor.dueProjects(1000)).map((d) => d.projectId);
    expect(due.indexOf(Q2)).toBeGreaterThanOrEqual(0);
    expect(due.indexOf(Q2)).toBeLessThan(due.indexOf(Q1));
    await loop.tickOnce();
    expect((await firstPlan(r2.taskId))?.status).toBe('UNDER_REVIEW');
    expect(await firstPlan(r1.taskId)).toBeUndefined();
    await loop.tickOnce();
    expect((await firstPlan(r1.taskId))?.status).toBe('UNDER_REVIEW');
    await cancelOpenTasks(env, Q1);
    await cancelOpenTasks(env, Q2);
  }, 180_000);
});

// Last: these change PA's profile revision.
describe('MAJOR 2: a stale Co approval never survives a profile change', () => {
  it('UNDER_REVIEW → profile change: the old verdict cannot bind (DB) and the plan is cancelled, nothing materialised', async () => {
    const r = await startRequest(env, PA, {
      goal: 'FAKE stale review',
      details: withPlan(fakePlan([step('a'), step('b')])),
    });
    await drive(env, workers, async () => {
      const p = await firstPlan(r.taskId);
      return !!p?.co_task_id && (await stateOf(env, p.co_task_id)) === 'VERIFYING';
    });
    const p = (await firstPlan(r.taskId))!;
    await setProfile(env, PA, { ...BASE_PROFILE, allocation: { maxPlanSteps: 1 } });
    const coAttempt = (
      await adminQuery<{ id: string }>(
        env.api.db,
        `SELECT id FROM jinxed.task_attempts WHERE task_id = $1 AND status = 'SUCCEEDED'`,
        [p.co_task_id],
      )
    )[0]!.id;
    // the database refuses to bind the (approving) verdict of the outdated revision, and to approve the plan
    const bind = await inScope(env.api.db.appPool, SYSTEM_PRINCIPAL_ID, PA, (s) =>
      s.q
        .query(
          `INSERT INTO jinxed.plan_reviews (organization_id, project_id, plan_id, plan_hash, co_task_id, co_attempt_id,
             reviewer_instance_id, reviewer_session_id, decision, created_by)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 'APPROVE', $9)`,
          [
            s.organizationId,
            PA,
            p.id,
            p.plan_hash,
            p.co_task_id,
            coAttempt,
            p.co_instance_id,
            p.co_session_id,
            SYSTEM_PRINCIPAL_ID,
          ],
        )
        .then(
          () => 'OK',
          (e: { code?: string }) => e.code,
        ),
    );
    expect(bind).toBe('JX409');
    const rep = await orchestrationLoop(env).tickOnce();
    expect(rep.totals.approved).toBe(0);
    const after = (await firstPlan(r.taskId))!;
    expect(after.status).toBe('CANCELLED');
    expect(after.reason_codes).toContain('PROFILE_REVISION_CHANGED');
    expect(await stateOf(env, r.taskId)).toBe('FAILED');
    expect(await stateOf(env, p.co_task_id!)).toBe('CANCELLED');
    expect(await childrenOf(r.taskId)).toEqual([]);
    expect(
      await adminQuery(env.api.db, 'SELECT 1 FROM jinxed.plan_reviews WHERE plan_id = $1', [p.id]),
    ).toEqual([]);
  }, 180_000);

  it('ESCALATED → profile change: the human approval is refused (409) and the plan is cancelled', async () => {
    const r = await startRequest(env, PA, {
      goal: 'FAKE stale escalation',
      details: withPlan(fakePlan([step('a')], 'fake-co:escalate')),
    });
    await drive(env, workers, async () => (await firstPlan(r.taskId))?.status === 'ESCALATED');
    const p = (await firstPlan(r.taskId))!;
    await setProfile(env, PA, { ...BASE_PROFILE, allocation: { maxPlanSteps: 2 } });
    const d = await env.api
      .as('alice')
      .post(
        `/api/v1/projects/${PA}/orchestration/plans/${p.id}/decision`,
        { decision: 'APPROVE' },
        { 'if-match': `"${p.version}"` },
      );
    expect(d.statusCode).toBe(409);
    await orchestrationLoop(env).tickOnce();
    expect((await firstPlan(r.taskId))!.status).toBe('CANCELLED');
    expect(await stateOf(env, r.taskId)).toBe('FAILED');
    expect(await childrenOf(r.taskId)).toEqual([]);
  }, 180_000);
});
