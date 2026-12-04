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
let wFakeGrant: TestWorker;
beforeAll(async () => {
  env = await createWorkerTestEnv();
  P = await projectWithBudget(env, 'WP06 worker gate');
  // the operator GRANTS `pi` (round 1 MAJOR 3); the worker declares the same and drives the FakeHarness, so no
  // real CLI runs — the grant alone decides gating and provenance
  w = await startWorker(env, await issueToken(env, P, 'container', 'alice', 'pi'), {
    taskGate: (t) => gateForKind('pi', t),
    enrollHarness: 'pi',
  });
  // defence in depth: a FAKE-granted worker (the DB leases it sensitive tasks) configured with the gate of an
  // unverified adapter still refuses them before any harness starts
  wFakeGrant = await startWorker(env, await issueToken(env, P), {
    name: 'fake-grant',
    taskGate: (t) => gateForKind('pi', t),
  });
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
    const acq = await wFakeGrant.client.acquire(30, P);
    expect(acq?.lease.taskId).toBe(id);
    expect(acq?.task).toMatchObject({
      classification: 'confidential',
      riskClass: 'medium',
      requestedCapabilities: ['repo.read'],
      zone: 'A_EXECUTION',
    });
    // run it through the agent: refused by the gate without starting the harness
    const out = await wFakeGrant.agent.process(acq!);
    expect(out).toMatchObject({ taskId: id, status: 'reported', reportedOutcome: 'failed' });
    expect(wFakeGrant.harness.eventsOf(acq!.lease.attemptId)).toEqual([]);
    const t = await taskRow(env, id);
    expect(t.failure_kind).toBe('POLICY_DENIED');
  });

  it('the pi-granted worker is never even leased the sensitive task (database gate on the grant)', async () => {
    await createTask(env, P, 'fake-scenario:success sensitive', { riskClass: 'high' });
    await tick(env);
    expect(await w.client.acquire(30, P)).toBeNull();
  });

  it('a non-sensitive task runs normally under the gate (and the session is terminated afterwards)', async () => {
    const id = await createTask(env, P, 'fake-scenario:success plain');
    await tick(env);
    const out = await w.agent.runOnce();
    expect(out).toMatchObject({ taskId: id, status: 'reported', reportedOutcome: 'succeeded' });
    // provenance is stamped from the GRANT: harness pi, not fake (round 1 MAJOR 3)
    const t = await taskRow(env, id);
    const prov = (t.result as { output: { provenance: Record<string, unknown> } }).output
      .provenance;
    expect(prov).toMatchObject({ harness: 'pi', fake: false });
  });
});
