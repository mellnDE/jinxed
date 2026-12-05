import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  GlobalSupervisor,
  OrchestrationService,
  SUPERVISOR_OVERVIEW_FIELDS,
} from '@jinxed/orchestration';
import { TaskEngine, SYSTEM_PRINCIPAL_ID } from '@jinxed/task-engine';
import { withScope } from '@jinxed/persistence';
import { adminQuery } from '../support/tasks';
import { SEED } from '../support/api';
import { addMember } from '../support/governance';
import {
  createWorkerTestEnv,
  issueToken,
  startReviewers,
  startWorker,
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
  startRequest,
  stateOf,
  step,
  withPlan,
} from '../support/orchestration';

// WP-07 / G07 on the real path: API (HTTP) → task engine (Postgres, RLS) → scheduler tick → worker leases over the
// worker gateway → FakeHarness (fake planner / fake Co reviewer in a hardened container) → orchestration loop
// (proposal validation, blind Co review bound in the DB, materialisation through the task engine) → executor
// children run on workers → request COMPLETED. No model or external system is called (FakeHarness only).
let env: WorkerTestEnv;
let P1: string;
let P2: string;
let w1: TestWorker[];
let w2: TestWorker[];
const defs: Record<string, string> = {};

beforeAll(async () => {
  env = await createWorkerTestEnv();
  defs.tmpl = await defineAgent(env, { ref: 'tmpl-primary', modelFamily: 'fake-family-a' });
  defs.coP1 = await defineAgent(env, { ref: 'co-p1', modelFamily: 'fake-family-b' });
  defs.coP2 = await defineAgent(env, { ref: 'co-p2', modelFamily: 'fake-family-c' });
  defs.execStd = await defineAgent(env, {
    ref: 'exec-std',
    modelFamily: 'fake-family-x',
    capabilities: ['repo.read'],
    trustLevel: 'standard',
    regions: ['eu'],
  });
  defs.execHigh = await defineAgent(env, {
    ref: 'exec-high',
    modelFamily: 'fake-family-y',
    capabilities: ['repo.read'],
    trustLevel: 'high',
    regions: ['us'],
  });
  // P1: development profile (Co family b), EU residency → the standard EU executor.
  P1 = await orchestratedProject(env, 'WP07 P1', {
    profile: {
      kind: 'development',
      primary: { harness: 'fake', modelFamily: 'fake-family-a' },
      coOrchestrator: { harness: 'fake', modelFamily: 'fake-family-b' },
      verificationProfile: null,
      allocation: { residency: ['eu'] },
    },
    assignments: [
      { role: 'primary_orchestrator', mode: 'SHARED_TEMPLATE', ref: 'tmpl-primary' },
      { role: 'co_orchestrator', mode: 'DEDICATED', ref: 'co-p1' },
      { role: 'executor', mode: 'DYNAMIC', ref: null },
    ],
  });
  // P2: security profile (independent Co family c is mandatory), minimum trust high → the high-trust executor.
  P2 = await orchestratedProject(env, 'WP07 P2', {
    profile: {
      kind: 'security',
      primary: { harness: 'fake', modelFamily: 'fake-family-a' },
      coOrchestrator: { harness: 'fake', modelFamily: 'fake-family-c' },
      verificationProfile: null,
      allocation: { minTrust: 'high', maxPlanSteps: 3, requireIndependentCoFamily: true },
    },
    assignments: [
      { role: 'primary_orchestrator', mode: 'SHARED_TEMPLATE', ref: 'tmpl-primary' },
      { role: 'co_orchestrator', mode: 'SHARED_TEMPLATE', ref: 'co-p2' },
      { role: 'executor', mode: 'DYNAMIC', ref: null },
    ],
  });
  w1 = [
    await startWorker(env, await issueToken(env, P1), { name: 'p1-w1' }),
    await startWorker(env, await issueToken(env, P1), { name: 'p1-w2' }),
    // a request re-planned after questions may have had both planning rounds on different workers; the Co review
    // needs a worker principal that never held a planning attempt of that request (zone exclusivity, ADR-0021)
    await startWorker(env, await issueToken(env, P1), { name: 'p1-w3' }),
  ];
  w2 = [
    await startWorker(env, await issueToken(env, P2), { name: 'p2-w1' }),
    await startWorker(env, await issueToken(env, P2), { name: 'p2-w2' }),
  ];
  // WP-08: every step task is verified by principals independent of its execution TREE (review round 1: no attempt on
  // any task of the request's tree; blind: never read any of the tree's output; adversarial: neither blind reviewer
  // nor arbiter of the step, and no verification of a nested step below it — that would have shown it the plan), and
  // arbitrated by the project's Co-Orchestrator worker. P1's plan nests a step below another, so it needs three
  // reviewer workers (five: lease order decides who takes which zone first); startReviewers adds the Co worker.
  w1.push(...(await startReviewers(env, P1, { count: 5 })));
  w2.push(...(await startReviewers(env, P2)));
}, 180_000);
afterAll(async () => {
  await env?.close();
});

