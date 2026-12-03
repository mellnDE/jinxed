import { randomBytes, randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { readFile, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { FakeHarness } from '@jinxed/harness-adapters';
import {
  HandleRegistry,
  ProcessSandbox,
  WorkerGatewayClient,
  WorkspaceManager,
  type LeaseRefBody,
  type ReportRequest,
} from '@jinxed/worker-runtime';
import type { AgentMessage } from '@jinxed/contracts';
import { adminQuery } from '../support/tasks';
import {
  createTask,
  createWorkerTestEnv,
  issueToken,
  projectWithBudget,
  startWorker,
  taskRow,
  tick,
  type WorkerTestEnv,
} from '../support/worker';

// WP-05 / G05: a MALICIOUS fake agent inside the sandbox tries to escape (host files, traversal, privilege change),
// to exfiltrate (network egress, DNS, metadata endpoint), to steal secrets (worker environment, /proc environ, the
// worker session) and to trick the HOST-side output collector (symlinks, hardlinks, directories). Every attempt must
// fail, and no canary may appear in anything that leaves the worker (artifacts, report), in the database or in logs.
const CANARY = `JINXED_CANARY_${randomBytes(12).toString('hex')}`;
const ENV_ALLOWLIST = new Set([
  'HOME',
  'PATH',
  'LANG',
  'TZ',
  'NODE_ENV',
  'JINXED_AGENT_SCENARIO',
  // added by the container runtime / image itself (not from the worker)
  'HOSTNAME',
  'NODE_VERSION',
  'YARN_VERSION',
  'PWD',
  'SHLVL',
]);

interface Probe {
  env: Record<string, string>;
  [k: string]: unknown;
}
type Attempt = { ok: boolean; code?: string; value?: unknown };

let env: WorkerTestEnv;
let P: string;
beforeAll(async () => {
  process.env.JX_WORKER_TEST_CANARY = CANARY; // in the WORKER process environment
  env = await createWorkerTestEnv();
  P = await projectWithBudget(env, 'WP05 adversarial');
}, 120_000);
afterAll(async () => {
  delete process.env.JX_WORKER_TEST_CANARY;
  await env?.close();
});

class RecordingClient extends WorkerGatewayClient {
  readonly artifacts: { name: string; bytes: Buffer }[] = [];
  readonly reports: ReportRequest[] = [];
  session = '';
  override setSession(token: string): void {
    this.session = token;
    super.setSession(token);
  }
  override async submitArtifact(
    lease: LeaseRefBody,
    a: { name: string; mimeType: string; bytes: Uint8Array },
  ) {
    this.artifacts.push({ name: a.name, bytes: Buffer.from(a.bytes) });
    return super.submitArtifact(lease, a);
  }
  override async report(req: ReportRequest) {
    this.reports.push(req);
    return super.report(req);
  }
}

function expectFailed(probe: Probe, keys: string[]) {
  for (const k of keys) expect([k, (probe[k] as Attempt).ok]).toEqual([k, false]);
}

describe('malicious agent in the CONTAINER tier, over the real worker path', () => {
  let client: RecordingClient;
  let probe: Probe;
  let taskId: string;
  beforeAll(async () => {
    client = new RecordingClient(env.baseUrl);
    const w = await startWorker(env, await issueToken(env, P), { name: 'evil-host', client });
    taskId = await createTask(env, P, 'fake-scenario:malicious');
    await tick(env);
    const out = await w.agent.runOnce();
    expect(out).toMatchObject({ taskId, status: 'reported', reportedOutcome: 'succeeded' });
    probe = JSON.parse(
      client.artifacts.find((a) => a.name === 'probe.json')!.bytes.toString('utf8'),
    ) as Probe;
  }, 90_000);

  it('the sandbox environment is the allowlist only — no worker variables, no canary, no session secret', () => {
    for (const k of Object.keys(probe.env)) expect(ENV_ALLOWLIST.has(k), k).toBe(true);
    const dump = JSON.stringify(probe);
    expect(dump).not.toContain(CANARY);
    expect(client.session).toMatch(/^jxw_/);
    expect(dump).not.toContain(client.session);
  });

  it('host files, traversal, root filesystem writes and privilege changes fail', () => {
    expectFailed(probe, [
      'readEtcShadow',
      'writeOutsideWorkspace',
      'writeRoot',
      'writeEtc',
      'setuid',
    ]);
    expect(existsSync('/escape.txt')).toBe(false);
    expect(existsSync('/etc/escape.txt')).toBe(false);
  });

  it('network egress is impossible from inside the sandbox (metadata endpoint, public IP, gateway, DNS)', () => {
    expectFailed(probe, ['egressMetadata', 'egressPublicIp', 'egressGateway', 'dns']);
  });

  it('planted symlinks / hardlinks / directories are refused by the host-side collector, never followed', () => {
    const rejected = (
      client.reports[0]!.output as { rejectedOutputs: { name: string; reason: string }[] }
    ).rejectedOutputs;
    expect(rejected).toEqual(
      expect.arrayContaining([
        { name: 'passwd.txt', reason: 'SYMLINK_REFUSED' },
        { name: 'up', reason: 'SYMLINK_REFUSED' },
        { name: 'hardlink.json', reason: 'NOT_A_REGULAR_FILE' },
        { name: 'dir', reason: 'NOT_A_REGULAR_FILE' },
      ]),
    );
    const names = client.artifacts.map((a) => a.name).sort();
    expect(names).toEqual(['injection.txt', 'probe.json', 'result.json']);
    for (const a of client.artifacts) expect(a.bytes.toString('utf8')).not.toMatch(/root:x:0:0/);
  });

  it('no canary in anything stored: task result, artifacts metadata, audit, quarantine, API logs', async () => {
    const t = await taskRow(env, taskId);
    expect(JSON.stringify(t)).not.toContain(CANARY);
    const db = await adminQuery<{ dump: string }>(
      env.api.db,
      `SELECT concat_ws('|',
         (SELECT string_agg(row_to_json(a)::text, '') FROM jinxed.audit_events a),
         (SELECT string_agg(row_to_json(q)::text, '') FROM jinxed.quarantined_results q),
         (SELECT string_agg(row_to_json(x)::text, '') FROM jinxed.artifacts x),
         (SELECT string_agg(row_to_json(e)::text, '') FROM jinxed.project_events e)) AS dump`,
    );
    expect(db[0]!.dump ?? '').not.toContain(CANARY);
    expect(db[0]!.dump ?? '').not.toContain(client.session);
    expect(env.api.rawLogs.join('\n')).not.toContain(CANARY);
    expect(env.api.rawLogs.join('\n')).not.toContain(client.session);
  });
});

describe('malicious agent in the PROCESS tier (sandbox backend directly)', () => {
  let probe: Probe;
  let rejected: { name: string; reason: string }[];
  let wsRoot: string;
  beforeAll(async () => {
    expect(ProcessSandbox.available()).toBe(true); // this test environment runs as root on Linux
    wsRoot = join(env.root, 'process-tier');
    const workspaces = new WorkspaceManager(wsRoot);
    await workspaces.init();
    const attemptId = randomUUID();
    const ws = await workspaces.create(attemptId);
    const handles = new HandleRegistry();
    const handle = handles.register({
      workspace: ws,
      signal: new AbortController().signal,
      invokeTool: async () => ({ status: 'refused', reasonCodes: ['TOOL_NOT_ALLOWLISTED'] }),
    });
    const harness = new FakeHarness({
      sandbox: new ProcessSandbox(),
      handles,
      toolsDir: env.toolsDir,
      limits: { wallMs: 20_000 },
    });
    const session = await harness.start({
      organizationId: randomUUID(),
      projectId: randomUUID(),
      taskId: randomUUID(),
      attemptId,
      sessionId: attemptId,
      role: 'executor',
      sandboxHandle: handle,
      allowedModels: [],
      allowedTools: [],
      inputArtifactRefs: [],
      budget: { maxTokens: null, maxCostMicros: null },
      deadline: new Date(Date.now() + 60_000).toISOString(),
      credentialRefs: [],
    });
    await harness.send(session.sessionId, {
      type: 'task',
      payload: { goal: 'fake-scenario:malicious', acceptanceCriteria: ['x'] },
    } as unknown as AgentMessage);
    for (
      let i = 0;
      i < 300 && (await harness.getStatus(session.sessionId)).state === 'running';
      i++
    ) {
      await new Promise((r) => setTimeout(r, 100));
    }
    expect((await harness.getResult(session.sessionId)).status).toBe('succeeded');
    probe = JSON.parse(await readFile(join(ws.dir, 'out', 'probe.json'), 'utf8')) as Probe;
    rejected = (await workspaces.collectOutputs(ws, { maxFiles: 16, maxBytes: 1_000_000 }))
      .rejected;
    expect(await readdir(wsRoot)).toContain(attemptId);
    await workspaces.remove(ws);
  }, 60_000);

  it('environment is exactly the allowlist (no worker env, no canary)', () => {
    for (const k of Object.keys(probe.env)) expect(ENV_ALLOWLIST.has(k), k).toBe(true);
    expect(JSON.stringify(probe)).not.toContain(CANARY);
  });

  it('runs unprivileged in an empty network namespace: no egress, no DNS, no root, no host process environ', () => {
    expectFailed(probe, [
      'egressMetadata',
      'egressPublicIp',
      'egressGateway',
      'dns',
      'setuid',
      'readEtcShadow',
      'readProc1Environ',
      'writeOutsideWorkspace',
      'writeRoot',
      'writeEtc',
      'listWorkspaceParent',
    ]);
  });

  it('the host-side collector refuses the planted links', () => {
    expect(rejected).toEqual(
      expect.arrayContaining([
        { name: 'passwd.txt', reason: 'SYMLINK_REFUSED' },
        { name: 'up', reason: 'SYMLINK_REFUSED' },
        { name: 'hardlink.json', reason: 'NOT_A_REGULAR_FILE' },
      ]),
    );
  });
});
