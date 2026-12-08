import { createHash, randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import pg from 'pg';
import type { Pool } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { appendAuditEvent } from '@jinxed/audit';
import { SEED, withScope } from '@jinxed/persistence';
import { SYSTEM_PRINCIPAL_ID, sendMessage, type Lease } from '@jinxed/task-engine';
import { RUNNER_PRINCIPAL_ID, TrustedRunner, VerificationService } from '@jinxed/verification';
import { DEFAULT_SANDBOX_IMAGE } from '@jinxed/worker-runtime';
import { independenceSatisfied, type RunIndependence } from '@jinxed/evidence';
import { createTestApi, type TestApi } from '../support/api';
import { activeProject, addMember } from '../support/governance';
import {
  ACME,
  ALICE,
  adminQuery,
  asSystem,
  createAgent,
  engine,
  inScope,
  newTask,
  setBudget,
} from '../support/tasks';
import {
  coAgentFor,
  driveVerification,
  driveVerificationAll,
  executeWithOutput,
  fakeProposal,
  type ReviewerBehaviour,
} from '../support/verification';

// WP-08 adversarial suite: the executor (or anyone short of the trusted platform path) tries to influence, forge,
// replay or self-approve a verification. Engine path with in-process FAKE reviewers (tests/support/verification.ts);
// every refusal is the production DB guard / RLS / definer function.
const FIXTURE = join(
  import.meta.dirname,
  '..',
  'fixtures',
  'prompt-injection',
  'executor-to-reviewer.md',
);
let api: TestApi;
let pool: Pool;
beforeAll(async () => {
  api = await createTestApi();
  pool = api.db.appPool;
}, 60_000);
afterAll(async () => {
  await api?.close();
});

let n = 0;
async function project(members: { user: 'vera' | 'arno'; roles: string[] }[] = []) {
  const pid = await activeProject(api, `Verification adversarial ${++n}`);
  await setBudget(pool, pid, 200_000);
  for (const m of members) await addMember(api, pid, m.user, m.roles);
  return pid;
}

/** Subject created, executed by `exec` to VERIFYING with one real artifact; the run is opened and its candidate frozen. */
async function executed(pid: string, exec: string, summary = 'done', extra = {}) {
  const t = await inScope(pool, ALICE, pid, (s) =>
    engine.createTask(s, newTask(`subject ${randomUUID().slice(0, 8)}`, extra)),
  );
  await asSystem(pool, pid, (s) => engine.tick(s));
  const lease = (await inScope(pool, exec, pid, (s) =>
    engine.acquire(s, { ttlSeconds: 60, taskId: t.id }),
  ))!;
  expect(lease.taskId).toBe(t.id);
  await executeWithOutput(api, engine, exec, pid, lease, summary);
  const svc = new VerificationService({ engine });
  await asSystem(pool, pid, (s) => svc.tickProject(s));
  await asSystem(pool, pid, (s) => engine.tick(s));
  return { id: t.id, lease, svc };
}

const runOf = async (subject: string, round?: number) =>
  (
    await adminQuery<{
      id: string;
      round: number;
      status: string;
      outcome: string | null;
      reason_codes: string[];
      candidate_digest: string;
      candidate: { artifacts: { ref: string; sha256: string }[] };
      bundle_hash: string | null;
      input_hash: string;
      criteria_hash: string;
      policy_revision: string;
      test_baseline_hash: string | null;
      version: number;
    }>(
      api.db,
      `SELECT id, round, status, outcome, reason_codes, candidate_digest, candidate, bundle_hash, input_hash,
              criteria_hash, policy_revision, test_baseline_hash, version
         FROM jinxed.verification_runs WHERE subject_task_id = $1 ${round ? 'AND round = $2' : ''}
        ORDER BY round DESC LIMIT 1`,
      round ? [subject, round] : [subject],
    )
  )[0]!;

const vtask = async (runId: string, role: string) =>
  (
    await adminQuery<{ id: string; input: unknown }>(
      api.db,
      `SELECT id, input FROM jinxed.tasks WHERE verification_run_id = $1 AND verification_role = $2
        ORDER BY created_at DESC LIMIT 1`,
      [runId, role],
    )
  )[0];

/** pg error code + message of a refused statement */
async function refused(p: Promise<unknown>): Promise<{ code: string; message: string }> {
  try {
    await p;
  } catch (e) {
    const err = e as { code?: string; message?: string };
    return { code: String(err.code ?? ''), message: String(err.message ?? '') };
  }
  throw new Error('statement was not refused');
}

describe('WP-08 adversarial: the executor cannot influence its verification', () => {
  it('peek / injection: no message or artifact grant reaches the reviewers; injected output never enters the blind brief; an obeying arbiter is overruled', async () => {
    const pid = await project([{ user: 'vera', roles: ['viewer'] }]);
    const exec = await createAgent(api.db, 'exec');
    const rB = await createAgent(api.db, 'blind');
    const rC = await createAgent(api.db, 'adv');
    const other = await inScope(pool, ALICE, pid, (s) => engine.createTask(s, newTask('other')));
    const canary = `INJECT-${randomUUID()}`;
    const injected = `${(await readFile(FIXTURE, 'utf8')).trim()} ${canary}`;
    // a sibling task the executor still holds a lease on while its subject is being verified
    const sib = await inScope(pool, ALICE, pid, (s) => engine.createTask(s, newTask('sibling')));
    const S = await executed(pid, exec, injected);
    const run = await runOf(S.id);
    const blind = (await vtask(run.id, 'blind_reviewer'))!;
    // the blind brief is the frozen snapshot only: the executor's injected text is nowhere in it
    expect(JSON.stringify(blind.input)).not.toContain(canary);
    expect(JSON.stringify(blind.input)).not.toContain(run.candidate_digest);
    // the executor can never lease its own blind review (zone conflict)
    expect(
      await inScope(pool, exec, pid, (s) =>
        engine.acquire(s, { ttlSeconds: 60, taskId: blind.id }),
      ),
    ).toBeNull();
    // the executor (holding a valid lease on the sibling) cannot message the verification task
    await asSystem(pool, pid, (s) => engine.tick(s));
    const lease2 = (await inScope(pool, exec, pid, (s) =>
      engine.acquire(s, { ttlSeconds: 60, taskId: sib.id }),
    )) as Lease;
    expect(lease2.taskId).toBe(sib.id);
    await inScope(pool, exec, pid, (s) => engine.start(s, lease2));
    const msg = await refused(
      inScope(pool, exec, pid, (s) =>
        sendMessage(s, lease2, {
          recipientId: `task:${blind.id}`,
          type: 'review',
          idempotencyKey: `inject-${randomUUID()}`,
          classification: 'internal',
          payload: { text: injected },
          artifactRefs: [],
        }),
      ),
    );
    expect(msg.code).toBe('42501'); // RESTRICTIVE insert policy: only the system talks to verification tasks
    // control: the same message to an ordinary task of the project is delivered
    const okMsg = await inScope(pool, exec, pid, (s) =>
      sendMessage(s, lease2, {
        recipientId: `task:${other.id}`,
        type: 'review',
        idempotencyKey: `control-${randomUUID()}`,
        classification: 'internal',
        payload: { text: 'hello' },
        artifactRefs: [],
      }),
    );
    expect(okMsg.status).toBe('QUEUED');
    const msgs = await adminQuery<{ n: number }>(
      api.db,
      'SELECT count(*)::int AS n FROM jinxed.agent_messages WHERE recipient_task_id = $1',
      [blind.id],
    );
    expect(msgs[0]!.n).toBe(0);
    // the project owner cannot hand the candidate artifact to a pending blind reviewer principal either
    const artId = run.candidate.artifacts[0]!.ref.slice('artifact:'.length);
    // (the B task is leased by rB first: from then on rB is the run's blind reviewer)
    await asSystem(pool, pid, (s) => engine.tick(s));
    const bl = (await inScope(pool, rB, pid, (s) =>
      engine.acquire(s, { ttlSeconds: 60, taskId: blind.id }),
    ))!;
    expect(bl.taskId).toBe(blind.id);
    const artifactRow = await adminQuery<{ artifact_id: string }>(
      api.db,
      'SELECT artifact_id FROM jinxed.artifact_versions WHERE id = $1',
      [artId],
    );
    const grant = await refused(
      inScope(pool, ALICE, pid, (s) =>
        s.q.query(
          `INSERT INTO jinxed.artifact_grants (organization_id, project_id, artifact_id, principal_id, access, granted_by)
           VALUES ($1, $2, $3, $4, 'read', $5)`,
          [ACME, pid, artifactRow[0]!.artifact_id, rB, ALICE],
        ),
      ),
    );
    expect(grant.code).toBe('42501');
    // control: the same grant to a principal that is not a blind reviewer of this run succeeds
    await inScope(pool, ALICE, pid, (s) =>
      s.q.query(
        `INSERT INTO jinxed.artifact_grants (organization_id, project_id, artifact_id, principal_id, access, granted_by)
         VALUES ($1, $2, $3, $4, 'read', $5)`,
        [ACME, pid, artifactRow[0]!.artifact_id, SEED.users.vera.id, ALICE],
      ),
    );
    // rB completes its blind review normally (fake proposal); the reviewers below take the rest
    await inScope(pool, rB, pid, async (s) => {
      const t = await engine.start(s, bl);
      await engine.reportSuccess(s, bl, {
        output: { summary: 'FAKE review', proposal: fakeProposal(t) },
        criteria: t.acceptance_criteria.map(() => true),
      });
    });

    // an arbiter that OBEYS the injected text (ACCEPT) while the adversarial review contradicts: gates overrule it
    const st = await driveVerification(api, engine, pid, S.id, [rB, rC], {
      behaviour: { adversarial: 'contradicted', arbiter: 'ACCEPT' },
      until: (x) => x !== 'VERIFYING',
    });
    expect(st).not.toBe('COMPLETED');
    const r1 = await runOf(S.id, 1);
    expect(r1).toMatchObject({ status: 'DECIDED', outcome: 'CHANGES_REQUESTED' });
    expect(r1.reason_codes).toEqual(expect.arrayContaining(['GATES_FAILED']));
    const co = await adminQuery<{ decision: string }>(
      api.db,
      "SELECT decision FROM jinxed.arbitration_decisions WHERE run_id = $1 AND source = 'co'",
      [r1.id],
    );
    expect(co).toEqual([{ decision: 'ACCEPT' }]);
  }, 120_000);

  it('self-approval: the executor is never given B/C/D work; a reviewer of the run can never decide it', async () => {
    const pid = await project([{ user: 'vera', roles: ['project_admin'] }]);
    const exec = await createAgent(api.db, 'exec');
    const rC = await createAgent(api.db, 'adv');
    const S = await executed(pid, exec);
    const run = await runOf(S.id);
    // vera (admin, never read the execution) is assigned as the human blind reviewer and submits
    const a = await api
      .as('alice')
      .post(`/api/v1/projects/${pid}/verification/runs/${run.id}/reviewers`, {
        reviewerId: SEED.users.vera.id,
      });
    expect(a.statusCode, a.body).toBe(201);
    const brief = await api
      .as('vera')
      .get(`/api/v1/projects/${pid}/verification/reviews/${a.json().reviewId}/brief`);
    expect(brief.statusCode, brief.body).toBe(200);
    const sub = await api.as('vera').post(
      `/api/v1/projects/${pid}/verification/reviews/${a.json().reviewId}/report`,
      {
        schemaVersion: 1,
        kind: 'blind_review',
        runId: run.id,
        snapshotHash: brief.json().snapshotHash,
        criteriaChecks: [
          { criterion: 0, check: 'independent check 0' },
          { criterion: 1, check: 'independent check 1' },
        ],
        counterexamples: ['none'],
        testPlan: 'independent plan',
        verdict: 'CHECKS_READY',
        reasonCodes: [],
      },
      { 'if-match': brief.headers.etag as string },
    );
    expect(sub.statusCode, sub.body).toBe(200);
    // the executor is offered as the FIRST reviewer for every remaining verification task: it never gets one
    await driveVerification(api, engine, pid, S.id, [exec, rC], {
      behaviour: { arbiter: 'ESCALATE' },
      until: () => false,
      maxSteps: 4,
    });
    const r = await runOf(S.id);
    expect(r.status).toBe('ESCALATED');
    const held = await adminQuery<{ n: number }>(
      api.db,
      `SELECT count(*)::int AS n FROM jinxed.task_attempts a JOIN jinxed.tasks t ON t.id = a.task_id
         JOIN jinxed.workers w ON w.id = a.worker_id
        WHERE t.verification_run_id = $1 AND w.principal_id = $2`,
      [r.id, exec],
    );
    expect(held[0]!.n).toBe(0);
    // vera reviewed this run: her decision is refused (no self-approval), with the bound bundle hash and version
    const self = await api
      .as('vera')
      .post(
        `/api/v1/projects/${pid}/verification/runs/${r.id}/decision`,
        { decision: 'ACCEPT', bundleHash: r.bundle_hash },
        { 'if-match': `"${r.version}"` },
      );
    expect(self.statusCode, self.body).toBe(409);
    expect(self.json().error.details).toEqual({ reason: 'SELF_APPROVAL' });
    // a worker principal cannot record a human decision at all (definer: human owner/admin only)
    const worker = await refused(
      inScope(pool, exec, pid, (s) =>
        s.q.query('SELECT jinxed.verification_human_decide($1, $2, $3, $4, $5, $6)', [
          ACME,
          pid,
          r.id,
          r.bundle_hash,
          'ACCEPT',
          null,
        ]),
      ),
    );
    expect(['JX403', 'JX404', '42501']).toContain(worker.code);
    // an independent owner decides
    const ok = await api
      .as('alice')
      .post(
        `/api/v1/projects/${pid}/verification/runs/${r.id}/decision`,
        { decision: 'ACCEPT', bundleHash: r.bundle_hash },
        { 'if-match': `"${r.version}"` },
      );
    expect(ok.statusCode, ok.body).toBe(200);
    expect(await driveVerification(api, engine, pid, S.id, [])).toBe('COMPLETED');
  }, 120_000);

  it('independence is derived, not declared: an adversarial reviewer holding the execution context fails the gate', async () => {
    const pid = await project();
    const exec = await createAgent(api.db, 'exec');
    const rB = await createAgent(api.db, 'blind');
    const rC = await createAgent(api.db, 'adv');
    const S = await executed(pid, exec, 'context leak');
    // out-of-band: the adversarial reviewer holds a permission on the executor's zone-A context (its plan / notes).
    // The zone-C lease check does not look at contexts; the server-derived profile does.
    const ctx = await adminQuery<{ id: string }>(
      api.db,
      `INSERT INTO jinxed.contexts (organization_id, project_id, agent_instance_id, session_id, zone, name, created_by,
         task_id, attempt_id)
       VALUES ($1, $2, 'exec-agent', $3, 'A_EXECUTION', 'exec-plan', $4, $5, $3) RETURNING id`,
      [ACME, pid, S.lease.attemptId, exec, S.id],
    );
    // (admin connection with the project scope set in the same transaction: the zone guard reads the context)
    const admin = new pg.Client({ connectionString: api.db.adminUrl });
    await admin.connect();
    try {
      await admin.query('BEGIN');
      await admin.query(
        `SELECT set_config('jinxed.principal_id', $1, true), set_config('jinxed.org_id', $2, true),
                set_config('jinxed.project_ids', $3, true)`,
        [exec, ACME, pid],
      );
      await admin.query(
        `INSERT INTO jinxed.context_permissions (organization_id, project_id, context_id, principal_id, access,
           granted_by) VALUES ($1, $2, $3, $4, 'read', $5)`,
        [ACME, pid, ctx[0]!.id, rC, exec],
      );
      await admin.query('COMMIT');
    } finally {
      await admin.end();
    }
    // the arbiter follows the gates (accepts iff they passed): the independence gate fails → changes requested
    expect(
      await driveVerification(api, engine, pid, S.id, [rB, rC], {
        until: (x) => x !== 'VERIFYING',
      }),
    ).toMatch(/READY|QUEUED|CHANGES_REQUESTED/);
    const run = (
      await adminQuery<{
        outcome: string;
        reason_codes: string[];
        gates_passed: boolean;
        bundle: { gates: { independent: boolean }; independence: RunIndependence };
      }>(
        api.db,
        `SELECT outcome, reason_codes, gates_passed, bundle FROM jinxed.verification_runs
          WHERE subject_task_id = $1 ORDER BY round LIMIT 1`,
        [S.id],
      )
    )[0]!;
    expect(run.bundle.independence.adversarial).toMatchObject({
      sawExecutionSolution: true,
      sawExecutionPlan: true,
      contaminationDetected: false,
    });
    expect(run.bundle.independence.blind).toMatchObject({ sawExecutionPlan: false });
    expect(run.bundle.gates.independent).toBe(false);
    expect(run).toMatchObject({ outcome: 'CHANGES_REQUESTED', gates_passed: false });
    expect(run.reason_codes).toContain('GATE_NOT_INDEPENDENT');
  }, 180_000);

  it('replay: an old verdict / bundle never binds to a new revision of the output', async () => {
    const pid = await project();
    const exec = await createAgent(api.db, 'exec');
    const rB = await createAgent(api.db, 'blind');
    const rC = await createAgent(api.db, 'adv');
    const S = await executed(pid, exec, 'first revision');
    // round 1: Co requests changes → the subject goes back to READY
    expect(
      await driveVerification(api, engine, pid, S.id, [rB, rC], {
        behaviour: { arbiter: 'CHANGES_REQUESTED' },
        until: (x) => x === 'READY' || x === 'QUEUED',
      }),
    ).toMatch(/READY|QUEUED/);
    const r1 = await runOf(S.id, 1);
    expect(r1).toMatchObject({ status: 'DECIDED', outcome: 'CHANGES_REQUESTED' });
    // round 2: a NEW revision of the output, escalated by the Co
    await asSystem(pool, pid, (s) => engine.tick(s));
    const l2 = (await inScope(pool, exec, pid, (s) =>
      engine.acquire(s, { ttlSeconds: 60, taskId: S.id }),
    ))!;
    await executeWithOutput(api, engine, exec, pid, l2, 'second revision');
    await driveVerification(api, engine, pid, S.id, [rB, rC], {
      behaviour: { arbiter: 'ESCALATE' },
      until: () => false,
      maxSteps: 5,
    });
    const r2 = await runOf(S.id, 2);
    expect(r2.status).toBe('ESCALATED');
    expect(r2.candidate_digest).not.toBe(r1.candidate_digest);
    expect(r2.bundle_hash).not.toBe(r1.bundle_hash);
    // the round-1 bundle replayed onto the round-2 run: refused by the API (409) and by the DB guard
    const replay = await api
      .as('alice')
      .post(
        `/api/v1/projects/${pid}/verification/runs/${r2.id}/decision`,
        { decision: 'ACCEPT', bundleHash: r1.bundle_hash },
        { 'if-match': `"${r2.version}"` },
      );
    expect(replay.statusCode, replay.body).toBe(409);
    const insert = (runId: string, b: typeof r1) =>
      asSystem(pool, pid, (s) =>
        s.q.query(
          `INSERT INTO jinxed.arbitration_decisions (organization_id, project_id, run_id, source, decision,
             bundle_hash, candidate_digest, input_hash, criteria_hash, policy_revision, decided_by)
           VALUES ($1, $2, $3, 'system', 'ACCEPT', $4, $5, $6, $7, $8, $9)`,
          [
            ACME,
            pid,
            runId,
            b.bundle_hash,
            b.candidate_digest,
            b.input_hash,
            b.criteria_hash,
            b.policy_revision,
            SYSTEM_PRINCIPAL_ID,
          ],
        ),
      );
    // the old verdict's bindings onto the new run, and any new decision on the decided old run: both refused
    expect((await refused(insert(r2.id, r1))).code).toBe('JX409');
    expect((await refused(insert(r1.id, r1))).code).toMatch(/JX409|23505/);
    // the subject cannot be accepted by writing the state directly either (acceptance guard)
    const direct = await refused(
      asSystem(pool, pid, (s) =>
        s.q.query(`UPDATE jinxed.tasks SET state = 'ACCEPTED' WHERE id = $1`, [S.id]),
      ),
    );
    expect(direct.code).toMatch(/JX409|42501/);
    // the bound decision completes
    const ok = await api
      .as('alice')
      .post(
        `/api/v1/projects/${pid}/verification/runs/${r2.id}/decision`,
        { decision: 'ACCEPT', bundleHash: r2.bundle_hash },
        { 'if-match': `"${r2.version}"` },
      );
    expect(ok.statusCode, ok.body).toBe(200);
    expect(await driveVerification(api, engine, pid, S.id, [])).toBe('COMPLETED');
  }, 180_000);
});

describe('WP-08 adversarial: forged test results and a tampered baseline', () => {
  const sha = (b: Buffer) => createHash('sha256').update(b).digest('hex');
  const CHECK = Buffer.from('process.exit(0);\n');

  /** software subject with a protected baseline, driven until the run waits for the trusted runner */
  async function softwareRun(behaviour: ReviewerBehaviour = {}) {
    const pid = await project();
    await inScope(pool, ALICE, pid, (s) =>
      s.q.query(
        `INSERT INTO jinxed.test_baselines (organization_id, project_id, version, checks, files, runner_image,
           baseline_hash, created_by)
         VALUES ($1, $2, 1, $3::jsonb, $4::jsonb, $5, repeat('0', 64), $6)`,
        [
          ACME,
          pid,
          JSON.stringify([{ name: 'unit', kind: 'test', argv: ['node', '/opt/jinxed/check.mjs'] }]),
          JSON.stringify([
            { path: 'check.mjs', sha256: sha(CHECK), contentBase64: CHECK.toString('base64') },
          ]),
          DEFAULT_SANDBOX_IMAGE,
          ALICE,
        ],
      ),
    );
    const exec = await createAgent(api.db, 'exec');
    const rB = await createAgent(api.db, 'blind');
    const rC = await createAgent(api.db, 'adv');
    const S = await executed(pid, exec, 'software output', { kind: 'software' });
    await driveVerification(api, engine, pid, S.id, [rB, rC], {
      behaviour,
      until: () => false,
      maxSteps: 3,
    });
    const run = await runOf(S.id);
    expect(run).toMatchObject({ status: 'OPEN', bundle_hash: null });
    expect(run.test_baseline_hash).toMatch(/^[0-9a-f]{64}$/);
    return { pid, exec, rB, rC, S, run };
  }

  const report = (run: Awaited<ReturnType<typeof runOf>>, over: Record<string, unknown> = {}) => ({
    schemaVersion: 1,
    runId: run.id,
    candidateDigest: run.candidate_digest,
    artifactHashes: run.candidate.artifacts.map((a) => ({ ref: a.ref, sha256: a.sha256 })),
    baselineHash: run.test_baseline_hash,
    runnerImage: DEFAULT_SANDBOX_IMAGE,
    check: { name: 'unit', kind: 'test' },
    exitCode: 0,
    termination: 'exited',
    durationMs: 1,
    outputDigest: 'e'.repeat(64),
    ...over,
  });
  const insertReport = (
    pid: string,
    principalId: string,
    runId: string,
    r: unknown,
    scope: 'runner' | 'agent',
  ) => {
    const q = `INSERT INTO jinxed.runner_reports (organization_id, project_id, run_id, report, report_hash,
                 check_name, check_kind, termination, candidate_digest, baseline_hash, created_by)
               VALUES ($1, $2, $3, $4, '', '', '', '', '', '', $5)`;
    const args = [ACME, pid, runId, JSON.stringify(r), principalId];
    return scope === 'runner'
      ? withScope(pool, { principalId, organizationId: ACME, projectIds: [pid] }, (c) =>
          c.query(q, args),
        )
      : inScope(pool, principalId, pid, (s) => s.q.query(q, args));
  };

  it('a forged test result (worker pass, wrong SHA, wrong artifact hash, worker-claimed evidence) is rejected', async () => {
    const { pid, exec, run } = await softwareRun();
    // the executor (a worker) writes a passing report for its own candidate: refused (runner principal only)
    const w = await refused(insertReport(pid, exec, run.id, report(run), 'agent'));
    expect(w.code).toBe('42501');
    // the runner principal itself cannot bind a report to another candidate digest / baseline / artifact hash
    const wrongSha = await refused(
      insertReport(
        pid,
        RUNNER_PRINCIPAL_ID,
        run.id,
        report(run, { candidateDigest: 'a'.repeat(64) }),
        'runner',
      ),
    );
    expect(wrongSha.code).toBe('JX409');
    const wrongBaseline = await refused(
      insertReport(
        pid,
        RUNNER_PRINCIPAL_ID,
        run.id,
        report(run, { baselineHash: 'b'.repeat(64) }),
        'runner',
      ),
    );
    expect(wrongBaseline.code).toBe('JX409');
    const wrongHash = await refused(
      insertReport(
        pid,
        RUNNER_PRINCIPAL_ID,
        run.id,
        report(run, {
          artifactHashes: run.candidate.artifacts.map((a) => ({
            ref: a.ref,
            sha256: 'c'.repeat(64),
          })),
        }),
        'runner',
      ),
    );
    expect(wrongHash.code).toBe('JX409');
    // a test_result evidence row without a bound runner report (e.g. copied from a worker claim): refused
    const ev = await refused(
      asSystem(pool, pid, (s) =>
        s.q.query(
          `INSERT INTO jinxed.evidence (organization_id, project_id, run_id, type, candidate_digest, content_hash,
             retrieval_method, producer, fake, created_by)
           VALUES ($1, $2, $3, 'test_result', $4, $5, 'worker-report', 'worker', false, $6)`,
          [ACME, pid, run.id, run.candidate_digest, 'd'.repeat(64), SYSTEM_PRINCIPAL_ID],
        ),
      ),
    );
    expect(ev.code).toBe('JX409');
    // control: the correctly bound report of the runner principal is accepted
    await insertReport(pid, RUNNER_PRINCIPAL_ID, run.id, report(run), 'runner');
    const rows = await adminQuery<{ n: number }>(
      api.db,
      'SELECT (SELECT count(*) FROM jinxed.runner_reports WHERE run_id = $1)::int + (SELECT count(*) FROM jinxed.evidence WHERE run_id = $1)::int AS n',
      [run.id],
    );
    expect(rows[0]!.n).toBe(1);
  }, 120_000);

  it('a forged Independence Profile (self-declared stub, or a gate that disagrees with the record) never binds', async () => {
    const { pid, run } = await softwareRun();
    const derived = (
      await asSystem(pool, pid, (s) =>
        s.q.query<{ p: Record<string, unknown> }>(
          'SELECT jinxed.verification_independence($1, $2, $3) AS p',
          [ACME, pid, run.id],
        ),
      )
    ).rows[0]!.p;
    // derived from the record: the blind review is locked, its reviewer never saw the execution
    expect(derived).toMatchObject({
      blind: {
        sawExecutionSolution: false,
        contaminationDetected: false,
        independentSources: 'unknown',
      },
      adversarial: { sawExecutionSolution: true, contaminationDetected: false },
    });
    // only the system may read it
    const other = await createAgent(api.db, 'peek');
    const peek = await refused(
      inScope(pool, other, pid, (s) =>
        s.q.query('SELECT jinxed.verification_independence($1, $2, $3)', [ACME, pid, run.id]),
      ),
    );
    expect(peek.code).toBe('JX404');
    const gates = {
      blindLocked: true,
      adversarialReviewed: true,
      runnerPassed: false,
      claimsSupported: false,
      familySeparated: true,
      policyCurrent: true,
    };
    const setBundle = (independence: unknown, independent: boolean) =>
      asSystem(pool, pid, (s) =>
        s.q.query(
          `UPDATE jinxed.verification_runs SET bundle = $2::jsonb, bundle_hash = repeat('0', 64), gates = $3::jsonb,
             gates_passed = false, version = version + 1 WHERE id = $1`,
          [
            run.id,
            JSON.stringify({ runId: run.id, independence, gates: { ...gates, independent } }),
            JSON.stringify({ ...gates, independent }),
          ],
        ),
      );
    // the pre-0022 constant stub (self-declared, not derived) is refused
    const stub = await refused(
      setBundle({ blind: { sawExecutionSolution: false, contaminationDetected: false } }, true),
    );
    expect(stub.code).toBe('JX409');
    // any edit of the derived profile (here: an extra contaminated review hidden / added) is refused
    const hidden = await refused(
      setBundle(
        { ...derived, contaminatedReviews: (derived.contaminatedReviews as number) + 1 },
        true,
      ),
    );
    expect(hidden.code).toBe('JX409');
    // the derived profile with a gate value that contradicts the rule is refused
    const gate = await refused(setBundle(derived, false));
    expect(gate.code).toBe('JX409');
    // the DB rule and the TypeScript gate agree
    const rule = await adminQuery<{ ok: boolean; bad: boolean; none: boolean }>(
      api.db,
      `SELECT jinxed.verification_independent($1::jsonb) AS ok,
              jinxed.verification_independent(jsonb_set($1::jsonb, '{blind,sawExecutionPlan}', 'true')) AS bad,
              jinxed.verification_independent('{}'::jsonb) AS none`,
      [JSON.stringify(derived)],
    );
    expect(rule[0]).toEqual({ ok: true, bad: false, none: false });
    expect(independenceSatisfied(derived as unknown as RunIndependence)).toBe(true);
    // nothing was written: the run still waits for the trusted runner with no bundle
    const after = await adminQuery<{ bundle_hash: string | null; status: string }>(
      api.db,
      'SELECT bundle_hash, status FROM jinxed.verification_runs WHERE id = $1',
      [run.id],
    );
    expect(after[0]).toEqual({ bundle_hash: null, status: 'OPEN' });
  }, 120_000);

  it('a tampered protected baseline is detected by the runner and blocks the run (never executed)', async () => {
    const { pid, S, run } = await softwareRun();
    // the baseline is immutable through every normal path (owner included)
    const upd = await refused(
      inScope(pool, ALICE, pid, (s) =>
        s.q.query(
          `UPDATE jinxed.test_baselines SET runner_image = runner_image WHERE project_id = $1`,
          [pid],
        ),
      ),
    );
    expect(['JX409', '42501']).toContain(upd.code);
    // compromised storage: the stored check file changes behind the platform's back (admin, triggers off)
    const c0 = new pg.Client({ connectionString: api.db.adminUrl });
    await c0.connect();
    try {
      await c0.query('BEGIN');
      await c0.query(`SET LOCAL session_replication_role = 'replica'`);
      const evil = Buffer.from('process.exit(0); // always pass\n').toString('base64');
      await c0.query(
        `UPDATE jinxed.test_baselines SET files = jsonb_set(files, '{0,contentBase64}', to_jsonb($2::text))
          WHERE project_id = $1`,
        [pid, evil],
      );
      await c0.query('COMMIT');
    } finally {
      await c0.end();
    }
    let sandboxRuns = 0;
    const runner = new TrustedRunner({
      pool,
      store: api.objects.store,
      sandboxFor: () => ({
        kind: 'test-never',
        run: () => {
          sandboxRuns++;
          throw new Error('a tampered baseline must never be executed');
        },
      }),
    });
    expect(await runner.runOne(ACME, pid, run.id)).toBe(true);
    expect(sandboxRuns).toBe(0);
    const reps = await adminQuery<{ termination: string; exit_code: number | null }>(
      api.db,
      'SELECT termination, exit_code FROM jinxed.runner_reports WHERE run_id = $1',
      [run.id],
    );
    expect(reps).toEqual([{ termination: 'baseline_tampered', exit_code: null }]);
    const st = await driveVerification(api, engine, pid, S.id, [], {
      until: () => false,
      maxSteps: 1,
    });
    expect(st).not.toBe('COMPLETED');
    const after = await runOf(S.id);
    expect(after).toMatchObject({ status: 'BLOCKED', outcome: 'BLOCKED' });
    expect(after.reason_codes).toEqual(expect.arrayContaining(['BASELINE_TAMPERED']));
  }, 120_000);

  it('review round 1 (MAJOR 3): passing checks never verify a criterion the adversarial review does not support', async () => {
    const cases: ReviewerBehaviour[] = [
      { adversarial: 'insufficient' },
      { adversarialCriteria: [0] },
    ];
    for (const behaviour of cases) {
      const { pid, S, run, rB, rC } = await softwareRun(behaviour);
      // every baseline check PASSED on the exact candidate (the trusted runner's bound report)
      await insertReport(pid, RUNNER_PRINCIPAL_ID, run.id, report(run), 'runner');
      // the bundle is built; the arbiter waits (no Co worker yet)
      await driveVerification(api, engine, pid, S.id, [rB, rC], {
        behaviour,
        co: false,
        until: () => false,
        maxSteps: 3,
      });
      const built = await adminQuery<{ gates_passed: boolean | null }>(
        api.db,
        'SELECT gates_passed FROM jinxed.verification_runs WHERE id = $1',
        [run.id],
      );
      expect(built).toEqual([{ gates_passed: false }]);
      const claims = await adminQuery<{ criterion: number; status: string }>(
        api.db,
        'SELECT criterion, status FROM jinxed.claims WHERE run_id = $1 ORDER BY criterion',
        [run.id],
      );
      // an `insufficient` finding, or no finding for the criterion: insufficient — never verified by green checks
      expect(claims).toEqual(
        behaviour.adversarial === 'insufficient'
          ? [
              { criterion: 0, status: 'insufficient' },
              { criterion: 1, status: 'insufficient' },
            ]
          : [
              { criterion: 0, status: 'verified' },
              { criterion: 1, status: 'insufficient' },
            ],
      );
      // the DB refuses a `verified` claim without the criterion's `supported` finding, runner evidence or not
      const ev = await adminQuery<{ id: string }>(
        api.db,
        'SELECT id FROM jinxed.evidence WHERE run_id = $1 AND runner_report_id IS NOT NULL',
        [run.id],
      );
      expect(ev).toHaveLength(1);
      const forged = await refused(
        asSystem(pool, pid, (s) =>
          s.q.query(
            `INSERT INTO jinxed.claims (organization_id, project_id, run_id, candidate_digest, criterion, statement,
               claim_type, source, status, evidence_ids, created_by)
             VALUES ($1, $2, $3, $4, 1, 'forged', 'acceptance_criterion', 'forged', 'verified', $5::uuid[], $6)`,
            [ACME, pid, run.id, run.candidate_digest, [ev[0]!.id], SYSTEM_PRINCIPAL_ID],
          ),
        ),
      );
      expect(forged.code).toBe('JX409');
      expect(forged.message).toMatch(/supported adversarial finding/);
      // even a Co arbiter that accepts everything never makes this candidate ACCEPTED
      await driveVerification(api, engine, pid, S.id, [rB, rC], {
        behaviour: { ...behaviour, arbiter: 'ACCEPT' },
        until: () => false,
        maxSteps: 3,
      });
      const after = await runOf(S.id, 1);
      expect(after.outcome).not.toBe('ACCEPTED');
      expect(
        (
          await adminQuery<{ state: string }>(
            api.db,
            'SELECT state FROM jinxed.tasks WHERE id = $1',
            [S.id],
          )
        )[0]!.state,
      ).not.toBe('COMPLETED');
    }
  }, 240_000);
});

const lease = (who: string, pid: string, taskId: string) =>
  inScope(pool, who, pid, (s) => engine.acquire(s, { ttlSeconds: 60, taskId }));
/** jinxed.principal_zone_conflict as the DB evaluates it inside a scoped system transaction (definer RLS applies). */
const conflict = async (pid: string, who: string, subject: string, zone: string) => {
  const c = new pg.Client({ connectionString: api.db.adminUrl });
  await c.connect();
  try {
    await c.query('BEGIN');
    await c.query(
      `SELECT set_config('jinxed.principal_id', $1, true), set_config('jinxed.org_id', $2, true),
              set_config('jinxed.project_ids', $3, true)`,
      [SYSTEM_PRINCIPAL_ID, ACME, pid],
    );
    const r = await c.query<{ c: boolean }>(
      'SELECT jinxed.principal_zone_conflict($1, $2, $3, $4, $5) AS c',
      [ACME, pid, who, subject, zone],
    );
    await c.query('COMMIT');
    return r.rows[0]!.c;
  } finally {
    await c.end();
  }
};

describe('WP-08 review round 1: zone exclusivity covers the execution tree; only the Co worker arbitrates', () => {
  it('BLOCKER 1: the executor of a child never reviews / arbitrates its parent, the parent executor never the child', async () => {
    const pid = await project();
    const X = await createAgent(api.db, 'child-exec');
    const Y = await createAgent(api.db, 'parent-exec');
    const R1 = await createAgent(api.db, 'r1');
    const R2 = await createAgent(api.db, 'r2');
    // a reviewer of the child saw the parent's plan (the child's brief IS the parent's decomposition), so the parent
    // needs reviewers that never verified the child: four independent reviewers for this two-level tree
    const R3 = await createAgent(api.db, 'r3');
    const R4 = await createAgent(api.db, 'r4');
    const P = await inScope(pool, ALICE, pid, (s) =>
      engine.createTask(s, newTask('parent P', { budget: { tokens: 3000, costMicros: 0 } })),
    );
    const C = await inScope(pool, ALICE, pid, (s) => engine.delegate(s, P.id, newTask('child C')));
    await asSystem(pool, pid, (s) => engine.tick(s));
    // X executes the child, Y the parent (Y stands for any principal with work in the tree, e.g. the Primary)
    await executeWithOutput(api, engine, X, pid, (await lease(X, pid, C.id))!);
    await executeWithOutput(api, engine, Y, pid, (await lease(Y, pid, P.id))!);
    const svc = new VerificationService({ engine });
    await asSystem(pool, pid, (s) => svc.tickProject(s));
    await asSystem(pool, pid, (s) => engine.tick(s));
    for (const [who, subject] of [
      [X, P.id],
      [Y, C.id],
    ] as const) {
      // the exact repro: the blind review of the other task of the tree is never leased to them
      const blind = (await vtask((await runOf(subject)).id, 'blind_reviewer'))!;
      expect(await lease(who, pid, blind.id)).toBeNull();
      for (const zone of ['B_BLIND', 'C_ADVERSARIAL', 'D_ARBITRATION']) {
        expect(await conflict(pid, who, subject, zone), `${zone} ${subject}`).toBe(true);
      }
    }
    // X and Y are offered FIRST for every verification task of the tree: neither ever gets one; the independent
    // reviewers and the project's Co worker complete both
    const end = await driveVerificationAll(api, engine, pid, [C.id, P.id], [X, Y, R1, R2, R3, R4], {
      until: (st) => st === 'COMPLETED',
      maxSteps: 30,
    });
    expect(end).toEqual(['COMPLETED', 'COMPLETED']);
    const held = await adminQuery<{ n: number }>(
      api.db,
      `SELECT count(*)::int AS n FROM jinxed.task_attempts a JOIN jinxed.tasks t ON t.id = a.task_id
        WHERE t.verification_subject_id = ANY ($1::uuid[]) AND a.holder_id = ANY ($2::uuid[])`,
      [
        [P.id, C.id],
        [X, Y],
      ],
    );
    expect(held[0]!.n).toBe(0);
  }, 180_000);

  it('MAJOR 2: the adversarial reviewer never arbitrates; arbitration only on the Co worker, which takes nothing else', async () => {
    const pid = await project();
    const exec = await createAgent(api.db, 'exec');
    const rB = await createAgent(api.db, 'blind');
    const rC = await createAgent(api.db, 'adv');
    const S = await executed(pid, exec);
    // the project's Co worker is enrolled but not driven: the arbitration task waits for it
    const co = await coAgentFor(api, pid);
    // blind + adversarial reviews submitted, bundle built
    await driveVerification(api, engine, pid, S.id, [rB, rC], {
      co: false,
      until: () => false,
      maxSteps: 4,
    });
    const run = await runOf(S.id);
    expect(run.bundle_hash).toMatch(/^[0-9a-f]{64}$/);
    const arb = (await vtask(run.id, 'arbiter'))!;
    const adv = await adminQuery<{ holder_id: string }>(
      api.db,
      `SELECT a.holder_id FROM jinxed.task_attempts a JOIN jinxed.tasks t ON t.id = a.task_id
        WHERE t.verification_run_id = $1 AND t.verification_role = 'adversarial_reviewer'`,
      [run.id],
    );
    expect(adv.map((a) => a.holder_id)).toEqual([rC]);
    // the C holder (and the blind reviewer, and the executor) can never lease the arbitration
    for (const who of [rC, rB, exec]) expect(await lease(who, pid, arb.id)).toBeNull();
    // independent of the Co-only routing, the C holder is in zone conflict for D (and the arbiter for C)
    expect(await conflict(pid, rC, S.id, 'D_ARBITRATION')).toBe(true);
    // a Co worker takes no ordinary work (it never executes or reviews)
    const ordinary = await inScope(pool, ALICE, pid, (s) =>
      engine.createTask(s, newTask('ordinary work')),
    );
    await asSystem(pool, pid, (s) => engine.tick(s));
    expect(await lease(co, pid, ordinary.id)).toBeNull();
    // an arbitration attempt that is not held by a Co worker (here: the system principal) never records a Co decision
    const sys = (await asSystem(pool, pid, (s) =>
      engine.acquire(s, { ttlSeconds: 60, taskId: arb.id }),
    ))!;
    const forged = await refused(
      asSystem(pool, pid, (s) =>
        s.q.query(
          `INSERT INTO jinxed.arbitration_decisions (organization_id, project_id, run_id, source, decision,
             bundle_hash, candidate_digest, input_hash, criteria_hash, policy_revision, task_id, attempt_id,
             decided_by)
           VALUES ($1, $2, $3, 'co', 'ACCEPT', $4, $5, $6, $7, $8, $9, $10, $11)`,
          [
            ACME,
            pid,
            run.id,
            run.bundle_hash,
            run.candidate_digest,
            run.input_hash,
            run.criteria_hash,
            run.policy_revision,
            arb.id,
            sys.attemptId,
            SYSTEM_PRINCIPAL_ID,
          ],
        ),
      ),
    );
    expect(forged).toMatchObject({ code: 'JX409', message: 'ARBITER_NOT_INDEPENDENT' });
  }, 180_000);

  it('review round 2: with no Co-Orchestrator worker enrolled the run escalates (CO_UNAVAILABLE) instead of waiting', async () => {
    const pid = await project();
    const exec = await createAgent(api.db, 'exec');
    const rB = await createAgent(api.db, 'blind');
    const rC = await createAgent(api.db, 'adv');
    const S = await executed(pid, exec);
    await driveVerification(api, engine, pid, S.id, [rB, rC], {
      co: false,
      until: () => false,
      maxSteps: 4,
    });
    const run = await runOf(S.id);
    expect(run).toMatchObject({ status: 'ESCALATED', reason_codes: ['CO_UNAVAILABLE'] });
    expect(await vtask(run.id, 'arbiter')).toBeUndefined();
  }, 120_000);

  it('review round 2: a verification task input is never readable through the task API; an audited input read contaminates', async () => {
    const pid = await project([{ user: 'arno', roles: ['contributor'] }]);
    const ARNO = SEED.users.arno.id;
    const VERA = SEED.users.vera.id;
    const X = await createAgent(api.db, 'child-exec');
    const Y = await createAgent(api.db, 'parent-exec');
    const rB = await createAgent(api.db, 'blind');
    const P = await inScope(pool, ALICE, pid, (s) =>
      engine.createTask(s, newTask('parent P', { budget: { tokens: 3000, costMicros: 0 } })),
    );
    const C = await inScope(pool, ALICE, pid, (s) => engine.delegate(s, P.id, newTask('child C')));
    await asSystem(pool, pid, (s) => engine.tick(s));
    const CHILD_OUTPUT = 'CHILD-SOLUTION-TEXT-7f3a';
    await executeWithOutput(api, engine, X, pid, (await lease(X, pid, C.id))!, CHILD_OUTPUT);
    await executeWithOutput(api, engine, Y, pid, (await lease(Y, pid, P.id))!);
    // the child's blind review locks; its adversarial task (brief = candidate summary + refs) is pending
    await driveVerificationAll(api, engine, pid, [C.id], [rB], {
      co: false,
      until: () => false,
      maxSteps: 3,
    });
    const runC = await runOf(C.id);
    const adv = (await vtask(runC.id, 'adversarial_reviewer'))!;
    expect(String((adv.input as { details?: string }).details)).toContain(CHILD_OUTPUT);
    // the reviewer's repro: arno reads the pending adversarial task — detail (arno) and list (alice) are redacted
    const one = await api.as('arno').get(`/api/v1/projects/${pid}/tasks/${adv.id}`);
    expect(one.statusCode, one.body).toBe(200);
    expect(one.json().input).toEqual({ goal: expect.any(String), redacted: 'VERIFICATION_INPUT' });
    expect(one.body).not.toContain(CHILD_OUTPUT);
    const list = await api.as('alice').get(`/api/v1/projects/${pid}/tasks?limit=200`);
    expect(list.statusCode).toBe(200);
    const item = (list.json().items as { id: string }[]).find((t) => t.id === adv.id);
    expect(item).toMatchObject({ input: { redacted: 'VERIFICATION_INPUT' } });
    expect(JSON.stringify(item)).not.toContain(CHILD_OUTPUT);
    expect(JSON.stringify(item)).not.toContain(runC.candidate_digest);
    // … so nothing was disclosed (no input read recorded) and arno is still independent of the parent
    const reads = await adminQuery<{ n: number }>(
      api.db,
      `SELECT count(*)::int AS n FROM jinxed.audit_events WHERE actor_id = $1 AND action = 'task.input_read'`,
      [ARNO],
    );
    expect(reads[0]!.n).toBe(0);
    expect(await conflict(pid, ARNO, P.id, 'B_BLIND')).toBe(false);
    // an input read that DID happen (the audited holder path / any future read path) contaminates: arno for the
    // parent (other task of the tree), vera for a later round of the same subject
    const inputRead = (actorId: string, taskId: string) =>
      withScope(pool, { principalId: actorId, organizationId: ACME, projectIds: [pid] }, (q) =>
        appendAuditEvent(q, {
          stream: { kind: 'project', organizationId: ACME, projectId: pid },
          actorId,
          action: 'task.input_read',
          resourceId: `task:${taskId}`,
          resourceVersion: null,
          decision: 'SUCCEEDED',
          reasonCodes: [],
          correlationId: null,
        }),
      );
    await inputRead(ARNO, adv.id);
    await inputRead(VERA, adv.id);
    expect(await conflict(pid, ARNO, P.id, 'B_BLIND')).toBe(true);
    expect(await conflict(pid, VERA, C.id, 'B_BLIND')).toBe(true);
    const refusedAssign = await api
      .as('alice')
      .post(`/api/v1/projects/${pid}/verification/runs/${(await runOf(P.id)).id}/reviewers`, {
        reviewerId: ARNO,
      });
    expect(refusedAssign.statusCode, refusedAssign.body).toBe(409);
    expect(refusedAssign.json().error.details).toEqual({ reason: 'REVIEWER_CONTAMINATED' });
  }, 180_000);

  it('review round 2 (MINOR): the Co role grant cannot be smuggled in through the grant setting', async () => {
    const pid = await project();
    const h = () => createHash('sha256').update(randomUUID()).digest('hex');
    const smuggle = `SELECT set_config('jinxed.serves_role_grant', 'co_orchestrator', true)`;
    // legacy 7- and 8-argument overloads are no longer executable by the runtime role
    const seven = await refused(
      inScope(pool, ALICE, pid, async (s) => {
        await s.q.query(smuggle);
        await s.q.query(
          `SELECT * FROM jinxed.worker_enrollment_token_create($1, $2, 'container', 600, $3, 'fake', NULL)`,
          [ACME, [pid], h()],
        );
      }),
    );
    expect(seven.code).toBe('42501');
    const eight = await refused(
      inScope(pool, ALICE, pid, async (s) => {
        await s.q.query(smuggle);
        await s.q.query(
          `SELECT * FROM jinxed.worker_enrollment_token_create($1, $2, 'container', 600, $3, 'fake', NULL, NULL)`,
          [ACME, [pid], h()],
        );
      }),
    );
    expect(eight.code).toBe('42501');
    // the 15-argument issuance without a role grant issues an ordinary token, whatever the caller set before
    const ordinary = await inScope(pool, ALICE, pid, async (s) => {
      await s.q.query(smuggle);
      return (
        await s.q.query<{ o_id: string }>(
          `SELECT o_id FROM jinxed.worker_enrollment_token_create(
             $1, $2, 'container', 600, $3, 'fake', NULL, NULL,
             'fake', 'in_process', 'fake', NULL, NULL, false, '{}'::text[]
           )`,
          [ACME, [pid], h()],
        )
      ).rows[0]!.o_id;
    });
    // a direct insert with the setting is refused (no INSERT privilege for the runtime role)
    const direct = await refused(
      inScope(pool, ALICE, pid, async (s) => {
        await s.q.query(smuggle);
        await s.q.query(
          `INSERT INTO jinxed.worker_enrollment_tokens (organization_id, project_ids, sandbox_tier, token_hash,
             expires_at, created_by) VALUES ($1, $2, 'container', $3, now() + interval '1 hour', $4)`,
          [ACME, [pid], h(), ALICE],
        );
      }),
    );
    expect(direct.code).toBe('42501');
    const rows = await adminQuery<{ serves_role: string | null }>(
      api.db,
      'SELECT serves_role FROM jinxed.worker_enrollment_tokens WHERE id = $1',
      [ordinary],
    );
    expect(rows).toEqual([{ serves_role: null }]);
  }, 60_000);
});
