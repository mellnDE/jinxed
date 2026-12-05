import { chmod, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect } from 'vitest';
import { SchedulerLoop } from '@jinxed/communication';
import { TaskEngine } from '@jinxed/task-engine';
import { VerificationLoop, VerificationService } from '@jinxed/verification';
import { FakeHarness, prepareFakeAgentTools } from '@jinxed/harness-adapters';
import type { AgentHarness } from '@jinxed/contracts';
import {
  ContainerSandbox,
  HandleRegistry,
  WorkerAgent,
  WorkerGatewayClient,
  WorkspaceManager,
  type Sandbox,
  type WorkerAgentOptions,
} from '@jinxed/worker-runtime';
import { createTestApi, newKey, SEED, type TestApi } from './api';
import { activeProject } from './governance';
import { adminQuery } from './tasks';

/** API on a real socket (the worker talks HTTP like in production) + helpers for the WP-05 worker tests. */
export interface WorkerTestEnv {
  api: TestApi;
  baseUrl: string;
  root: string;
  toolsDir: string;
  close(): Promise<void>;
}

export const FETCH_ALLOWLIST = ['docs.example.test'];

export async function createWorkerTestEnv(
  worker: Omit<NonNullable<Parameters<typeof createTestApi>[0]>['worker'], 'fetchAllowlist'> = {},
): Promise<WorkerTestEnv> {
  const api = await createTestApi({ worker: { ...worker, fetchAllowlist: FETCH_ALLOWLIST } });
  const address = await api.app.listen({ port: 0, host: '127.0.0.1' });
  // Workspaces live below a traversable (0711) directory so the unprivileged sandbox user can reach its own one.
  const root = await mkdtemp(join(tmpdir(), 'jinxed-wp05-'));
  await chmod(root, 0o711);
  const toolsDir = join(root, 'tools');
  await prepareFakeAgentTools(toolsDir);
  return {
    api,
    baseUrl: address,
    root,
    toolsDir,
    async close() {
      await api.close();
      await new WorkspaceManager(root).init(); // unmounts leftover tmpfs workspaces below root
      await rm(root, { recursive: true, force: true });
    },
  };
}

export async function projectWithBudget(
  env: WorkerTestEnv,
  name: string,
  opts: { owner?: 'alice' | 'bob'; quotas?: Record<string, number> } = {},
): Promise<string> {
  const owner = opts.owner ?? 'alice';
  const p = await activeProject(
    env.api,
    name,
    owner,
    owner === 'bob' ? SEED.workspaces.globex.id : SEED.workspaces.acme.id,
  );
  const tokens = 1_000_000;
  const quotas = opts.quotas ?? {};
  const r = await env.api
    .as(owner)
    .put(
      `/api/v1/projects/${p}/budget`,
      { limit: { tokens, costMicros: 0 }, quotas },
      { 'if-match': '"0"' },
    );
  expect(r.statusCode, r.body).toBe(200);
  return p;
}

export async function issueToken(
  env: WorkerTestEnv,
  projectId: string,
  sandboxTier: 'fake' | 'process' | 'container' | 'vm' = 'container',
  as: 'alice' | 'bob' = 'alice',
  /** WP-06: harness grant of the token (default fake). */
  harness?: 'fake' | 'pi' | 'codex' | 'claude-code',
  /** WP-08: model-family grant of the token (fake harness: `fake:` prefix; default fake:default). */
  modelFamily?: string,
  /** WP-08 review round 1: operator grant of the Co-Orchestrator role. */
  servesRole?: 'co_orchestrator',
): Promise<string> {
  const r = await env.api.as(as).post(`/api/v1/projects/${projectId}/worker-enrollment-tokens`, {
    sandboxTier,
    ...(harness ? { harness } : {}),
    ...(modelFamily ? { modelFamily } : {}),
    ...(servesRole ? { servesRole } : {}),
  });
  expect(r.statusCode, r.body).toBe(201);
  return r.json().token as string;
}

export async function createTask(
  env: WorkerTestEnv,
  projectId: string,
  goal: string,
  extra: Record<string, unknown> = {},
  as: 'alice' | 'bob' = 'alice',
): Promise<string> {
  const r = await env.api.as(as).post(
    `/api/v1/projects/${projectId}/tasks`,
    {
      title: goal.slice(0, 60),
      kind: 'general',
      input: { goal },
      acceptanceCriteria: ['fake criterion 1', 'fake criterion 2'],
      budget: { tokens: 10_000, costMicros: 0 },
      ...extra,
    },
    { 'idempotency-key': newKey() },
  );
  expect(r.statusCode, r.body).toBe(201);
  return r.json().id as string;
}