const done = (id: string, states: string[]) => async () => states.includes(await stateOf(env, id));

describe('G07: two projects, differently configured Primary/Co, in parallel', () => {
  let r1: Awaited<ReturnType<typeof startRequest>>;
  let r2: Awaited<ReturnType<typeof startRequest>>;

  it('plans, reviews and completes both requests in parallel through the real worker path', async () => {
    const nested = fakePlan([
      step('build', {
        requestedCapabilities: ['repo.read'],
        toolActions: [{ action: 'repo.read', resourceId: `project:${P1}/repo/main` }],
        budget: { tokens: 6000, costMicros: 0 },
      }),
      step('check', { parent: 'build', budget: { tokens: 2500, costMicros: 0 } }),
      step('docs', { dependsOn: ['build'] }),
    ]);
    [r1, r2] = await Promise.all([
      startRequest(env, P1, {
        goal: 'FAKE goal P1',
        details: withPlan(nested),
        requestedCapabilities: ['repo.read'],
      }),
      startRequest(env, P2, { goal: 'FAKE goal P2' }),
    ]);
    await drive(
      env,
      [...w1, ...w2],
      async () =>
        (await Promise.all([stateOf(env, r1.taskId), stateOf(env, r2.taskId)])).every(
          (s) => s === 'COMPLETED',
        ),
      { rounds: 30 },
    );

    for (const r of [r1, r2]) {
      const plans = await planRows(env, r.taskId);
      expect(plans.map((p) => [p.kind, p.status])).toEqual([['plan', 'MATERIALIZED']]);
      const review = await adminQuery<{
        decision: string;
        reviewer_instance_id: string;
        reviewer_session_id: string;
      }>(
        env.api.db,
        'SELECT decision, reviewer_instance_id, reviewer_session_id FROM jinxed.plan_reviews WHERE plan_id = $1',
        [plans[0]!.id],
      );
      expect(review).toEqual([
        {
          decision: 'APPROVE',
          reviewer_instance_id: r.coInstanceId,
          reviewer_session_id: plans[0]!.co_session_id,
        },
      ]);
      // Planning and review ran on different worker principals (blind zone on the request, DB-enforced).
      const holders = await adminQuery<{ zone: string; holder_id: string }>(
        env.api.db,
        `SELECT a.zone, a.holder_id FROM jinxed.task_attempts a WHERE a.task_id IN ($1, $2) AND a.status = 'SUCCEEDED'`,
        [r.taskId, plans[0]!.co_task_id],
      );
      expect(new Set(holders.map((h) => h.holder_id)).size).toBe(2);
    }
  }, 240_000);

  it('a shared template still yields separate instances, principals, sessions and contexts', async () => {
    const inst = await adminQuery<{
      id: string;
      project_id: string;
      role: string;
      principal_id: string;
      agent_definition_id: string | null;
      model_family: string;
      assignment_mode: string;
    }>(
      env.api.db,
      `SELECT id, project_id, role, principal_id, agent_definition_id, model_family, assignment_mode
       FROM jinxed.agent_instances WHERE project_id IN ($1, $2) AND status = 'ACTIVE'`,
      [P1, P2],
    );
    const primary = (p: string) =>
      inst.find((i) => i.project_id === p && i.role === 'primary_orchestrator')!;
    const co = (p: string) => inst.find((i) => i.project_id === p && i.role === 'co_orchestrator')!;
    // same template, two instances with their own principals
    expect(primary(P1).agent_definition_id).toBe(defs.tmpl);
    expect(primary(P2).agent_definition_id).toBe(defs.tmpl);
    expect(primary(P1).id).not.toBe(primary(P2).id);
    expect(primary(P1).principal_id).not.toBe(primary(P2).principal_id);
    expect(primary(P1).assignment_mode).toBe('SHARED_TEMPLATE');
    // differently configured Co per project; Co ≠ Primary
    expect(co(P1)).toMatchObject({ model_family: 'fake-family-b', assignment_mode: 'DEDICATED' });
    expect(co(P2)).toMatchObject({
      model_family: 'fake-family-c',
      assignment_mode: 'SHARED_TEMPLATE',
    });
    for (const p of [P1, P2]) expect(co(p).principal_id).not.toBe(primary(p).principal_id);
    // instance principals are agents with no memberships at all
    const principals = inst.map((i) => i.principal_id);
    const users = await adminQuery<{ kind: string; issuer: string }>(
      env.api.db,
      'SELECT kind, issuer FROM jinxed.users WHERE id = ANY($1::uuid[])',
      [principals],
    );
    expect(users.every((u) => u.kind === 'agent' && u.issuer === 'jinxed:agent-instance')).toBe(
      true,
    );
    const memberships = await adminQuery<{ n: number }>(
      env.api.db,
      `SELECT ((SELECT count(*) FROM jinxed.project_memberships WHERE user_id = ANY($1::uuid[])) +
               (SELECT count(*) FROM jinxed.org_memberships WHERE user_id = ANY($1::uuid[])))::int AS n`,
      [principals],
    );
    expect(memberships[0]!.n).toBe(0);
    // separate sessions with their own context namespaces
    const sessions = await adminQuery<{
      id: string;
      instance_id: string;
      context_id: string;
      agent_instance_id: string;
    }>(
      env.api.db,
      `SELECT s.id, s.instance_id, s.context_id, c.agent_instance_id FROM jinxed.agent_sessions s
       JOIN jinxed.contexts c ON c.id = s.context_id WHERE s.project_id IN ($1, $2)`,
      [P1, P2],
    );
    expect(new Set(sessions.map((s) => s.id)).size).toBe(sessions.length);
    expect(new Set(sessions.map((s) => s.context_id)).size).toBe(sessions.length);
    for (const s of sessions) expect(s.agent_instance_id).toBe(`instance:${s.instance_id}`);
    expect(r1.sessionId).not.toBe(r2.sessionId);
    // the per-project API lists only the project's own instances
    const list = (
      await env.api.as('alice').get(`/api/v1/projects/${P1}/orchestration/instances`)
    ).json();
    expect(
      list.items.every((i: { id: string }) => inst.find((x) => x.id === i.id)?.project_id === P1),
    ).toBe(true);
  });

  it('materialised children: routed roles/instances by allocation policy, depth and nested budget reservation', async () => {
    const kids = await adminQuery<{
      id: string;
      plan_step: string;
      parent_task_id: string;
      depth: number;
      orchestration_role: string;
      agent_instance_id: string;
      budget_id: string;
      state: string;
      requested_capabilities: string[];
    }>(
      env.api.db,
      `SELECT id, plan_step, parent_task_id, depth, orchestration_role, agent_instance_id, budget_id, state,
         requested_capabilities FROM jinxed.tasks WHERE root_task_id = $1 AND id <> $1 ORDER BY depth, plan_step`,
      [r1.taskId],
    );
    expect(kids.map((k) => [k.plan_step, k.depth, k.state])).toEqual([
      ['build', 1, 'COMPLETED'],
      ['docs', 1, 'COMPLETED'],
      ['check', 2, 'COMPLETED'],
    ]);
    const build = kids.find((k) => k.plan_step === 'build')!;
    expect(kids.find((k) => k.plan_step === 'check')!.parent_task_id).toBe(build.id);
    expect(build.parent_task_id).toBe(r1.taskId);
    // nested budgets: child budget funded by the parent task budget
    const budgets = await adminQuery<{ id: string; parent_budget_id: string }>(
      env.api.db,
      'SELECT id, parent_budget_id FROM jinxed.budgets WHERE id = ANY($1::uuid[])',
      [kids.map((k) => k.budget_id)],
    );
    const rBudget = (
      await adminQuery<{ budget_id: string }>(
        env.api.db,
        'SELECT budget_id FROM jinxed.tasks WHERE id = $1',
        [r1.taskId],
      )
    )[0]!.budget_id;
    expect(budgets.find((b) => b.id === build.budget_id)!.parent_budget_id).toBe(rBudget);
    expect(
      budgets.find((b) => b.id === kids.find((k) => k.plan_step === 'check')!.budget_id)!
        .parent_budget_id,
    ).toBe(build.budget_id);
    // allocation: P1 (residency eu) → exec-std; P2 (minTrust high) → exec-high
    const instDef = async (root: string) =>
      adminQuery<{ agent_definition_id: string }>(
        env.api.db,
        `SELECT DISTINCT i.agent_definition_id FROM jinxed.tasks t JOIN jinxed.agent_instances i ON i.id = t.agent_instance_id
         WHERE t.root_task_id = $1 AND t.id <> $1`,
        [root],
      );
    expect(await instDef(r1.taskId)).toEqual([{ agent_definition_id: defs.execStd }]);
    expect(await instDef(r2.taskId)).toEqual([{ agent_definition_id: defs.execHigh }]);
    expect(build.orchestration_role).toBe('executor');
    expect(build.requested_capabilities).toEqual(['repo.read']);
  });
});

