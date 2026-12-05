import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { adminQuery } from '../support/tasks';
import {
  createTask,
  createWorkerTestEnv,
  issueToken,
  projectWithBudget,
  settleVerification,
  startCoWorker,
  startReviewers,
  startWorker,
  taskRow,
  tick,
  type TestWorker,
  type WorkerTestEnv,
} from '../support/worker';

// WP-08 / G08 on the real path: API → scheduler → verification loop → workers (FakeHarness in the docker sandbox) for
// the executor (zone A), the blind reviewer (zone B), the adversarial reviewer (zone C) and the Co arbiter (zone D),
// Postgres (guards, RLS, definer functions), S3 (artifacts). No model is called; every reviewer is a FAKE and the
// bundle / evidence mark it.
let env: WorkerTestEnv;
beforeAll(async () => {
  env = await createWorkerTestEnv();
}, 120_000);
afterAll(async () => {
  await env?.close();
});

interface Crew {
  P: string;
  exec: TestWorker;
  reviewers: TestWorker[];
}
/** A project with one executor and two independent reviewer workers (optionally with model families). */
async function crew(name: string, families?: { exec: string; reviewers: string[] }): Promise<Crew> {
  const P = await projectWithBudget(env, name);
  const exec = await startWorker(
    env,
    await issueToken(env, P, 'container', 'alice', undefined, families?.exec),
    { name: `${name.toLowerCase().replace(/[^a-z0-9]+/g, '-')}-exec` },
  );
  const reviewers = await startReviewers(env, P, families ? { families: families.reviewers } : {});
  return { P, exec, reviewers };
}

/** Creates the subject, lets the executor run it to VERIFYING (self-reported success). */
async function execute(c: Crew, goal: string, extra: Record<string, unknown> = {}) {
  const id = await createTask(env, c.P, goal, extra);
  await tick(env);
  const out = await c.exec.agent.runOnce();
  expect(out).toMatchObject({ taskId: id, reportedOutcome: 'succeeded', taskState: 'VERIFYING' });
  return id;
}

const runsOf = (subject: string) =>
  adminQuery<{
    id: string;
    round: number;
    status: string;
    outcome: string | null;
    reason_codes: string[];
    candidate_digest: string | null;
    bundle_hash: string | null;
    bundle: Record<string, unknown> | null;
    gates_passed: boolean | null;
    snapshot_hash: string;
    requires_human: boolean;
    version: number;
  }>(
    env.api.db,
    `SELECT id, round, status, outcome, reason_codes, candidate_digest, bundle_hash, bundle, gates_passed,
            snapshot_hash, requires_human, version
       FROM jinxed.verification_runs WHERE subject_task_id = $1 ORDER BY round`,
    [subject],
  );

