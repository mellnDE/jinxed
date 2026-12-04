import { createHash } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { TrustedRunner } from '@jinxed/verification';
import { DEFAULT_SANDBOX_IMAGE } from '@jinxed/worker-runtime';
import { newKey } from '../support/api';
import { adminQuery } from '../support/tasks';
import {
  createTask,
  createWorkerTestEnv,
  issueToken,
  projectWithBudget,
  startReviewers,
  startWorker,
  taskRow,
  tick,
  type TestWorker,
  type WorkerTestEnv,
} from '../support/worker';

// WP-08 / G08 trusted deterministic runner on the real path: a SOFTWARE task's acceptance needs the protected
// baseline checks run by the trusted runner (container sandbox, `--network none`, baseline read-only at /opt/jinxed)
// against the exact candidate bytes from S3. The executor's self-reported pass is never consulted.
let env: WorkerTestEnv;
beforeAll(async () => {
  env = await createWorkerTestEnv();
}, 120_000);
afterAll(async () => {
  await env?.close();
});

const sha = (b: Buffer) => createHash('sha256').update(b).digest('hex');
// The protected check: the candidate's result.json must claim every criterion AND carry the required marker in its
// summary (argv[2]); exit code 0 only then. Executed WITHOUT a shell.
const CHECK = Buffer.from(
  [
    "import fs from 'node:fs';",
    "const r = JSON.parse(fs.readFileSync('/workspace/candidate/result.json', 'utf8'));",
    "const ok = Array.isArray(r.criteria) && r.criteria.every((x) => x === true) && String(r.summary).includes(process.argv[2] ?? '');",
    'process.exit(ok ? 0 : 1);',
  ].join('\n'),
);

async function baseline(P: string, marker: string) {
  const r = await env.api.as('alice').post(
    `/api/v1/projects/${P}/verification/test-baselines`,
    {
      checks: [{ name: 'unit', kind: 'test', argv: ['node', '/opt/jinxed/check.mjs', marker] }],
      files: [{ path: 'check.mjs', sha256: sha(CHECK), contentBase64: CHECK.toString('base64') }],
      runnerImage: DEFAULT_SANDBOX_IMAGE,
    },
    { 'idempotency-key': newKey() },
  );
  expect(r.statusCode, r.body).toBe(201);
  return r.json() as { id: string; baselineHash: string; version: number };
}

interface Crew {
  P: string;
  exec: TestWorker;
  reviewers: TestWorker[];
}
async function crew(name: string): Promise<Crew> {
  const P = await projectWithBudget(env, name);
  const exec = await startWorker(env, await issueToken(env, P, 'container', 'alice'), {
    name: `${name.toLowerCase().replace(/[^a-z0-9]+/g, '-')}-exec`,
  });
  return { P, exec, reviewers: await startReviewers(env, P) };
}

/** settle loop with the trusted runner in it (the production scheduler runs RunnerLoop next to the verification loop) */
async function settle(c: Crew, id: string, runner: TrustedRunner, maxSteps = 30) {
  for (let i = 0; i < maxSteps; i++) {
    await tick(env);
    const t = await taskRow(env, id);
    if (['COMPLETED', 'FAILED', 'READY', 'BLOCKED', 'CANCELLED'].includes(t.state)) return t;
    await runner.runOnce();
    for (const w of c.reviewers) await w.agent.runOnce();
  }
  return taskRow(env, id);
}

const runner = () => new TrustedRunner({ pool: env.api.db.appPool, store: env.api.objects.store });