describe('G07: Co veto, escalation, questions', () => {
  it('a Co veto blocks the request; nothing is materialised and nobody can approve it afterwards', async () => {
    const r = await startRequest(env, P1, {
      goal: 'FAKE veto',
      details: withPlan(fakePlan([], 'fake-co:veto please')),
    });
    await drive(env, w1, done(r.taskId, ['BLOCKED']));
    const [plan] = await planRows(env, r.taskId);
    expect(plan).toMatchObject({ status: 'VETOED' });
    expect(plan!.reason_codes).toContain('CO_VETO');
    expect(
      (await adminQuery(env.api.db, 'SELECT 1 FROM jinxed.tasks WHERE plan_id = $1', [plan!.id]))
        .length,
    ).toBe(0);
    const t = (
      await adminQuery<{ failure_kind: string }>(
        env.api.db,
        'SELECT failure_kind FROM jinxed.tasks WHERE id = $1',
        [r.taskId],
      )
    )[0]!;
    expect(t.failure_kind).toBe('POLICY_DENIED');
    // The owner cannot turn a Co veto into an approval (only ESCALATED plans are decidable).
    const d = await env.api.as('alice').post(
      `/api/v1/projects/${P1}/orchestration/plans/${plan!.id}/decision`,
      { decision: 'APPROVE' },
      {
        'if-match': `"${plan!.version}"`,
      },
    );
    expect(d.statusCode).toBe(409);
    expect((await planRows(env, r.taskId))[0]!.status).toBe('VETOED');
  }, 120_000);

  it('an escalation is decided by a human owner/admin only, then materialised', async () => {
    await addMember(env.api, P1, 'arno', ['contributor']);
    const r = await startRequest(env, P1, {
      goal: 'FAKE esc',
      details: withPlan(fakePlan([], 'fake-co:escalate')),
    });
    await drive(env, w1, async () => (await planRows(env, r.taskId))[0]?.status === 'ESCALATED');
    const [plan] = await planRows(env, r.taskId);
    expect(plan!.reason_codes).toContain('CO_ESCALATED');
    const url = `/api/v1/projects/${P1}/orchestration/plans/${plan!.id}/decision`;
    // a contributor (task writer) cannot decide
    const c = await env.api
      .as('arno')
      .post(url, { decision: 'APPROVE' }, { 'if-match': `"${plan!.version}"` });
    expect(c.statusCode).toBe(403);
    // stale If-Match
    const s = await env.api
      .as('alice')
      .post(url, { decision: 'APPROVE' }, { 'if-match': `"${plan!.version + 5}"` });
    expect(s.statusCode).toBe(409);
    const ok = await env.api
      .as('alice')
      .post(url, { decision: 'APPROVE' }, { 'if-match': `"${plan!.version}"` });
    expect(ok.statusCode, ok.body).toBe(200);
    expect(ok.json()).toMatchObject({ status: 'APPROVED', decidedBy: expect.any(String) });
    await drive(env, w1, done(r.taskId, ['COMPLETED']));
    expect((await planRows(env, r.taskId))[0]!.status).toBe('MATERIALIZED');
  }, 180_000);

  it('a forged Co verdict (wrong plan hash) never approves: no review row, the plan is escalated', async () => {
    const r = await startRequest(env, P1, {
      goal: 'FAKE forge',
      details: withPlan(fakePlan([], 'fake-co:forge')),
    });
    await drive(env, w1, async () => (await planRows(env, r.taskId))[0]?.status === 'ESCALATED');
    const [plan] = await planRows(env, r.taskId);
    expect(plan!.reason_codes).toContain('CO_VERDICT_HASH_MISMATCH');
    expect(
      (
        await adminQuery(env.api.db, 'SELECT 1 FROM jinxed.plan_reviews WHERE plan_id = $1', [
          plan!.id,
        ])
      ).length,
    ).toBe(0);
    expect(await stateOf(env, plan!.co_task_id!)).toBe('FAILED');
    expect(await stateOf(env, r.taskId)).toBe('VERIFYING');
    // the human rejects the escalation → the request is blocked
    const d = await env.api.as('alice').post(
      `/api/v1/projects/${P1}/orchestration/plans/${plan!.id}/decision`,
      { decision: 'REJECT' },
      {
        'if-match': `"${plan!.version}"`,
      },
    );
    expect(d.statusCode, d.body).toBe(200);
    await drive(env, w1, done(r.taskId, ['BLOCKED']));
  }, 180_000);

  it('questions → answers (question/answer events) → the Primary re-plans with the answers', async () => {
    const r = await startRequest(env, P1, { goal: 'FAKE fake-plan:questions' });
    await drive(env, w1, async () => (await planRows(env, r.taskId))[0]?.status === 'NEEDS_INPUT');
    const qs = (
      await env.api.as('alice').get(`/api/v1/projects/${P1}/orchestration/questions`)
    ).json().items as {
      id: string;
      requestTaskId: string;
      version: number;
      status: string;
    }[];
    const q = qs.find((x) => x.requestTaskId === r.taskId)!;
    expect(q.status).toBe('OPEN');
    const a = await env.api.as('alice').post(
      `/api/v1/projects/${P1}/orchestration/questions/${q.id}/answer`,
      { answer: 'module-x' },
      {
        'if-match': `"${q.version}"`,
      },
    );
    expect(a.statusCode, a.body).toBe(200);
    const again = await env.api.as('alice').post(
      `/api/v1/projects/${P1}/orchestration/questions/${q.id}/answer`,
      { answer: 'other' },
      {
        'if-match': `"${q.version + 1}"`,
      },
    );
    expect(again.statusCode).toBe(409);
    await drive(env, w1, done(r.taskId, ['COMPLETED']));
    const plans = await planRows(env, r.taskId);
    expect(plans.map((p) => p.status)).toEqual(['ANSWERED', 'MATERIALIZED']);
    const stored = (
      await env.api.as('alice').get(`/api/v1/projects/${P1}/orchestration/plans/${plans[1]!.id}`)
    ).json();
    expect(stored.plan.summary).toContain('scope=module-x');
    const feed = await adminQuery<{ type: string }>(
      env.api.db,
      `SELECT type FROM jinxed.project_events WHERE project_id = $1 AND type LIKE 'orchestration.question%'`,
      [P1],
    );
    expect(feed.map((f) => f.type)).toEqual(
      expect.arrayContaining(['orchestration.question_asked', 'orchestration.question_answered']),
    );
  }, 180_000);
});