describe('G08: independent verification is the only way to complete a task', () => {
  it('blind review is locked BEFORE the adversarial review sees the candidate; Co arbitration on a hash-bound bundle accepts', async () => {
    const c = await crew('G08 happy');
    const id = await execute(c, 'fake-scenario:success g08 happy path');
    // the executor's self-report alone never completes the task
    await tick(env);
    expect((await taskRow(env, id)).state).toBe('VERIFYING');
    const t = await settleVerification(env, id, c.reviewers);
    expect(t.state).toBe('COMPLETED');

    const [run] = await runsOf(id);
    expect(run).toMatchObject({ status: 'DECIDED', outcome: 'ACCEPTED', gates_passed: true });
    // the candidate the run verified IS the stored result (digest binding)
    const d = await adminQuery<{ d: string }>(
      env.api.db,
      'SELECT jinxed.jsonb_digest(result) AS d FROM jinxed.tasks WHERE id = $1',
      [id],
    );
    expect(run!.candidate_digest).toBe(d[0]!.d);
    // order: blind lock < adversarial task creation < arbitration; C/D tasks were created only after the lock
    const order = await adminQuery<{ lock_at: Date; c_at: Date; d_at: Date }>(
      env.api.db,
      `SELECT (SELECT created_at FROM jinxed.review_locks WHERE run_id = $1) AS lock_at,
              (SELECT min(created_at) FROM jinxed.tasks WHERE verification_run_id = $1
                 AND verification_role = 'adversarial_reviewer') AS c_at,
              (SELECT min(created_at) FROM jinxed.tasks WHERE verification_run_id = $1
                 AND verification_role = 'arbiter') AS d_at`,
      [run!.id],
    );
    expect(order[0]!.lock_at.getTime()).toBeLessThanOrEqual(order[0]!.c_at.getTime());
    expect(order[0]!.c_at.getTime()).toBeLessThanOrEqual(order[0]!.d_at.getTime());
    // the B/C/D holders are three different principals from the executor; the arbiter is the project's Co instance
    const holders = await adminQuery<{
      role: string;
      zone: string;
      worker_id: string;
      orole: string | null;
    }>(
      env.api.db,
      `SELECT t.verification_role AS role, t.zone, a.worker_id, t.orchestration_role AS orole
         FROM jinxed.tasks t JOIN jinxed.task_attempts a ON a.task_id = t.id
        WHERE t.verification_run_id = $1 AND a.status = 'SUCCEEDED' ORDER BY t.created_at`,
      [run!.id],
    );
    expect(holders.map((h) => [h.role, h.zone])).toEqual([
      ['blind_reviewer', 'B_BLIND'],
      ['adversarial_reviewer', 'C_ADVERSARIAL'],
      ['arbiter', 'D_ARBITRATION'],
    ]);
    expect(holders.every((h) => h.worker_id !== c.exec.workerId)).toBe(true);
    expect(holders[0]!.worker_id).not.toBe(holders[1]!.worker_id);
    expect(holders[2]!.orole).toBe('co_orchestrator');
    // the Co decision is bound to the bundle hash the DB computed; fake profiles are marked in the bundle
    const dec = await adminQuery<{ source: string; decision: string; bundle_hash: string }>(
      env.api.db,
      'SELECT source, decision, bundle_hash FROM jinxed.arbitration_decisions WHERE run_id = $1',
      [run!.id],
    );
    expect(dec).toEqual([{ source: 'co', decision: 'ACCEPT', bundle_hash: run!.bundle_hash }]);
    expect(run!.bundle).toMatchObject({
      fake: { executor: true, reviewers: true },
      gatesPassed: true,
      candidateDigest: run!.candidate_digest,
      gates: { independent: true },
      // Independence Profile derived by the DB from identities / access history (0022), never self-declared
      independence: {
        blind: {
          sawExecutionSolution: false,
          sawExecutionPlan: false,
          independentSession: true,
          independentWorkspace: true,
          independentSources: 'unknown',
          contaminationDetected: false,
        },
        adversarial: {
          sawExecutionSolution: true,
          sawExecutionPlan: false,
          independentSession: true,
          independentSources: 'unknown',
          contaminationDetected: false,
        },
        contaminatedReviews: 0,
      },
    });

    // the verification API exposes the run, its claims and evidence (fake marked) to project members
    const api = env.api.as('alice');
    const runs = await api.get(`/api/v1/projects/${c.P}/verification/runs?taskId=${id}`);
    expect(runs.statusCode, runs.body).toBe(200);
    expect(runs.json().items).toEqual([
      expect.objectContaining({
        id: run!.id,
        status: 'DECIDED',
        outcome: 'ACCEPTED',
        candidateFake: true,
        bundleHash: run!.bundle_hash,
      }),
    ]);
    const detail = (await api.get(`/api/v1/projects/${c.P}/verification/runs/${run!.id}`)).json();
    expect(detail.lockHash).toMatch(/^[0-9a-f]{64}$/);
    expect(detail.decisions).toEqual([
      expect.objectContaining({ source: 'co', decision: 'ACCEPT' }),
    ]);
    const claims = (
      await api.get(`/api/v1/projects/${c.P}/verification/runs/${run!.id}/claims`)
    ).json().items as { status: string; evidenceIds: string[] }[];
    expect(claims.map((x) => x.status)).toEqual(['supported', 'supported']);
    expect(claims.every((x) => x.evidenceIds.length > 0)).toBe(true);
    const evidence = (
      await api.get(`/api/v1/projects/${c.P}/verification/runs/${run!.id}/evidence`)
    ).json().items as { type: string; fake: boolean; artifactVersionId: string | null }[];
    expect(evidence.length).toBeGreaterThan(0);
    expect(evidence.every((e) => e.type === 'source' && e.fake && e.artifactVersionId)).toBe(true);
  }, 120_000);

  it('a Co denial blocks completion: CHANGES_REQUESTED → rework; the second denial fails the task', async () => {
    const c = await crew('G08 co deny');
    const id = await execute(c, 'fake-scenario:success fake-arbiter:deny');
    const r1 = await settleVerification(env, id, c.reviewers, {
      until: (s) => s !== 'VERIFYING' && s !== 'CHANGES_REQUESTED',
    });
    expect(['READY', 'QUEUED']).toContain(r1.state);
    const [run1] = await runsOf(id);
    expect(run1).toMatchObject({
      status: 'DECIDED',
      outcome: 'CHANGES_REQUESTED',
      gates_passed: true,
    });
    // rework by the executor, then a new run (new candidate) — denied again → FAILED
    const t = await settleVerification(env, id, [c.exec, ...c.reviewers]);
    expect([t.state, t.failure_kind]).toEqual(['FAILED', 'VERIFICATION_FAILED']);
    const runs = await runsOf(id);
    expect(runs.map((r) => [r.round, r.outcome])).toEqual([
      [1, 'CHANGES_REQUESTED'],
      [2, 'CHANGES_REQUESTED'],
    ]);
    expect(runs[1]!.candidate_digest).not.toBe(runs[0]!.candidate_digest);
  }, 180_000);

  it('missing evidence blocks completion even when the Co would accept (gate CLAIMS_UNSUPPORTED)', async () => {
    const c = await crew('G08 missing evidence');
    const id = await execute(
      c,
      'fake-scenario:success fake-adversarial:insufficient fake-arbiter:accept-always',
    );
    const t = await settleVerification(env, id, c.reviewers, {
      until: (s) => s !== 'VERIFYING' && s !== 'CHANGES_REQUESTED',
    });
    expect(t.state).not.toBe('COMPLETED');
    expect(t.state).not.toBe('ACCEPTED');
    const [run] = await runsOf(id);
    expect(run).toMatchObject({
      status: 'DECIDED',
      outcome: 'CHANGES_REQUESTED',
      gates_passed: false,
    });
    expect(run!.reason_codes).toEqual(expect.arrayContaining(['GATES_FAILED']));
    const claims = await adminQuery<{ status: string }>(
      env.api.db,
      'SELECT status FROM jinxed.claims WHERE run_id = $1',
      [run!.id],
    );
    expect(claims.map((x) => x.status)).toEqual(['insufficient', 'insufficient']);
    // the Co really said ACCEPT — the gates overrule it
    const dec = await adminQuery<{ decision: string }>(
      env.api.db,
      "SELECT decision FROM jinxed.arbitration_decisions WHERE run_id = $1 AND source = 'co'",
      [run!.id],
    );
    expect(dec).toEqual([{ decision: 'ACCEPT' }]);
  }, 120_000);

  it('a forged Co verdict (another bundle hash) never binds; after the replacement budget a human decides', async () => {
    const c = await crew('G08 forged co');
    const id = await execute(c, 'fake-scenario:success fake-arbiter:forge');
    const t = await settleVerification(env, id, c.reviewers, {
      until: () => false,
      maxSteps: 24,
    });
    expect(t.state).toBe('VERIFYING');
    const [run] = await runsOf(id);
    expect(run).toMatchObject({ status: 'ESCALATED', outcome: 'HUMAN_ESCALATION' });
    expect(run!.reason_codes).toEqual(['CO_UNAVAILABLE']);
    expect(
      await adminQuery(env.api.db, 'SELECT 1 FROM jinxed.arbitration_decisions WHERE run_id = $1', [
        run!.id,
      ]),
    ).toEqual([]);
    const rejected = await adminQuery<{ n: number }>(
      env.api.db,
      `SELECT count(*)::int AS n FROM jinxed.audit_events WHERE project_id = $1
         AND action = 'verification.arbitration_reject' AND 'ARBITRATION_BINDING_MISMATCH' = ANY (reason_codes)`,
      [c.P],
    );
    expect(rejected[0]!.n).toBeGreaterThanOrEqual(2);
    // human decision through the API: a stale bundle hash / version is refused, the bound one accepts
    const api = env.api.as('alice');
    const wrong = await api.post(
      `/api/v1/projects/${c.P}/verification/runs/${run!.id}/decision`,
      { decision: 'ACCEPT', bundleHash: 'a'.repeat(64) },
      { 'if-match': `"${run!.version}"` },
    );
    expect(wrong.statusCode, wrong.body).toBe(409);
    const stale = await api.post(
      `/api/v1/projects/${c.P}/verification/runs/${run!.id}/decision`,
      { decision: 'ACCEPT', bundleHash: run!.bundle_hash },
      { 'if-match': `"${run!.version - 1}"` },
    );
    expect(stale.statusCode, stale.body).toBe(409);
    const ok = await api.post(
      `/api/v1/projects/${c.P}/verification/runs/${run!.id}/decision`,
      { decision: 'ACCEPT', bundleHash: run!.bundle_hash, comment: 'human co-sign (test)' },
      { 'if-match': `"${run!.version}"` },
    );
    expect(ok.statusCode, ok.body).toBe(200);
    expect((await settleVerification(env, id, [])).state).toBe('COMPLETED');
    const denials = await adminQuery<{ reason_codes: string[] }>(
      env.api.db,
      `SELECT reason_codes FROM jinxed.audit_events WHERE project_id = $1
         AND action = 'project.verification.manage' AND decision = 'DENY' ORDER BY sequence`,
      [c.P],
    );
    expect(denials.map((x) => x.reason_codes[0])).toEqual(
      expect.arrayContaining(['VERSION_MISMATCH']),
    );
  }, 180_000);

  it('a forged blind report (wrong snapshot hash) is invalidated; with no honest reviewer the run BLOCKS the task', async () => {
    const c = await crew('G08 forged blind');
    const id = await execute(c, 'fake-scenario:success fake-blind:forge');
    const t = await settleVerification(env, id, c.reviewers, { maxSteps: 20 });
    expect(t.state).toBe('BLOCKED');
    const [run] = await runsOf(id);
    expect(run).toMatchObject({ status: 'BLOCKED', reason_codes: ['REVIEWER_UNAVAILABLE'] });
    const reviews = await adminQuery<{ status: string; reason_codes: string[] }>(
      env.api.db,
      "SELECT status, reason_codes FROM jinxed.reviews WHERE run_id = $1 AND kind = 'BLIND'",
      [run!.id],
    );
    expect(reviews.length).toBe(4); // first + 3 replacements
    expect(
      reviews.every((r) => r.status === 'INVALIDATED' && r.reason_codes[0] === 'REPORT_INVALID'),
    ).toBe(true);
    expect(
      await adminQuery(env.api.db, 'SELECT 1 FROM jinxed.review_locks WHERE run_id = $1', [
        run!.id,
      ]),
    ).toEqual([]);
  }, 180_000);

  it('modified output invalidates the run: a result changed after the candidate froze never inherits its verdict', async () => {
    const c = await crew('G08 modified output');
    const id = await execute(c, 'fake-scenario:success modified output');
    // freeze the candidate (verification tick) but keep the reviewers away
    await tick(env);
    const [run1] = await runsOf(id);
    expect(run1!.candidate_digest).toMatch(/^[0-9a-f]{64}$/);
    // the stored output changes behind the platform's back (admin with triggers off: a compromised write path)
    const c0 = new pg.Client({ connectionString: env.api.db.adminUrl });
    await c0.connect();
    try {
      await c0.query('BEGIN');
      await c0.query(`SET LOCAL session_replication_role = 'replica'`);
      await c0.query(
        `UPDATE jinxed.tasks SET result = jsonb_set(result, '{output,summary}', '"tampered"') WHERE id = $1`,
        [id],
      );
      await c0.query('COMMIT');
    } finally {
      await c0.end();
    }
    // the DB itself refuses to accept it while the result does not match a decided run
    await expect(
      adminQuery(
        env.api.db,
        `UPDATE jinxed.tasks SET state = 'ACCEPTED', version = version + 1 WHERE id = $1`,
        [id],
      ),
    ).rejects.toThrow(/acceptance requires an accepted verification run/);
    await tick(env);
    const runs = await runsOf(id);
    expect(runs[0]).toMatchObject({ status: 'INVALIDATED', reason_codes: ['CANDIDATE_CHANGED'] });
    // a new run verifies the NEW bytes from scratch (new candidate digest); the old run decides nothing
    const t = await settleVerification(env, id, c.reviewers);
    expect(t.state).toBe('COMPLETED');
    const after = await runsOf(id);
    expect(after.length).toBe(2);
    expect(after[1]).toMatchObject({ status: 'DECIDED', outcome: 'ACCEPTED' });
    expect(after[1]!.candidate_digest).not.toBe(run1!.candidate_digest);
  }, 180_000);

  it('a policy revision change after the review invalidates the run; the new round runs under the new revision', async () => {
    const c = await crew('G08 policy change');
    const id = await execute(c, 'fake-scenario:success policy change');
    // run frozen (candidate, reviews in flight) under revision 1, then a tightening policy binding changes it
    await tick(env);
    const [run1] = await adminQuery<{ id: string; policy_revision: string; status: string }>(
      env.api.db,
      'SELECT id, policy_revision, status FROM jinxed.verification_runs WHERE subject_task_id = $1',
      [id],
    );
    expect(run1!.status).toBe('OPEN');
    const bind = await env.api.as('alice').post(`/api/v1/projects/${c.P}/policy/bindings`, {
      level: 'project',
      name: 'no-merge-g08',
      document: {
        schemaVersion: 1,
        rules: [{ id: 'r1', effect: 'DENY', actions: ['pr.merge'], reasonCode: 'NO_MERGE_HERE' }],
      },
    });
    expect(bind.statusCode, bind.body).toBe(201);
    await tick(env);
    const runs = await adminQuery<{
      status: string;
      reason_codes: string[];
      policy_revision: string;
    }>(
      env.api.db,
      'SELECT status, reason_codes, policy_revision FROM jinxed.verification_runs WHERE subject_task_id = $1 ORDER BY round',
      [id],
    );
    expect(runs[0]).toMatchObject({
      status: 'INVALIDATED',
      reason_codes: ['POLICY_REVISION_CHANGED'],
    });
    // the old run's reviews no longer count; a fresh run under the new revision decides
    const stale = await adminQuery<{ n: number }>(
      env.api.db,
      `SELECT count(*)::int AS n FROM jinxed.reviews WHERE run_id = $1 AND status <> 'INVALIDATED'
         AND status <> 'SUPERSEDED'`,
      [run1!.id],
    );
    expect(stale[0]!.n).toBe(0);
    const t = await settleVerification(env, id, c.reviewers);
    expect(t.state).toBe('COMPLETED');
    const after = await adminQuery<{ status: string; outcome: string; policy_revision: string }>(
      env.api.db,
      'SELECT status, outcome, policy_revision FROM jinxed.verification_runs WHERE subject_task_id = $1 ORDER BY round',
      [id],
    );
    expect(after.at(-1)).toMatchObject({ status: 'DECIDED', outcome: 'ACCEPTED' });
    expect(after.at(-1)!.policy_revision).not.toBe(run1!.policy_revision);
  }, 180_000);
});

