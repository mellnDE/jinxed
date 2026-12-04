import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { gateForKind } from '@jinxed/harness-adapters';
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

// WP-06: the worker applies the per-task harness gate BEFORE starting a harness. A worker configured with the gate of
// an UNVERIFIED adapter (here: `pi`, driving the FakeHarness so no real CLI runs) refuses sensitive tasks with
// POLICY_DENIED and runs non-sensitive ones; the lease brief carries the server-derived sensitivity attributes.
let env: WorkerTestEnv;
let P: string;
let w: TestWorker;
beforeAll(async () => {
  env = await createWorkerTestEnv();
  P = await projectWithBudget(env, 'WP06 worker gate');
  w = await startWorker(env, await issueToken(env, P), { taskGate: (t) => gateForKind('pi', t) });
}, 120_000);
afterAll(async () => {
  await env?.close();
});

describe('worker harness gate (WP-06)', () => {
  it('the lease brief carries classification, risk class and requested capabilities', async () => {
    const id = await createTask(env, P, 'fake-scenario:success brief', {
      riskClass: 'medium',
      classification: 'confidential',
      requestedCapabilities: ['repo.read'],
    });
    await tick(env);
    const acq = await w.client.acquire(30, P);
    expect(acq?.lease.taskId).toBe(id);
    expect(acq?.task).toMatchObject({
      classification: 'confidential',
      riskClass: 'medium',
      requestedCapabilities: ['repo.read'],
      zone: 'A_EXECUTION',
    });
    // run it through the agent: refused by the gate without starting the harness
    const out = await w.agent.process(acq!);
    expect(out).toMatchObject({ taskId: id, status: 'reported', reportedOutcome: 'failed' });
    expect(w.harness.eventsOf(acq!.lease.attemptId)).toEqual([]);
    const t = await taskRow(env, id);
    expect(t.failure_kind).toBe('POLICY_DENIED');
  });

  it('a non-sensitive task runs normally under the gate (and the session is terminated afterwards)', async () => {
    const id = await createTask(env, P, 'fake-scenario:success plain');
    await tick(env);
    const out = await w.agent.runOnce();
    expect(out).toMatchObject({ taskId: id, status: 'reported', reportedOutcome: 'succeeded' });
  });
});