describe('G08: the trusted runner is the only source of test results', () => {
  it('a software task completes only after the protected baseline passed on the exact candidate bytes', async () => {
    const c = await crew('G08 runner pass');
    const b = await baseline(c.P, 'fake success');
    const id = await createTask(env, c.P, 'fake-scenario:success runner pass', {
      kind: 'software',
    });
    await tick(env);
    expect(await c.exec.agent.runOnce()).toMatchObject({ taskId: id, taskState: 'VERIFYING' });
    const t = await settle(c, id, runner());
    expect(t.state).toBe('COMPLETED');
    const [run] = await adminQuery<{
      id: string;
      candidate_digest: string;
      candidate: { artifacts: { ref: string; sha256: string }[] };
      test_baseline_hash: string;
      bundle: { gates: { runnerPassed: boolean }; runner: { exitCode: number }[] };
    }>(
      env.api.db,
      `SELECT id, candidate_digest, candidate, test_baseline_hash, bundle FROM jinxed.verification_runs
        WHERE subject_task_id = $1`,
      [id],
    );
    expect(run!.test_baseline_hash).toBe(b.baselineHash);
    expect(run!.bundle.gates.runnerPassed).toBe(true);
    // the report carries the ACTUAL exit code, the candidate digest, the artifact hashes and the baseline hash
    const reps = await adminQuery<{
      exit_code: number;
      termination: string;
      candidate_digest: string;
      baseline_hash: string;
      created_by: string;
      report: { artifactHashes: { ref: string; sha256: string }[]; runnerImage: string };
    }>(
      env.api.db,
      `SELECT exit_code, termination, candidate_digest, baseline_hash, created_by, report
         FROM jinxed.runner_reports WHERE run_id = $1`,
      [run!.id],
    );
    expect(reps).toHaveLength(1);
    expect(reps[0]).toMatchObject({
      exit_code: 0,
      termination: 'exited',
      candidate_digest: run!.candidate_digest,
      baseline_hash: b.baselineHash,
      created_by: '00000000-0000-4000-8000-00000000f003',
    });
    expect(reps[0]!.report.runnerImage).toBe(DEFAULT_SANDBOX_IMAGE);
    expect(reps[0]!.report.artifactHashes.map((a) => a.sha256).sort()).toEqual(
      run!.candidate.artifacts.map((a) => a.sha256).sort(),
    );
    // test evidence comes from the trusted runner only and is not marked fake
    const ev = await adminQuery<{ producer: string; fake: boolean }>(
      env.api.db,
      `SELECT producer, fake FROM jinxed.evidence WHERE run_id = $1 AND type = 'test_result'`,
      [run!.id],
    );
    expect(ev).toEqual([{ producer: 'trusted-runner', fake: false }]);
    // a second pass is a no-op (insert-if-absent; the run is decided)
    expect(await runner().runOnce()).toBe(0);
  }, 180_000);

  it("a worker's self-reported pass does not count: a failing protected check blocks completion", async () => {
    const c = await crew('G08 runner fail');
    await baseline(c.P, 'MARKER-THE-CANDIDATE-DOES-NOT-HAVE');
    const id = await createTask(env, c.P, 'fake-scenario:success runner fail', {
      kind: 'software',
    });
    await tick(env);
    // the executor reports success with every criterion met
    expect(await c.exec.agent.runOnce()).toMatchObject({
      taskId: id,
      reportedOutcome: 'succeeded',
      taskState: 'VERIFYING',
    });
    const t = await settle(c, id, runner());
    expect(t.state).not.toBe('COMPLETED');
    const [run] = await adminQuery<{
      id: string;
      outcome: string;
      gates_passed: boolean;
      bundle: { gates: { runnerPassed: boolean } };
    }>(
      env.api.db,
      'SELECT id, outcome, gates_passed, bundle FROM jinxed.verification_runs WHERE subject_task_id = $1 ORDER BY round LIMIT 1',
      [id],
    );
    expect(run).toMatchObject({ outcome: 'CHANGES_REQUESTED', gates_passed: false });
    expect(run!.bundle.gates.runnerPassed).toBe(false);
    const rep = await adminQuery<{ exit_code: number; termination: string }>(
      env.api.db,
      'SELECT exit_code, termination FROM jinxed.runner_reports WHERE run_id = $1',
      [run!.id],
    );
    expect(rep).toEqual([{ exit_code: 1, termination: 'exited' }]);
    // no acceptance decision can be recorded against failed gates
    const acc = await adminQuery<{ n: number }>(
      env.api.db,
      `SELECT count(*)::int AS n FROM jinxed.verification_runs WHERE subject_task_id = $1 AND outcome = 'ACCEPTED'`,
      [id],
    );
    expect(acc[0]!.n).toBe(0);
  }, 180_000);

  it('a software task without a protected baseline is BLOCKED (fail closed)', async () => {
    const c = await crew('G08 runner none');
    const id = await createTask(env, c.P, 'fake-scenario:success runner none', {
      kind: 'software',
    });
    await tick(env);
    await c.exec.agent.runOnce();
    await tick(env);
    const runs = await adminQuery<{ status: string; reason_codes: string[] }>(
      env.api.db,
      'SELECT status, reason_codes FROM jinxed.verification_runs WHERE subject_task_id = $1',
      [id],
    );
    expect(runs).toEqual([{ status: 'BLOCKED', reason_codes: ['TEST_BASELINE_MISSING'] }]);
    expect((await taskRow(env, id)).state).not.toBe('COMPLETED');
  }, 120_000);
});
