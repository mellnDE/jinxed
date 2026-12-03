import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { adminQuery } from '../support/tasks';
import {
  createTask,
  createWorkerTestEnv,
  issueToken,
  projectWithBudget,
  startWorker,
  taskRow,
  tick,
  type TestWorker,
  type WorkerTestEnv,
} from '../support/worker';

// WP-05 / G05 end-to-end on the real path: API (HTTP socket) creates the task → scheduler tick → worker leases over
// the worker gateway → FakeHarness runs the fake agent in a hardened container → artifacts + result → VERIFYING →
// scheduler verification → COMPLETED. Postgres, S3 (artifacts) and Docker are real; no model is called.
let env: WorkerTestEnv;
let P: string;
let w: TestWorker;
beforeAll(async () => {
  env = await createWorkerTestEnv();
  P = await projectWithBudget(env, 'WP05 e2e');
  w = await startWorker(env, await issueToken(env, P));
}, 120_000);
afterAll(async () => {
  await env?.close();
});

describe('API → scheduler → lease → worker → FakeHarness → verification', () => {
  it('success scenario reaches COMPLETED with artifacts, settled usage and a worker-bound attempt', async () => {
    const id = await createTask(env, P, 'fake-scenario:success write the report');
    expect((await taskRow(env, id)).state).toBe('READY');
    await tick(env);
    expect((await taskRow(env, id)).state).toBe('QUEUED');
    const out = await w.agent.runOnce();
    expect(out).toMatchObject({
      taskId: id,
      status: 'reported',
      reportedOutcome: 'succeeded',
      taskState: 'VERIFYING',
    });
    await tick(env);
    const t = await taskRow(env, id);
    expect(t.state).toBe('COMPLETED');
    const result = t.result as {
      output: { summary: string; artifacts: string[]; trust: string };
      criteria: boolean[];
    };
    expect(result.criteria).toEqual([true, true]);
    expect(result.output.trust).toBe('untrusted');
    expect(result.output.artifacts).toHaveLength(2); // report.txt + result.json
    const att = await adminQuery<{
      worker_id: string;
      worker_session_id: string;
      zone: string;
      status: string;
    }>(
      env.api.db,
      'SELECT worker_id, worker_session_id, zone, status FROM jinxed.task_attempts WHERE task_id = $1',
      [id],
    );
    expect(att).toEqual([
      expect.objectContaining({ worker_id: w.workerId, zone: 'A_EXECUTION', status: 'SUCCEEDED' }),
    ]);
    const usage = await adminQuery<{ charged_tokens: string; source: string }>(
      env.api.db,
      'SELECT charged_tokens, source FROM jinxed.usage_records WHERE task_id = $1',
      [id],
    );
    expect(usage).toEqual([{ charged_tokens: '200', source: 'worker' }]);
  }, 60_000);
});