describe('G07: Global Supervisor and recovery', () => {
  it('the supervisor sees only authorised metadata, never project content', async () => {
    const sup = new GlobalSupervisor(env.api.db.appPool);
    const rows = await sup.overview();
    const mine = rows.filter((r) => r.projectId === P1 || r.projectId === P2);
    expect(mine).toHaveLength(2);
    for (const r of rows)
      expect(Object.keys(r).sort()).toEqual([...SUPERVISOR_OVERVIEW_FIELDS].sort());
    const json = JSON.stringify(rows);
    for (const secret of ['WP07 P1', 'FAKE goal P1', 'FAKE plan', 'module-x', 'fake-co']) {
      expect(json).not.toContain(secret);
    }
    expect(mine.find((r) => r.projectId === P1)!.activeInstances).toBeGreaterThanOrEqual(2);
    // Without a project scope the system principal reads no project content at all (RLS).
    const leaked = await withScope(
      env.api.db.appPool,
      { principalId: SYSTEM_PRINCIPAL_ID },
      async (q) => ({
        plans: (await q.query('SELECT id FROM jinxed.orchestration_plans')).rowCount,
        tasks: (await q.query('SELECT id FROM jinxed.tasks')).rowCount,
        questions: (await q.query('SELECT id FROM jinxed.orchestration_questions')).rowCount,
        projects: (await q.query('SELECT name FROM jinxed.projects')).rowCount,
      }),
    );
    expect(leaked).toEqual({ plans: 0, tasks: 0, questions: 0, projects: 0 });
    // Humans cannot call the supervisor functions.
    const human = await withScope(
      env.api.db.appPool,
      { principalId: SEED.users.alice.id, organizationId: SEED.orgs.acme.id },
      async (q) =>
        q
          .query('SELECT * FROM jinxed.supervisor_project_overview()')
          .catch((e: { code: string }) => e.code),
    );
    expect(human).toBe('JX403');
  });

  it('plans persist in the DB and a restarted orchestration loop resumes them', async () => {
    const r = await startRequest(env, P2, { goal: 'FAKE restart' });
    await drive(env, w2, async () => (await planRows(env, r.taskId))[0]?.status === 'UNDER_REVIEW');
    // "restart": a brand-new service/loop object with no in-memory state
    const fresh = orchestrationLoop(env, new OrchestrationService({ engine: new TaskEngine() }));
    await drive(env, w2, done(r.taskId, ['COMPLETED']), { loop: fresh });
    expect((await planRows(env, r.taskId)).map((p) => p.status)).toEqual(['MATERIALIZED']);
  }, 180_000);
});
