import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  LocalProcessTransport,
  SessionHomes,
  createNativeAdapter,
  gateForKind,
  type NativeHarnessAdapter,
} from '@jinxed/harness-adapters';
import { FakeSecretBroker } from '@jinxed/secret-broker';
import { WorkerGatewayClient, type LeaseRefBody } from '@jinxed/worker-runtime';
import { SIM_SCRIPT } from '../support/harness-contract';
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

/**
 * WP-06 review round 1, MAJOR 1 (end to end, MOCK simulator — no real CLI or provider): the REAL Claude Code adapter
 * drives the Claude stream-json simulator inside a real WorkerAgent against the real API. Every artifact the worker
 * uploads is recorded and scanned for the credential canary:
 * - the agent prints the key and the process exits non-zero → the final-message artifact is scrubbed;
 * - the agent writes the key (raw / encoded) into out/ → the worker's detector quarantines ALL outputs (nothing is
 *   uploaded) and the attempt fails POLICY_DENIED (SECRET_IN_OUTPUT).
 */
class RecordingClient extends WorkerGatewayClient {
  readonly uploads: { name: string; bytes: Buffer }[] = [];
  override async submitArtifact(
    lease: LeaseRefBody,
    a: { name: string; mimeType: string; bytes: Uint8Array },
  ) {
    this.uploads.push({ name: a.name, bytes: Buffer.from(a.bytes) });
    return super.submitArtifact(lease, a);
  }
}

let env: WorkerTestEnv;
let P: string;
let w: TestWorker;
let client: RecordingClient;
let adapter: NativeHarnessAdapter;
const broker = new FakeSecretBroker();

beforeAll(async () => {
  env = await createWorkerTestEnv();
  P = await projectWithBudget(env, 'WP06 r1 output secret scan');
  client = new RecordingClient(env.baseUrl);
  const ref = `fake://wp06-r1-scan/${P}`;
  w = await startWorker(env, await issueToken(env, P, 'container', 'alice', 'claude-code'), {
    client,
    enrollHarness: 'claude-code',
    taskGate: (t) => gateForKind('claude-code', t),
    credentialRefs: [ref],
    makeHarness: ({ handles, organizationId }) => {
      broker.register(ref, {
        organizationId,
        projectId: P,
        purposes: ['harness.provider.claude-code'],
      });
      adapter = createNativeAdapter('claude-code', {
        transport: new LocalProcessTransport(),
        executable: { command: process.execPath, prefixArgs: [SIM_SCRIPT['claude-code']] },
        handles,
        homes: new SessionHomes(join(env.root, 'sessions')),
        secrets: broker,
        limits: { graceMs: 1000 },
      });
      return adapter;
    },
    outputSecretScan: (id) => adapter.outputSecretScan(id),
  });
}, 120_000);
afterAll(async () => {
  await env?.close();
});

const canary = () => {
  const c = broker.canariesForLeakTests();
  expect(c.length).toBe(1);
  return c[0]!;
};
const encoded = (k: string) => {
  const b = Buffer.from(k);
  return [b.toString('base64').slice(4, -4), b.toString('hex'), encodeURIComponent(k)];
};
function assertNoCanaryUploaded(from: number) {
  const k = canary();
  for (const u of client.uploads.slice(from)) {
    const text = u.bytes.toString('utf8');
    expect(text, u.name).not.toContain(k);
    for (const e of encoded(k)) expect(text, u.name).not.toContain(e);
  }
}

describe('worker output secret scan (WP-06 round 1, MAJOR 1)', () => {
  it('exact repro end to end: key printed, exit 3 → uploaded final-message artifact is scrubbed', async () => {
    const before = client.uploads.length;
    const id = await createTask(env, P, 'sim-scenario:leak-crash plain task');
    await tick(env);
    const out = await w.agent.runOnce();
    expect(out).toMatchObject({ taskId: id, status: 'reported', reportedOutcome: 'failed' });
    const final = client.uploads.slice(before).find((u) => u.name === 'harness-final-message.txt');
    expect(final, 'the final message is collected and uploaded on failure').toBeTruthy();
    expect(final!.bytes.toString('utf8')).toContain('[REDACTED]');
    assertNoCanaryUploaded(before);
  });

  it('key written into out/ (raw and encoded) → nothing uploaded, failed POLICY_DENIED SECRET_IN_OUTPUT', async () => {
    const before = client.uploads.length;
    const id = await createTask(env, P, 'sim-scenario:leak-file plain task');
    await tick(env);
    const out = await w.agent.runOnce();
    expect(out).toMatchObject({ taskId: id, status: 'reported', reportedOutcome: 'failed' });
    expect(client.uploads.length).toBe(before);
    const t = await taskRow(env, id);
    expect(t.failure_kind).toBe('POLICY_DENIED');
    expect(JSON.stringify(t)).not.toContain(canary());
  });

  it('a clean run uploads its outputs (positive control), none carrying the canary', async () => {
    const before = client.uploads.length;
    const id = await createTask(env, P, 'sim-scenario:success plain task');
    await tick(env);
    const out = await w.agent.runOnce();
    expect(out).toMatchObject({ taskId: id, status: 'reported', reportedOutcome: 'succeeded' });
    expect(client.uploads.slice(before).map((u) => u.name)).toContain('result.json');
    assertNoCanaryUploaded(before);
  });
});