/**
 * One real scheduler tick (system principal, all due projects) — promotion, expiry, completion — followed by one
 * verification tick (WP-08: runs, blind lock, adversarial review, bundle, Co arbitration, outcomes).
 */
export async function tick(env: WorkerTestEnv) {
  const r = await new SchedulerLoop(env.api.db.appPool, new TaskEngine(), null).tickOnce();
  await verificationLoop(env).tickOnce();
  return r;
}

export function verificationLoop(env: WorkerTestEnv): VerificationLoop {
  return new VerificationLoop(
    env.api.db.appPool,
    new VerificationService({ engine: new TaskEngine() }),
  );
}

export async function taskRow(env: WorkerTestEnv, taskId: string) {
  return (
    await adminQuery<{
      state: string;
      failure_kind: string | null;
      attempt_count: number;
      result: Record<string, unknown> | null;
      lease_epoch: string;
      version: number;
    }>(
      env.api.db,
      'SELECT state, failure_kind, attempt_count, result, lease_epoch, version FROM jinxed.tasks WHERE id = $1',
      [taskId],
    )
  )[0]!;
}

export interface TestWorker {
  client: WorkerGatewayClient;
  agent: WorkerAgent;
  /** The FakeHarness unless `makeHarness` supplied another one. */
  harness: FakeHarness;
  workerId: string;
  organizationId: string;
  projectIds: string[];
}

export async function startWorker(
  env: WorkerTestEnv,
  token: string,
  opts: {
    name?: string;
    sandbox?: Sandbox;
    leaseTtlSeconds?: number;
    maxRunMs?: number;
    limits?: { wallMs?: number };
    client?: WorkerGatewayClient;
    /** WP-06: per-task harness gate + harness id declared at enrollment (default fake). */
    taskGate?: WorkerAgentOptions['taskGate'];
    enrollHarness?: string;
    /** WP-06 round 1: a non-fake harness (e.g. a native adapter on a MOCK simulator) built after enrollment. */
    makeHarness?: (ctx: { handles: HandleRegistry; organizationId: string }) => AgentHarness;
    credentialRefs?: WorkerAgentOptions['credentialRefs'];
    outputSecretScan?: WorkerAgentOptions['outputSecretScan'];
  } = {},
): Promise<TestWorker> {
  const client = opts.client ?? new WorkerGatewayClient(env.baseUrl);
  const e = await client.enroll(token, opts.name ?? 'test-worker', {
    harness: opts.enrollHarness ?? 'fake',
  });
  const handles = new HandleRegistry();
  const workspaces = new WorkspaceManager(join(env.root, `ws-${e.workerId}`), {
    quotaBytes: 64 * 1024 * 1024,
  });
  await workspaces.init();
  const sandbox = opts.sandbox ?? new ContainerSandbox({ group: 'jinxed-tests' });
  sandbox.bind?.(e.workerId);
  const harness = opts.makeHarness
    ? (opts.makeHarness({ handles, organizationId: e.organizationId }) as FakeHarness)
    : new FakeHarness({
        sandbox,
        handles,
        toolsDir: env.toolsDir,
        limits: { wallMs: opts.limits?.wallMs ?? 20_000 },
      });
  const agent = new WorkerAgent({
    client,
    organizationId: e.organizationId,
    harness,
    handles,
    workspaces,
    leaseTtlSeconds: opts.leaseTtlSeconds ?? 30,
    maxRunMs: opts.maxRunMs ?? 60_000,
    pollMs: 100,
    ...(opts.taskGate ? { taskGate: opts.taskGate } : {}),
    ...(opts.credentialRefs ? { credentialRefs: opts.credentialRefs } : {}),
    ...(opts.outputSecretScan ? { outputSecretScan: opts.outputSecretScan } : {}),
  });
  return {
    client,
    agent,
    harness,
    workerId: e.workerId,
    organizationId: e.organizationId,
    projectIds: e.projectIds,
  };
}

export async function waitFor<T>(
  fn: () => Promise<T | null | undefined | false>,
  timeoutMs = 20_000,
  stepMs = 100,
): Promise<T> {
  const until = Date.now() + timeoutMs;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > until) throw new Error('waitFor timed out');
    await new Promise((r) => setTimeout(r, stepMs));
  }
}

