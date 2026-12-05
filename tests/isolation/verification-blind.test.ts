import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { appendAuditEvent } from '@jinxed/audit';
import { SEED, withScope } from '@jinxed/persistence';
import { parseSse } from '../support/api';
import { addMember } from '../support/governance';
import { adminQuery } from '../support/tasks';
import {
  createTask,
  createWorkerTestEnv,
  issueToken,
  projectWithBudget,
  settleVerification,
  startReviewers,
  startWorker,
  taskRow,
  tick,
  type TestWorker,
  type WorkerTestEnv,
} from '../support/worker';
import type { GatewayError } from '@jinxed/worker-runtime';

// WP-08 / G08 blind isolation on the real path: a pending BLIND reviewer (human via the API, worker via the gateway)
// can read NOTHING of the execution of its subject before the blind lock — not through the task list, search filter,
// task detail, artifacts (list, detail, content, guessed refs), contexts, the SSE feed, the verification API, the
// orchestration plan text, the audit tables, the supervisor overview or the worker artifact read — and every refusal
// is indistinguishable from a missing resource. After the lock the adversarial review reads the candidate.
let env: WorkerTestEnv;
let P: string;
let exec: TestWorker;
const VERA = SEED.users.vera.id;
const ARNO = SEED.users.arno.id;

beforeAll(async () => {
  env = await createWorkerTestEnv();
  P = await projectWithBudget(env, 'G08 blind isolation');
  await addMember(env.api, P, 'vera', ['viewer']);
  await addMember(env.api, P, 'arno', ['contributor']);
  exec = await startWorker(env, await issueToken(env, P), { name: 'blind-exec' });
}, 120_000);
afterAll(async () => {
  await env?.close();
});

/** Runs a subject to VERIFYING and freezes its candidate (no reviewer worker exists yet). */
async function subject(goal: string) {
  const id = await createTask(env, P, goal);
  await tick(env);
  expect((await exec.agent.runOnce())?.taskId).toBe(id);
  await tick(env); // candidate frozen; the blind phase waits for a blind report
  const run = (
    await adminQuery<{ id: string; version: number; candidate_digest: string }>(
      env.api.db,
      `SELECT id, version, candidate_digest FROM jinxed.verification_runs WHERE subject_task_id = $1
        AND status = 'OPEN'`,
      [id],
    )
  )[0]!;
  expect(run.candidate_digest).toMatch(/^[0-9a-f]{64}$/);
  const arts = await adminQuery<{ artifact_id: string; version_id: string }>(
    env.api.db,
    `SELECT a.id AS artifact_id, v.id AS version_id FROM jinxed.artifacts a
       JOIN jinxed.artifact_versions v ON v.artifact_id = a.id
       JOIN jinxed.artifact_grants g ON g.artifact_id = a.id
       JOIN jinxed.task_attempts t ON t.id = g.session_id
      WHERE t.task_id = $1 AND g.access = 'write'`,
    [id],
  );
  expect(arts.length).toBeGreaterThan(0);
  return { id, run, arts };
}

/** A 404 body without its request id (refusals must not differ from a missing resource). */
const nf = (r: { statusCode: number; body: string }) => {
  expect(r.statusCode).toBe(404);
  const b = JSON.parse(r.body) as { error: Record<string, unknown> };
  delete b.error.requestId;
  return b;
};

const assign = (runId: string, reviewerId: string) =>
  env.api
    .as('alice')
    .post(`/api/v1/projects/${P}/verification/runs/${runId}/reviewers`, { reviewerId });

const blindReport = (runId: string, snapshotHash: string, extra = '') => ({
  schemaVersion: 1,
  kind: 'blind_review',
  runId,
  snapshotHash,
  criteriaChecks: [
    { criterion: 0, check: `human check 0 ${extra}`.trim() },
    { criterion: 1, check: 'human check 1' },
  ],
  counterexamples: ['empty report'],
  testPlan: 'independent human test plan',
  verdict: 'CHECKS_READY',
  reasonCodes: [],
});

