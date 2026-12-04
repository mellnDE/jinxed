import { spawn, type ChildProcess } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { TrustedRunner } from '@jinxed/verification';
import { DEFAULT_SANDBOX_IMAGE, WorkspaceManager } from '@jinxed/worker-runtime';
import { newKey } from '../support/api';
import { ACME, adminQuery } from '../support/tasks';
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
  waitFor,
  type WorkerTestEnv,
} from '../support/worker';

// WP-08 chaos: the trusted runner or a reviewer dies mid-verification (real SIGKILL of a real process). Nothing
// half-done may count: no report / review is persisted by the dead process, the run waits, and a fresh runner /
// reviewer completes it exactly once.
const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, '../..');
const RUNNER_CHILD = path.join(here, 'verification-crash-worker.ts');
const WORKER_MAIN = path.join(repoRoot, 'apps/worker/src/main.ts');

let env: WorkerTestEnv;
let wsRoot: string;
const children: ChildProcess[] = [];
beforeAll(async () => {
  env = await createWorkerTestEnv();
  wsRoot = await mkdtemp(path.join(tmpdir(), 'jinxed-chaos-vws-'));
}, 120_000);
afterAll(async () => {
  for (const c of children) if (c.exitCode === null) c.kill('SIGKILL');
  await env?.close();
  await new WorkspaceManager(wsRoot).init();
  await rm(wsRoot, { recursive: true, force: true });
});

const exited = (c: ChildProcess) =>
  new Promise<void>((r) => (c.exitCode !== null || c.signalCode ? r() : c.once('exit', () => r())));

const sha = (b: Buffer) => createHash('sha256').update(b).digest('hex');
const CHECK = Buffer.from(
  "import fs from 'node:fs'; JSON.parse(fs.readFileSync('/workspace/candidate/result.json', 'utf8')); process.exit(0);\n",
);

