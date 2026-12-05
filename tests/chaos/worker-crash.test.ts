import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { adminQuery } from '../support/tasks';
import { WorkspaceManager } from '@jinxed/worker-runtime';
import {
  cancelOpenTasks,
  createTask,
  createWorkerTestEnv,
  issueToken,
  projectWithBudget,
  startReviewers,
  taskRow,
  tick,
  waitFor,
  type WorkerTestEnv,
} from '../support/worker';

// WP-05 chaos (G05 "worker crash mid-task → lease expiry → recovery, no duplicate effects"): the REAL apps/worker
// process (container sandbox, FakeHarness `slow`) is SIGKILLed while its attempt runs. The lease must expire, the
// scheduler must requeue the task, a NEW worker process must finish it (reaping the orphaned sandbox of its
// predecessor — second test), and exactly one attempt may have produced effects (artifacts, usage, result).
const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, '../..');
const MAIN = path.join(repoRoot, 'apps/worker/src/main.ts');
const NAME = 'chaos-worker';

let env: WorkerTestEnv;
let P: string;
let wsRoot: string;
const children: ChildProcess[] = [];

beforeAll(async () => {
  env = await createWorkerTestEnv();
  P = await projectWithBudget(env, 'WP05 chaos');
  wsRoot = await mkdtemp(path.join(tmpdir(), 'jinxed-chaos-ws-'));
}, 120_000);
afterAll(async () => {
  for (const c of children) if (c.exitCode === null) c.kill('SIGKILL');
  await env?.close();
  // A SIGKILLed worker leaves its tmpfs workspace mounted: init() unmounts stale workspace mounts.
  await new WorkspaceManager(wsRoot).init();
  await rm(wsRoot, { recursive: true, force: true });
});