describe('G08: model-family separation (critical profile) and fake marking', () => {
  it('fake harness tokens only carry fake: families; a non-fake family for a fake worker is refused', async () => {
    const P = await projectWithBudget(env, 'G08 fake family');
    const bad = await env.api.as('alice').post(`/api/v1/projects/${P}/worker-enrollment-tokens`, {
      sandboxTier: 'container',
      modelFamily: 'anthropic:claude',
    });
    expect(bad.statusCode, bad.body).toBeGreaterThanOrEqual(400);
    expect(bad.statusCode).toBeLessThan(500);
    const w = await startWorker(
      env,
      await issueToken(env, P, 'container', 'alice', undefined, 'fake:x'),
    );
    const row = await adminQuery<{ model_family: string }>(
      env.api.db,
      'SELECT model_family FROM jinxed.workers WHERE id = $1',
      [w.workerId],
    );
    expect(row).toEqual([{ model_family: 'fake:x' }]);
    // review round 1 (MAJOR 2): the Co-Orchestrator role is an operator grant on the token, copied at enrollment
    // and immutable afterwards (nobody can turn a reviewer into the arbiter or back)
    const co = await startCoWorker(env, P);
    const roles = await adminQuery<{ id: string; serves_role: string | null }>(
      env.api.db,
      'SELECT id, serves_role FROM jinxed.workers WHERE id = ANY ($1::uuid[]) ORDER BY serves_role NULLS FIRST',
      [[w.workerId, co.workerId]],
    );
    expect(roles).toEqual([
      { id: w.workerId, serves_role: null },
      { id: co.workerId, serves_role: 'co_orchestrator' },
    ]);
    await expect(
      adminQuery(env.api.db, 'UPDATE jinxed.workers SET serves_role = NULL WHERE id = $1', [
        co.workerId,
      ]),
    ).rejects.toMatchObject({ code: 'JX409' });
    await expect(
      adminQuery(
        env.api.db,
        `UPDATE jinxed.workers SET serves_role = 'co_orchestrator' WHERE id = $1`,
        [w.workerId],
      ),
    ).rejects.toMatchObject({ code: 'JX409' });
  }, 60_000);

  it('critical task: reviewers of the executor family are refused → BLOCKED REVIEWER_FAMILY_UNAVAILABLE', async () => {
    const c = await crew('G08 same family', {
      exec: 'fake:alpha',
      reviewers: ['fake:alpha', 'fake:alpha'],
    });
    const id = await execute(c, 'fake-scenario:success critical same family', {
      riskClass: 'high',
    });
    const t = await settleVerification(env, id, c.reviewers);
    expect(t.state).toBe('BLOCKED');
    const [run] = await runsOf(id);
    expect(run).toMatchObject({ status: 'BLOCKED', reason_codes: ['REVIEWER_FAMILY_UNAVAILABLE'] });
    // none of the same-family reviewers ever held verification work of the subject
    const held = await adminQuery<{ n: number }>(
      env.api.db,
      `SELECT count(*)::int AS n FROM jinxed.task_attempts a JOIN jinxed.tasks t ON t.id = a.task_id
        WHERE t.verification_subject_id = $1 AND a.worker_id = ANY ($2::uuid[])`,
      [id, c.reviewers.map((r) => r.workerId)],
    );
    expect(held[0]!.n).toBe(0);
  }, 120_000);

  it('critical task with two families: separated reviewers, then the required human co-sign completes it', async () => {
    const c = await crew('G08 two families', {
      exec: 'fake:alpha',
      reviewers: ['fake:beta', 'fake:gamma'],
    });
    const id = await execute(c, 'fake-scenario:success critical two families', {
      riskClass: 'high',
    });
    const t = await settleVerification(env, id, c.reviewers, { until: () => false, maxSteps: 10 });
    expect(t.state).toBe('VERIFYING');
    const [run] = await runsOf(id);
    expect(run).toMatchObject({ status: 'ESCALATED', requires_human: true, gates_passed: true });
    expect(run!.bundle).toMatchObject({
      independence: {
        blind: { separateModelFamily: 'yes', contaminationDetected: false },
        adversarial: { separateModelFamily: 'yes', contaminationDetected: false },
      },
    });
    const ok = await env.api
      .as('alice')
      .post(
        `/api/v1/projects/${c.P}/verification/runs/${run!.id}/decision`,
        { decision: 'ACCEPT', bundleHash: run!.bundle_hash },
        { 'if-match': `"${run!.version}"` },
      );
    expect(ok.statusCode, ok.body).toBe(200);
    expect((await settleVerification(env, id, [])).state).toBe('COMPLETED');
    const dec = await adminQuery<{ source: string; decision: string }>(
      env.api.db,
      'SELECT source, decision FROM jinxed.arbitration_decisions WHERE run_id = $1 ORDER BY source',
      [run!.id],
    );
    expect(dec).toEqual([
      { source: 'co', decision: 'ACCEPT' },
      { source: 'human', decision: 'ACCEPT' },
    ]);
  }, 180_000);
});