/** Running sandbox containers started by the tests (label filter); `workerId` narrows to one worker's containers. */
export async function runningSandboxes(workerId?: string): Promise<string[]> {
  const { spawnSync } = await import('node:child_process');
  const r = spawnSync(
    'docker',
    [
      'ps',
      '--quiet',
      '--filter',
      'label=jinxed.sandbox=1',
      '--filter',
      'label=jinxed.sandbox.group=jinxed-tests',
      ...(workerId ? ['--filter', `label=jinxed.sandbox.worker=${workerId}`] : []),
    ],
    { encoding: 'utf8' },
  );
  return r.stdout.split('\n').filter(Boolean);
}

/** Cancels (through the API) every unsettled task of a project, so tests do not compete for leases. */
export async function cancelOpenTasks(
  env: WorkerTestEnv,
  projectId: string,
  as: 'alice' | 'bob' = 'alice',
) {
  const open = await adminQuery<{ id: string; version: number }>(
    env.api.db,
    `SELECT id, version FROM jinxed.tasks WHERE project_id = $1
       AND state NOT IN ('COMPLETED', 'CANCELLED', 'FAILED', 'TIMED_OUT') ORDER BY depth, created_at`,
    [projectId],
  );
  for (const o of open) {
    // re-read: cancelling a parent settles its subtree (children change state/version)
    const t = (
      await adminQuery<{ id: string; version: number; state: string }>(
        env.api.db,
        'SELECT id, version, state FROM jinxed.tasks WHERE id = $1',
        [o.id],
      )
    )[0]!;
    if (['COMPLETED', 'CANCELLED', 'FAILED', 'TIMED_OUT'].includes(t.state)) continue;
    const r = await env.api
      .as(as)
      .post(`/api/v1/projects/${projectId}/tasks/${t.id}/cancel`, undefined, {
        'if-match': `"${t.version}"`,
      });
    expect(r.statusCode, r.body).toBe(200);
  }
}

export const SETTLED_STATES = ['COMPLETED', 'CANCELLED', 'FAILED', 'TIMED_OUT', 'BLOCKED'] as const;

/**
 * WP-08: the independent reviewers a subject needs (spec §9). A blind reviewer (zone B) can never also hold the
 * adversarial / arbiter work (zones C/D) of the same subject, and no worker that executed anything of the subject's
 * tree can hold any of them — so a project needs at least two reviewer workers besides its executors, plus (review
 * round 1, migration 0023) one operator-granted Co-Orchestrator worker: plan reviews and zone-D arbitration are leased
 * to it only. `families` sets the reviewers' model-family grants (fake profiles); `coFamily` the Co worker's; `co:
 * false` starts no Co worker (a suite that starts its own).
 */
export async function startReviewers(
  env: WorkerTestEnv,
  projectId: string,
  opts: {
    as?: 'alice' | 'bob';
    families?: string[];
    count?: number;
    co?: boolean;
    coFamily?: string;
  } = {},
): Promise<TestWorker[]> {
  const n = opts.count ?? opts.families?.length ?? 2;
  const out: TestWorker[] = [];
  for (let i = 0; i < n; i++) {
    const token = await issueToken(
      env,
      projectId,
      'container',
      opts.as ?? 'alice',
      undefined,
      opts.families?.[i],
    );
    out.push(await startWorker(env, token, { name: `reviewer-${i}` }));
  }
  if (opts.co !== false) out.push(await startCoWorker(env, projectId, opts));
  return out;
}

/** WP-08 review round 1: a worker enrolled with the operator's Co-Orchestrator role grant. */
export async function startCoWorker(
  env: WorkerTestEnv,
  projectId: string,
  opts: { as?: 'alice' | 'bob'; coFamily?: string } = {},
): Promise<TestWorker> {
  const token = await issueToken(
    env,
    projectId,
    'container',
    opts.as ?? 'alice',
    undefined,
    opts.coFamily,
    'co_orchestrator',
  );
  return startWorker(env, token, { name: 'co-orchestrator' });
}

/**
 * Drives the real verification path for `subjectId` (scheduler + verification ticks, every given worker leasing in
 * turn) until the subject leaves VERIFYING for a settled state or `until` holds. Returns the final subject row.
 */
export async function settleVerification(
  env: WorkerTestEnv,
  subjectId: string,
  workers: TestWorker[],
  opts: { until?: (state: string) => boolean; maxSteps?: number } = {},
) {
  const done = opts.until ?? ((s: string) => (SETTLED_STATES as readonly string[]).includes(s));
  for (let step = 0; step < (opts.maxSteps ?? 30); step++) {
    await tick(env);
    const t = await taskRow(env, subjectId);
    if (done(t.state)) return t;
    for (const w of workers) await w.agent.runOnce();
  }
  return taskRow(env, subjectId);
}