describe('WP-08 chaos: a crash mid-verification loses nothing and counts nothing twice', () => {
  it('the trusted runner is SIGKILLed after the checks ran, before persisting: a fresh runner completes once', async () => {
    const P = await projectWithBudget(env, 'WP08 chaos runner');
    const b = await env.api.as('alice').post(
      `/api/v1/projects/${P}/verification/test-baselines`,
      {
        checks: [{ name: 'unit', kind: 'test', argv: ['node', '/opt/jinxed/check.mjs'] }],
        files: [{ path: 'check.mjs', sha256: sha(CHECK), contentBase64: CHECK.toString('base64') }],
        runnerImage: DEFAULT_SANDBOX_IMAGE,
      },
      { 'idempotency-key': newKey() },
    );
    expect(b.statusCode, b.body).toBe(201);
    const exec = await startWorker(env, await issueToken(env, P), { name: 'chaos-runner-exec' });
    const reviewers = await startReviewers(env, P);
    const id = await createTask(env, P, 'fake-scenario:success chaos runner', { kind: 'software' });
    await tick(env);
    expect((await exec.agent.runOnce())?.taskId).toBe(id);
    // blind + adversarial phases until the run waits for the trusted runner
    let runId = '';
    await waitFor(
      async () => {
        await tick(env);
        for (const r of reviewers) await r.agent.runOnce();
        const r = await adminQuery<{ id: string; adv: number }>(
          env.api.db,
          `SELECT v.id, (SELECT count(*)::int FROM jinxed.reviews x WHERE x.run_id = v.id AND x.kind = 'ADVERSARIAL'
                           AND x.status = 'SUBMITTED') AS adv
             FROM jinxed.verification_runs v WHERE v.subject_task_id = $1 AND v.status = 'OPEN'`,
          [id],
        );
        runId = r[0]?.id ?? '';
        return (r[0]?.adv ?? 0) > 0;
      },
      60_000,
      200,
    );
    await tick(env);
    expect((await taskRow(env, id)).state).toBe('VERIFYING');

    const child = spawn(
      process.execPath,
      [
        '--import',
        'tsx',
        RUNNER_CHILD,
        JSON.stringify({ organizationId: ACME, projectId: P, runId }),
      ],
      {
        cwd: repoRoot,
        env: {
          PATH: process.env.PATH,
          NODE_OPTIONS: '',
          JINXED_PROFILE: 'test',
          JX_CHAOS_DB_URL: env.api.db.appUrl,
        },
        stdio: ['ignore', 'pipe', 'pipe'],
      },
    );
    children.push(child);
    let out = '';
    child.stdout!.on('data', (d: Buffer) => (out += d.toString()));
    child.stderr!.on('data', (d: Buffer) => (out += d.toString()));
    await exited(child);
    expect(child.signalCode, out).toBe('SIGKILL');
    expect(out).toContain('checks-ran');
    // nothing of the dead runner was persisted; the run is still due
    const none = await adminQuery<{ n: number }>(
      env.api.db,
      'SELECT count(*)::int AS n FROM jinxed.runner_reports WHERE run_id = $1',
      [runId],
    );
    expect(none[0]!.n).toBe(0);
    await tick(env);
    expect((await taskRow(env, id)).state).toBe('VERIFYING');
    // a fresh runner re-runs the (deterministic) checks and persists exactly once; the task completes
    const runner = new TrustedRunner({ pool: env.api.db.appPool, store: env.api.objects.store });
    expect((await runner.dueRuns()).map((d) => d.runId)).toContain(runId);
    expect(await runner.runOnce()).toBe(1);
    expect(await runner.runOnce()).toBe(0);
    const t = await settleVerification(env, id, reviewers);
    expect(t.state).toBe('COMPLETED');
    const reps = await adminQuery<{ check_name: string; exit_code: number }>(
      env.api.db,
      'SELECT check_name, exit_code FROM jinxed.runner_reports WHERE run_id = $1',
      [runId],
    );
    expect(reps).toEqual([{ check_name: 'unit', exit_code: 0 }]);
  }, 240_000);

  it('a reviewer worker process is SIGKILLed mid-review: lease expiry, another reviewer completes, no half review counts', async () => {
    const P = await projectWithBudget(env, 'WP08 chaos reviewer');
    const exec = await startWorker(env, await issueToken(env, P), { name: 'chaos-rev-exec' });
    // the blind review takes ~3 s (FakeHarness marker), the window in which the reviewer process dies
    const id = await createTask(env, P, 'fake-scenario:success fake-review:slow chaos reviewer');
    await tick(env);
    expect((await exec.agent.runOnce())?.taskId).toBe(id);
    await tick(env);
    const blindTask = (
      await adminQuery<{ id: string }>(
        env.api.db,
        `SELECT t.id FROM jinxed.tasks t JOIN jinxed.verification_runs v ON v.id = t.verification_run_id
          WHERE v.subject_task_id = $1 AND t.verification_role = 'blind_reviewer'`,
        [id],
      )
    )[0]!.id;

    const child = spawn(process.execPath, ['--import', 'tsx', WORKER_MAIN], {
      cwd: repoRoot,
      env: {
        PATH: process.env.PATH,
        NODE_OPTIONS: '',
        JINXED_PROFILE: 'test',
        JINXED_WORKER_GATEWAY_URL: env.baseUrl,
        JINXED_WORKER_WORKSPACE_QUOTA_MB: '64',
        JINXED_WORKER_ENROLLMENT_TOKEN: await issueToken(env, P),
        JINXED_WORKER_NAME: 'chaos-reviewer',
        JINXED_WORKER_SANDBOX: 'container',
        JINXED_WORKER_WORKSPACE_ROOT: wsRoot,
        JINXED_WORKER_LEASE_TTL_S: '5',
        JINXED_WORKER_MAX_RUN_MS: '8000',
        JINXED_WORKER_POLL_MS: '100',
        JINXED_WORKER_HEARTBEAT_MS: '1000',
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    children.push(child);
    let out = '';
    child.stdout!.on('data', (d: Buffer) => (out += d.toString()));
    child.stderr!.on('data', (d: Buffer) => (out += d.toString()));
    await waitFor(async () => (await taskRow(env, blindTask)).state === 'RUNNING', 60_000);
    child.kill('SIGKILL');
    await exited(child);
    expect(child.signalCode, out).toBe('SIGKILL');
    // nothing was submitted; the lease expires and the blind task is requeued
    await waitFor(
      async () => {
        await tick(env);
        return (await taskRow(env, blindTask)).state === 'QUEUED';
      },
      30_000,
      500,
    );
    const reviews = await adminQuery<{ status: string; report: unknown }>(
      env.api.db,
      `SELECT r.status, r.report FROM jinxed.reviews r WHERE r.task_id = $1`,
      [blindTask],
    );
    expect(reviews.every((r) => r.report === null && r.status === 'PENDING')).toBe(true);
    const locks = await adminQuery<{ n: number }>(
      env.api.db,
      `SELECT count(*)::int AS n FROM jinxed.review_locks l JOIN jinxed.verification_runs v ON v.id = l.run_id
        WHERE v.subject_task_id = $1`,
      [id],
    );
    expect(locks[0]!.n).toBe(0);
    // fresh in-process reviewers complete the verification (the dead reviewer's principal is fenced off)
    const reviewers = await startReviewers(env, P);
    const t = await settleVerification(env, id, reviewers, { maxSteps: 40 });
    expect(t.state).toBe('COMPLETED');
    const att = await adminQuery<{ status: string }>(
      env.api.db,
      'SELECT status FROM jinxed.task_attempts WHERE task_id = $1 ORDER BY attempt_no',
      [blindTask],
    );
    expect(att.map((a) => a.status)).toEqual(['LOST', 'SUCCEEDED']);
    const locked = await adminQuery<{ n: number }>(
      env.api.db,
      `SELECT count(*)::int AS n FROM jinxed.reviews r JOIN jinxed.verification_runs v ON v.id = r.run_id
        WHERE v.subject_task_id = $1 AND r.kind = 'BLIND' AND r.status = 'LOCKED'`,
      [id],
    );
    expect(locked[0]!.n).toBe(1);
  }, 240_000);
});