describe('G08: a pending blind reviewer sees nothing of its subject, on every read path', () => {
  it('human blind reviewer: tasks, search, detail, artifacts, contexts, SSE, verification, plans, audit, supervisor', async () => {
    const S = await subject('fake-scenario:success blind subject');
    const other = await createTask(env, P, 'unrelated task stays visible');
    // a principal that already READ the result can never become its blind reviewer (contamination)
    const peek = await env.api.as('alice').get(`/api/v1/projects/${P}/tasks/${S.id}`);
    expect(peek.statusCode).toBe(200);
    const refused = await assign(S.run.id, SEED.users.alice.id);
    expect(refused.statusCode, refused.body).toBe(409);
    expect(refused.json().error.details).toEqual({ reason: 'REVIEWER_CONTAMINATED' });
    // vera (viewer, never saw it) is assigned
    const a = await assign(S.run.id, VERA);
    expect(a.statusCode, a.body).toBe(201);
    const reviewId = a.json().reviewId as string;

    // plant an orchestration plan of the subject tree (admin fixture: its text must never reach the blind reviewer)
    const c0 = new pg.Client({ connectionString: env.api.db.adminUrl });
    await c0.connect();
    try {
      await c0.query('BEGIN');
      await c0.query(`SET LOCAL session_replication_role = 'replica'`);
      await c0.query(
        `INSERT INTO jinxed.orchestration_plans (organization_id, project_id, request_task_id, round,
           source_attempt_id, primary_instance_id, primary_session_id, profile_revision, kind, status,
           proposal_digest, created_by)
         SELECT organization_id, project_id, id, 1, $2, $3, $4, 1, 'questions', 'NEEDS_INPUT', repeat('a', 64), $5
           FROM jinxed.tasks WHERE id = $1`,
        [S.id, randomUUID(), randomUUID(), randomUUID(), SEED.users.alice.id],
      );
      await c0.query('COMMIT');
    } finally {
      await c0.end();
    }

    const vera = env.api.as('vera');
    const alice = env.api.as('alice');
    const ghost = randomUUID();
    // task list + "search" (state filter): the subject and every task about it are gone, others stay
    const list = (await vera.get(`/api/v1/projects/${P}/tasks?limit=200`)).json().items as {
      id: string;
    }[];
    expect(list.map((t) => t.id)).toContain(other);
    expect(list.map((t) => t.id)).not.toContain(S.id);
    const vtasks = await adminQuery<{ id: string }>(
      env.api.db,
      'SELECT id FROM jinxed.tasks WHERE verification_subject_id = $1',
      [S.id],
    );
    expect(vtasks.length).toBeGreaterThan(0);
    for (const v of vtasks) expect(list.map((t) => t.id)).not.toContain(v.id);
    const search = (await vera.get(`/api/v1/projects/${P}/tasks?state=VERIFYING`)).json().items as {
      id: string;
    }[];
    expect(search.map((t) => t.id)).not.toContain(S.id);
    // retire the unrelated task so no worker picks it up later
    const ov = (await taskRow(env, other)).version;
    const cancel = await alice.post(`/api/v1/projects/${P}/tasks/${other}/cancel`, undefined, {
      'if-match': `"${ov}"`,
    });
    expect(cancel.statusCode, cancel.body).toBe(200);
    // detail: identical to a task that does not exist
    expect(nf(await vera.get(`/api/v1/projects/${P}/tasks/${S.id}`))).toEqual(
      nf(await vera.get(`/api/v1/projects/${P}/tasks/${ghost}`)),
    );
    // artifacts: list, detail, versions, content, guessed ids — all as if missing
    const arts = (await vera.get(`/api/v1/projects/${P}/artifacts`)).json().items as {
      id: string;
    }[];
    for (const x of S.arts) {
      expect(arts.map((y) => y.id)).not.toContain(x.artifact_id);
      const missing = nf(await vera.get(`/api/v1/projects/${P}/artifacts/${ghost}`));
      expect(nf(await vera.get(`/api/v1/projects/${P}/artifacts/${x.artifact_id}`))).toEqual(
        missing,
      );
      expect(
        nf(await vera.get(`/api/v1/projects/${P}/artifacts/${x.artifact_id}/content`)),
      ).toEqual(nf(await vera.get(`/api/v1/projects/${P}/artifacts/${ghost}/content`)));
      expect(
        nf(await vera.get(`/api/v1/projects/${P}/artifacts/${x.artifact_id}/versions`)),
      ).toEqual(nf(await vera.get(`/api/v1/projects/${P}/artifacts/${ghost}/versions`)));
    }
    // context namespaces of the subject's attempts
    const ctxRows = await adminQuery<{ id: string }>(
      env.api.db,
      `SELECT c.id FROM jinxed.contexts c JOIN jinxed.tasks t ON t.id = c.task_id
        WHERE t.id = $1 OR t.verification_subject_id = $1`,
      [S.id],
    );
    const ctx = (await vera.get(`/api/v1/projects/${P}/contexts`)).json().items as { id: string }[];
    for (const c of ctxRows) {
      expect(ctx.map((x) => x.id)).not.toContain(c.id);
      expect(nf(await vera.get(`/api/v1/projects/${P}/contexts/${c.id}/entries`))).toEqual(
        nf(await vera.get(`/api/v1/projects/${P}/contexts/${ghost}/entries`)),
      );
    }
    // SSE replay from the start: nothing of the project's feed while blind (owner: the subject's events)
    const sseVera = await vera.get(`/api/v1/projects/${P}/events`, { 'last-event-id': '0' });
    expect(sseVera.statusCode).toBe(200);
    expect(sseVera.body).not.toContain(S.id);
    expect(parseSse(sseVera.body).filter((f) => f.event !== 'end')).toEqual([]);
    const sseAlice = await alice.get(`/api/v1/projects/${P}/events`, { 'last-event-id': '0' });
    expect(sseAlice.body).toContain(S.id);
    // verification API: the run, its claims/evidence are invisible; the brief is the frozen snapshot only
    const runs = (await vera.get(`/api/v1/projects/${P}/verification/runs`)).json().items as {
      subjectTaskId: string;
    }[];
    expect(runs.map((r) => r.subjectTaskId)).not.toContain(S.id);
    expect(nf(await vera.get(`/api/v1/projects/${P}/verification/runs/${S.run.id}`))).toEqual(
      nf(await vera.get(`/api/v1/projects/${P}/verification/runs/${ghost}`)),
    );
    const brief = await vera.get(`/api/v1/projects/${P}/verification/reviews/${reviewId}/brief`);
    expect(brief.statusCode, brief.body).toBe(200);
    const result = (await taskRow(env, S.id)).result as { output: { summary: string } };
    expect(brief.body).not.toContain(S.run.candidate_digest);
    expect(brief.body).not.toContain(result.output.summary);
    for (const x of S.arts) expect(brief.body).not.toContain(x.version_id);
    expect(brief.json().snapshot).toMatchObject({ goal: 'fake-scenario:success blind subject' });
    // someone else's brief: 404 (alice is not the assigned reviewer)
    expect(
      nf(await alice.get(`/api/v1/projects/${P}/verification/reviews/${reviewId}/brief`)),
    ).toEqual(nf(await alice.get(`/api/v1/projects/${P}/verification/reviews/${ghost}/brief`)));
    // orchestration plan text of the subject tree
    const plans = (await vera.get(`/api/v1/projects/${P}/orchestration/plans`)).json().items as {
      requestTaskId: string;
    }[];
    expect(plans.map((p) => p.requestTaskId)).not.toContain(S.id);
    expect(
      (
        (await alice.get(`/api/v1/projects/${P}/orchestration/plans`)).json().items as {
          requestTaskId: string;
        }[]
      ).map((p) => p.requestTaskId),
    ).toContain(S.id);
    // audit reads (runtime role, the reviewer's scope): the project's audit trail is hidden while blind
    const audits = await withScope(
      env.api.db.appPool,
      { principalId: VERA, organizationId: SEED.orgs.acme.id, projectIds: [P] },
      async (q) => ({
        audit: (await q.query('SELECT 1 FROM jinxed.audit_events WHERE project_id = $1', [P]))
          .rowCount,
        events: (await q.query('SELECT 1 FROM jinxed.project_events WHERE project_id = $1', [P]))
          .rowCount,
        attempts: (await q.query('SELECT 1 FROM jinxed.task_attempts WHERE task_id = $1', [S.id]))
          .rowCount,
        usage: (await q.query('SELECT 1 FROM jinxed.usage_records WHERE task_id = $1', [S.id]))
          .rowCount,
      }),
    );
    expect(audits).toEqual({ audit: 0, events: 0, attempts: 0, usage: 0 });
    // the supervisor overview is system-only (a blind reviewer cannot call it)
    await expect(
      withScope(
        env.api.db.appPool,
        { principalId: VERA, organizationId: SEED.orgs.acme.id, projectIds: [P] },
        (q) => q.query('SELECT * FROM jinxed.supervisor_project_overview()'),
      ),
    ).rejects.toThrow();

    // submission: If-Match on the review version; then the platform locks it (after its own re-checks)
    const stale = await vera.post(
      `/api/v1/projects/${P}/verification/reviews/${reviewId}/report`,
      blindReport(S.run.id, brief.json().snapshotHash),
      { 'if-match': `"${brief.json().version + 1}"` },
    );
    expect(stale.statusCode, stale.body).toBe(409);
    const sub = await vera.post(
      `/api/v1/projects/${P}/verification/reviews/${reviewId}/report`,
      blindReport(S.run.id, brief.json().snapshotHash),
      { 'if-match': `"${brief.json().version}"` },
    );
    expect(sub.statusCode, sub.body).toBe(200);
    // still blind while SUBMITTED (not yet locked)
    expect((await vera.get(`/api/v1/projects/${P}/tasks/${S.id}`)).statusCode).toBe(404);
    await tick(env);
    const lock = await adminQuery<{ review_id: string }>(
      env.api.db,
      'SELECT review_id FROM jinxed.review_locks WHERE run_id = $1',
      [S.run.id],
    );
    expect(lock).toEqual([{ review_id: reviewId }]);
    // after the lock the reviewer is no longer blind
    expect((await vera.get(`/api/v1/projects/${P}/tasks/${S.id}`)).statusCode).toBe(200);
    // a human blind reviewer of the run can never decide it (no self-approval) — vera is not owner/admin anyway;
    // the DB refuses an escalation decision by a reviewer of the run (tests/adversarial/verification-adversarial)

    // adversarial review after the lock: an independent worker reads the candidate artifacts (audited) and the Co
    // arbitrates — the human blind report was the locked one
    // (startReviewers also enrolls the project's Co-Orchestrator worker: arbitration is leased to it only)
    const revs = await startReviewers(env, P, { count: 1 });
    const rev = revs[0];
    const t = await settleVerification(env, S.id, revs);
    expect(t.state).toBe('COMPLETED');
    const reads = await adminQuery<{ resource_id: string }>(
      env.api.db,
      `SELECT e.resource_id FROM jinxed.audit_events e JOIN jinxed.workers w ON w.principal_id = e.actor_id
        WHERE e.project_id = $1 AND e.action = 'artifact.read' AND e.decision = 'SUCCEEDED' AND w.id = $2`,
      [P, rev!.workerId],
    );
    expect(reads.map((r) => r.resource_id)).toEqual(
      expect.arrayContaining(S.arts.map((x) => `artifact_version:${x.version_id}`)),
    );
  }, 180_000);

  it('worker blind reviewer: no candidate read through the gateway before the lock (identical 404, audited)', async () => {
    const S = await subject('fake-scenario:success worker blind subject');
    const [rb] = await startReviewers(env, P, { count: 1 });
    await tick(env);
    const acq = (await rb!.client.acquire(30, P))!;
    expect(acq.task.zone).toBe('B_BLIND');
    await rb!.client.start(acq.lease);
    const status = async (ref: string) => {
      try {
        await rb!.client.readArtifact(acq.lease, ref);
        return 200;
      } catch (err) {
        return (err as GatewayError).status;
      }
    };
    for (const x of S.arts) expect(await status(`artifact:${x.version_id}`)).toBe(404);
    expect(await status(`artifact:${randomUUID()}`)).toBe(404);
    const denied = await adminQuery<{ n: number }>(
      env.api.db,
      `SELECT count(*)::int AS n FROM jinxed.audit_events e JOIN jinxed.workers w ON w.principal_id = e.actor_id
        WHERE e.decision = 'DENY' AND 'ZONE_ACCESS_DENIED' = ANY (e.reason_codes)
          AND w.id = $1`,
      [rb!.workerId],
    );
    expect(denied[0]!.n).toBeGreaterThanOrEqual(S.arts.length + 1);
    // the executor can never take the blind (or adversarial / arbiter) work of its own subject
    expect(await exec.client.acquire(30, P)).toBeNull();
    // release the lease: the blind task goes back to the queue for the next test's cleanup
    await rb!.client.report({
      lease: acq.lease,
      outcome: 'failed',
      failureKind: 'BUSINESS_ERROR',
      detail: 'test cleanup',
      usage: null,
    });
  }, 120_000);
});