/** Starts apps/worker with a minimal, explicit environment (no shell, argv array, no control-plane credentials). */
function startWorkerProcess(token: string): { child: ChildProcess; out: () => string } {
  const child = spawn(process.execPath, ['--import', 'tsx', MAIN], {
    cwd: repoRoot,
    env: {
      PATH: process.env.PATH,
      NODE_OPTIONS: '',
      JINXED_PROFILE: 'test',
      JINXED_WORKER_GATEWAY_URL: env.baseUrl,
      JINXED_WORKER_WORKSPACE_QUOTA_MB: '64',
      JINXED_WORKER_ENROLLMENT_TOKEN: token,
      JINXED_WORKER_NAME: NAME,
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
  return { child, out: () => out };
}

function sandboxesOf(host: string): string[] {
  const r = spawnSync(
    'docker',
    [
      'ps',
      '-a',
      '--quiet',
      '--filter',
      'label=jinxed.sandbox=1',
      '--filter',
      `label=jinxed.sandbox.group=${host}`,
    ],
    { encoding: 'utf8' },
  );
  return r.stdout.split('\n').filter(Boolean);
}

type AttemptRow = {
  id: string;
  attempt_no: number;
  status: string;
  failure_kind: string | null;
  worker_id: string;
};
const attempts = (taskId: string) =>
  adminQuery<AttemptRow>(
    env.api.db,
    'SELECT id, attempt_no, status, failure_kind, worker_id FROM jinxed.task_attempts WHERE task_id = $1 ORDER BY attempt_no',
    [taskId],
  );

describe('G05 chaos: SIGKILL of the real worker process mid-task', () => {
  it('lease expiry → requeue → a fresh worker completes; one LOST + one SUCCEEDED attempt, no duplicate effects', async () => {
    const taskId = await createTask(env, P, 'fake-scenario:slow chaos');
    await tick(env);

    const w1 = startWorkerProcess(await issueToken(env, P));
    await waitFor(async () => (await taskRow(env, taskId)).state === 'RUNNING', 60_000);
    // The FakeHarness `slow` run is now inside a container sandbox of this worker.
    await waitFor(async () => sandboxesOf(NAME).length > 0, 10_000);
    // WP-08: independent in-process reviewers; the blind one takes the subject's blind review (frozen snapshot only)
    // while the executor runs — the only QUEUED work then.
    // (startReviewers also enrolls the project's Co-Orchestrator worker: arbitration is leased to it only)
    const revs = await startReviewers(env, P);
    const rev = revs[0];
    await tick(env);
    const blind = await rev!.agent.runOnce();
    expect(blind?.taskId).toBeDefined();
    expect(blind!.taskId).not.toBe(taskId);
    w1.child.kill('SIGKILL');
    await new Promise<void>((r) =>
      w1.child.exitCode !== null ? r() : w1.child.once('exit', () => r()),
    );
    expect(w1.child.signalCode).toBe('SIGKILL');
    expect(w1.out()).not.toMatch(/jx[ew]_[A-Za-z0-9_-]{20,}/); // no enrollment/session token in worker logs

    // Nobody renews the lease: once the TTL passed the scheduler's expiry step requeues the task.
    await waitFor(
      async () => {
        await tick(env);
        return (await taskRow(env, taskId)).state === 'QUEUED';
      },
      30_000,
      500,
    );
    const lost = await attempts(taskId);
    expect(lost.map((a) => [a.attempt_no, a.status, a.failure_kind])).toEqual([
      [1, 'LOST', 'LEASE_LOST'],
    ]);
    // The crashed attempt produced no effects that reached the control plane.
    const noEffects = await adminQuery<{ n: string }>(
      env.api.db,
      `SELECT (SELECT count(*) FROM jinxed.artifact_grants WHERE session_id = $1)
            + (SELECT count(*) FROM jinxed.usage_records WHERE attempt_id = $1) AS n`,
      [lost[0]!.id],
    );
    expect(noEffects[0]!.n).toBe('0');

    // A replacement worker process (same host name) reaps the orphaned sandbox and finishes the task; the reviewers
    // verify it (blind lock → adversarial → Co arbitration) until it completes.
    const w2 = startWorkerProcess(await issueToken(env, P));
    await tick(env);
    await waitFor(
      async () => {
        await tick(env);
        if ((await taskRow(env, taskId)).state === 'VERIFYING') {
          for (const r of revs) await r.agent.runOnce();
        }
        return (await taskRow(env, taskId)).state === 'COMPLETED';
      },
      90_000,
      500,
    );
    expect(w2.out()).toMatch(/worker enrolled/);

    const all = await attempts(taskId);
    expect(all.map((a) => [a.attempt_no, a.status])).toEqual([
      [1, 'LOST'],
      [2, 'SUCCEEDED'],
    ]);
    expect(all[0]!.worker_id).not.toBe(all[1]!.worker_id);
    const effects = await adminQuery<{ session_id: string; n: string }>(
      env.api.db,
      `SELECT g.session_id::text, count(*)::text AS n FROM jinxed.artifact_grants g
         JOIN jinxed.artifacts a ON a.id = g.artifact_id
        WHERE g.project_id = $1 AND g.session_id IS NOT NULL
          AND g.session_id IN (SELECT id FROM jinxed.task_attempts WHERE task_id = $2)
        GROUP BY g.session_id`,
      [P, taskId],
    );
    expect(effects.map((e) => e.session_id)).toEqual([all[1]!.id]);
    const usage = await adminQuery<{ attempt_id: string; charged_tokens: string }>(
      env.api.db,
      'SELECT attempt_id, charged_tokens::text FROM jinxed.usage_records WHERE task_id = $1',
      [taskId],
    );
    // exactly ONE settled attempt (the reservation floor applies to self-reported usage, ADR-0020)
    expect(usage).toEqual([{ attempt_id: all[1]!.id, charged_tokens: '1000' }]);
    const t = await taskRow(env, taskId);
    expect(t.attempt_count).toBe(2);

    w2.child.kill('SIGTERM');
    await new Promise<void>((r) =>
      w2.child.exitCode !== null ? r() : w2.child.once('exit', () => r()),
    );
    // No sandbox of either worker process survives (in-container kill timer + reaping + --rm).
    await waitFor(async () => sandboxesOf(NAME).length === 0, 20_000, 500);
  }, 180_000);

  it('a restarted worker reaps the still-running sandbox of its killed predecessor', async () => {
    const taskId = await createTask(env, P, 'fake-scenario:hang chaos');
    await tick(env);
    const w1 = startWorkerProcess(await issueToken(env, P));
    await waitFor(async () => (await taskRow(env, taskId)).state === 'RUNNING', 60_000);
    await waitFor(async () => sandboxesOf(NAME).length > 0, 10_000);
    const orphan = sandboxesOf(NAME);
    w1.child.kill('SIGKILL');
    await new Promise<void>((r) =>
      w1.child.exitCode !== null ? r() : w1.child.once('exit', () => r()),
    );
    // The orphan keeps running after its worker died (until its in-container kill timer)...
    expect(sandboxesOf(NAME)).toEqual(orphan);
    // ...until the next worker process with the same host label starts and reaps it before taking work.
    const w2 = startWorkerProcess(await issueToken(env, P));
    await waitFor(async () => /orphaned sandboxes of a dead worker process/.test(w2.out()), 30_000);
    expect(sandboxesOf(NAME).filter((id) => orphan.includes(id))).toEqual([]);
    await cancelOpenTasks(env, P);
    w2.child.kill('SIGTERM');
    await new Promise<void>((r) =>
      w2.child.exitCode !== null ? r() : w2.child.once('exit', () => r()),
    );
    await waitFor(async () => sandboxesOf(NAME).length === 0, 30_000, 500);
  }, 180_000);
});
