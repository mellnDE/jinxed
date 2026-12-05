import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { adminQuery } from '../support/tasks';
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

// WP-07 chaos (G07 "orchestrator crash mid-plan"): a REAL child process runs the production orchestration loop and is
// killed with SIGKILL (a) in the middle of materialising an approved plan (inside the transaction that binds the Co
// verdict and creates the step tasks) and (b) right after a tick committed. A fresh loop recovers from the database
// alone: every step task exists exactly once, the verdict is bound once, nothing is duplicated.
const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, '../..');
const CHILD = path.join(here, 'orchestration-crash-worker.ts');

let env: WorkerTestEnv;
let P: string;
let workers: TestWorker[];
let childEnv: NodeJS.ProcessEnv;

beforeAll(async () => {
  env = await createWorkerTestEnv();
  await defineAgent(env, { ref: 'chaos-exec', modelFamily: 'fake-family-x' });
  P = await orchestratedProject(env, 'WP07 chaos', {
    assignments: [{ role: 'executor', mode: 'DYNAMIC', ref: null }],
  });
  workers = [
    await startWorker(env, await issueToken(env, P), { name: 'chaos-1' }),
    await startWorker(env, await issueToken(env, P), { name: 'chaos-2' }),
    // WP-08: every child is independently verified (blind ≠ executor ≠ adversarial/arbiter) — three principals
    await startWorker(env, await issueToken(env, P), { name: 'chaos-3' }),
    // a blind reviewer must never have worked in the request tree nor reviewed a step adversarially (review round 1:
    // tree-wide zone exclusivity) and the adversarial reviewer is neither executor nor blind reviewer: three more
    // independent workers, plus the Co-Orchestrator worker (plan review + arbitration only) startReviewers enrolls
    ...(await startReviewers(env, P, { count: 3 })),
  ];
  childEnv = { PATH: process.env.PATH, NODE_OPTIONS: '', JX_CHAOS_DB_URL: env.api.db.appUrl };
}, 180_000);
afterAll(async () => {
  await env?.close();
});

function runChild(args: {
  point: string;
}): Promise<{ signal: NodeJS.Signals | null; out: string; err: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['--import', 'tsx', CHILD, JSON.stringify(args)], {
      cwd: repoRoot,
      env: childEnv,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let out = '';
    let err = '';
    child.stdout.on('data', (d: Buffer) => (out += d.toString()));
    child.stderr.on('data', (d: Buffer) => (err += d.toString()));
    const timer = setTimeout(() => child.kill('SIGKILL'), 60_000);
    child.on('error', reject);
    child.on('exit', (_code, signal) => {
      clearTimeout(timer);
      resolve({ signal, out, err });
    });
  });
}

const stepTasks = (planId: string) =>
  adminQuery<{ plan_step: string }>(
    env.api.db,
    'SELECT plan_step FROM jinxed.tasks WHERE plan_id = $1 ORDER BY 1',
    [planId],
  );

describe('G07 chaos: orchestrator killed mid-plan', () => {
  it('SIGKILL while materialising an approved plan: nothing half-created; a fresh loop materialises it exactly once', async () => {
    const r = await startRequest(env, P, {
      goal: 'FAKE chaos',
      details: withPlan(fakePlan([step('a'), step('b', { dependsOn: ['a'] }), step('c')])),
    });
    // run until the Co review has been reported (co task VERIFYING) — the next tick binds it and materialises
    await drive(env, workers, async () => {
      const p = (await planRows(env, r.taskId))[0];
      return !!p?.co_task_id && (await stateOf(env, p.co_task_id)) === 'VERIFYING';
    });
    const plan = (await planRows(env, r.taskId))[0]!;
    const child = await runChild({ point: 'materialize:step:2' });
    expect(child.signal, child.err).toBe('SIGKILL');
    // the whole transaction died: no review row, no step task, plan still under review, request still VERIFYING
    expect((await planRows(env, r.taskId))[0]!.status).toBe('UNDER_REVIEW');
    expect(await stepTasks(plan.id)).toEqual([]);
    expect(
      await adminQuery(env.api.db, 'SELECT 1 FROM jinxed.plan_reviews WHERE plan_id = $1', [
        plan.id,
      ]),
    ).toEqual([]);
    expect(await stateOf(env, r.taskId)).toBe('VERIFYING');
    expect(await stateOf(env, plan.co_task_id!)).toBe('VERIFYING');

    // recovery: a fresh loop (no in-memory state) from the DB alone
    const rep = await orchestrationLoop(env).tickOnce();
    expect(rep.totals.materialized).toBe(1);
    expect((await stepTasks(plan.id)).map((t) => t.plan_step)).toEqual(['a', 'b', 'c']);
    expect(
      await adminQuery(env.api.db, 'SELECT 1 FROM jinxed.plan_reviews WHERE plan_id = $1', [
        plan.id,
      ]),
    ).toHaveLength(1);
    // a second tick changes nothing
    await orchestrationLoop(env).tickOnce();
    expect(await stepTasks(plan.id)).toHaveLength(3);
    await drive(env, workers, async () => (await stateOf(env, r.taskId)) === 'COMPLETED', {
      rounds: 30,
    });
  }, 240_000);

  it('SIGKILL right after a committed tick: the next loop neither loses nor duplicates the plan or its Co task', async () => {
    const r = await startRequest(env, P, { goal: 'FAKE chaos 2' });
    await drive(env, workers, async () => (await stateOf(env, r.taskId)) === 'VERIFYING');
    const child = await runChild({ point: 'after-tick' });
    expect(child.signal, child.err).toBe('SIGKILL');
    expect(JSON.parse(child.out.trim()).totals.underReview).toBe(1);
    const before = await planRows(env, r.taskId);
    expect(before.map((p) => p.status)).toEqual(['UNDER_REVIEW']);
    await orchestrationLoop(env).tickOnce();
    await orchestrationLoop(env).tickOnce();
    expect(await planRows(env, r.taskId)).toEqual(before);
    const coTasks = await adminQuery(
      env.api.db,
      `SELECT 1 FROM jinxed.tasks WHERE orchestration_role = 'co_orchestrator' AND verification_subject_id = $1`,
      [r.taskId],
    );
    expect(coTasks).toHaveLength(1);
    await drive(env, workers, async () => (await stateOf(env, r.taskId)) === 'COMPLETED', {
      rounds: 30,
    });
  }, 240_000);
});