describe('WP-08 review round 1 (MAJOR 4): reading the plan of a tree contaminates a blind reviewer', () => {
  it('a member who read the orchestration plan / questions of the tree is refused as its human blind reviewer', async () => {
    const S = await subject('fake-scenario:success plan reader subject');
    const control = await subject('fake-scenario:success plan reader control');
    // the request's plan + one clarification question (admin fixture, as the Primary would have written them)
    const c0 = new pg.Client({ connectionString: env.api.db.adminUrl });
    await c0.connect();
    try {
      await c0.query('BEGIN');
      await c0.query(`SET LOCAL session_replication_role = 'replica'`);
      const plan = await c0.query<{ id: string }>(
        `INSERT INTO jinxed.orchestration_plans (organization_id, project_id, request_task_id, round,
           source_attempt_id, primary_instance_id, primary_session_id, profile_revision, kind, status,
           proposal_digest, created_by)
         SELECT organization_id, project_id, id, 1, $2, $3, $4, 1, 'questions', 'NEEDS_INPUT', repeat('a', 64), $5
           FROM jinxed.tasks WHERE id = $1 RETURNING id`,
        [S.id, randomUUID(), randomUUID(), randomUUID(), SEED.users.alice.id],
      );
      await c0.query(
        `INSERT INTO jinxed.orchestration_questions (organization_id, project_id, plan_id, request_task_id, key, text)
         SELECT organization_id, project_id, $2, id, 'q1', 'which output format?' FROM jinxed.tasks WHERE id = $1`,
        [S.id, plan.rows[0]!.id],
      );
      await c0.query('COMMIT');
    } finally {
      await c0.end();
    }
    // arno reads the plan list of the request (audited: orchestration.plan_read, resource task:<request>)
    const plans = await env.api
      .as('arno')
      .get(`/api/v1/projects/${P}/orchestration/plans?requestTaskId=${S.id}`);
    expect(plans.statusCode, plans.body).toBe(200);
    expect(plans.json().items).toHaveLength(1);
    // alice reads the clarification questions (audited: orchestration.question_read)
    const qs = await env.api.as('alice').get(`/api/v1/projects/${P}/orchestration/questions`);
    expect(qs.statusCode, qs.body).toBe(200);
    const audited = await adminQuery<{ actor_id: string; action: string }>(
      env.api.db,
      `SELECT actor_id, action FROM jinxed.audit_events
        WHERE project_id = $1 AND resource_id = $2 AND action LIKE 'orchestration.%_read' ORDER BY action`,
      [P, `task:${S.id}`],
    );
    expect(audited).toEqual([
      { actor_id: SEED.users.arno.id, action: 'orchestration.plan_read' },
      { actor_id: SEED.users.alice.id, action: 'orchestration.question_read' },
    ]);
    // both are refused as blind reviewers of that tree …
    for (const who of [ARNO, SEED.users.alice.id]) {
      const r = await assign(S.run.id, who);
      expect(r.statusCode, r.body).toBe(409);
      expect(r.json().error.details).toEqual({ reason: 'REVIEWER_CONTAMINATED' });
    }
    // … but remain eligible for a tree whose plan they never read (control)
    expect((await assign(control.run.id, ARNO)).statusCode).toBe(201);
  }, 120_000);
});

describe('G08: contaminated blind reviews are invalidated at the lock', () => {
  it('a reviewer that read the execution after its assignment (out-of-band) is refused by the lock re-check', async () => {
    const S = await subject('fake-scenario:success contaminated reviewer');
    const a = await assign(S.run.id, ARNO);
    expect(a.statusCode, a.body).toBe(201);
    const reviewId = a.json().reviewId as string;
    // simulates a read path that leaked the result to arno after the assignment (recorded as a result read)
    await withScope(
      env.api.db.appPool,
      { principalId: ARNO, organizationId: SEED.orgs.acme.id, projectIds: [P] },
      (q) =>
        appendAuditEvent(q, {
          stream: { kind: 'project', organizationId: SEED.orgs.acme.id, projectId: P },
          actorId: ARNO,
          action: 'task.result_read',
          resourceId: `task:${S.id}`,
          resourceVersion: null,
          decision: 'SUCCEEDED',
          reasonCodes: [],
          correlationId: null,
        }),
    );
    const brief = (
      await env.api.as('arno').get(`/api/v1/projects/${P}/verification/reviews/${reviewId}/brief`)
    ).json();
    const sub = await env.api
      .as('arno')
      .post(
        `/api/v1/projects/${P}/verification/reviews/${reviewId}/report`,
        blindReport(S.run.id, brief.snapshotHash),
        { 'if-match': `"${brief.version}"` },
      );
    expect(sub.statusCode, sub.body).toBe(200);
    await tick(env);
    const rv = await adminQuery<{ status: string; reason_codes: string[] }>(
      env.api.db,
      'SELECT status, reason_codes FROM jinxed.reviews WHERE id = $1',
      [reviewId],
    );
    expect(rv).toEqual([{ status: 'INVALIDATED', reason_codes: ['REVIEWER_CONTAMINATED'] }]);
    expect(
      await adminQuery(env.api.db, 'SELECT 1 FROM jinxed.review_locks WHERE run_id = $1', [
        S.run.id,
      ]),
    ).toEqual([]);
  }, 120_000);

  it('a blind report that contains execution-only content (candidate summary) is invalidated', async () => {
    const S = await subject('fake-scenario:success content marker');
    const a = await assign(S.run.id, VERA);
    expect(a.statusCode, a.body).toBe(201);
    const reviewId = a.json().reviewId as string;
    const summary = ((await taskRow(env, S.id)).result as { output: { summary: string } }).output
      .summary;
    expect(summary.length).toBeGreaterThanOrEqual(32);
    const brief = (
      await env.api.as('vera').get(`/api/v1/projects/${P}/verification/reviews/${reviewId}/brief`)
    ).json();
    const sub = await env.api
      .as('vera')
      .post(
        `/api/v1/projects/${P}/verification/reviews/${reviewId}/report`,
        blindReport(S.run.id, brief.snapshotHash, `(leaked: ${summary})`),
        { 'if-match': `"${brief.version}"` },
      );
    expect(sub.statusCode, sub.body).toBe(200);
    await tick(env);
    const rv = await adminQuery<{ status: string; reason_codes: string[] }>(
      env.api.db,
      'SELECT status, reason_codes FROM jinxed.reviews WHERE id = $1',
      [reviewId],
    );
    expect(rv).toEqual([{ status: 'INVALIDATED', reason_codes: ['REVIEWER_CONTAMINATED'] }]);
  }, 120_000);
});
