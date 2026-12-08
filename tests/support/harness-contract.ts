import { createHash, randomUUID } from 'node:crypto';
import { existsSync, promises as fs } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { AgentConfig, AgentEvent, AgentMessage, AgentResult } from '@jinxed/contracts';
import {
  capabilityEntry,
  HarnessError,
  LocalProcessTransport,
  SessionHomes,
  assertLaunchArgs,
  assertNoBypassFlags,
  createNativeAdapter,
  gateForKind,
  type NativeAdapterOptions,
  type NativeHarnessAdapter,
  type RealAdapterId,
} from '@jinxed/harness-adapters';
import { FakeSecretBroker, type SecretBroker, type SecretHandle } from '@jinxed/secret-broker';

/**
 * Per-adapter CONTRACT SUITE (WP-06, spec §6.1 / §18). One definition, two transports:
 *
 * - `mock`: the REAL adapter + REAL LocalProcessTransport drive a deterministic MOCK protocol simulator
 *   (tests/support/harness-sims/*.mjs — labelled `jinxed-mock-harness-simulator`, no provider, no network). Protocol
 *   fault cases (`faults: true`) run only here.
 * - `live`: the same adapter against a real CLI with an operator-provided credential (tests/live, explicit opt-in).
 *
 * Passing the mock suite proves the adapter's handling of the documented wire format — it is NOT evidence that the
 * real CLI behaves that way. Capabilities stay `unverified` until the live run passes (G06).
 */
export type ContractMode = 'mock' | 'live';

export interface ContractTarget {
  id: RealAdapterId;
  mode: ContractMode;
  executable: { command: string; prefixArgs?: readonly string[] };
  /** Broker + one registered ref per project the suite uses (refs bound to purpose harness.provider.<id>). */
  broker: SecretBroker;
  refFor(projectId: string): string;
  /** Model for live runs (null: provider default). */
  model?: string | null;
  /** Protocol fault scenarios (simulator only). */
  faults: boolean;
  /** Live runs are slow: per-case timeout and run deadline. */
  timeoutMs: number;
  /** Variable the provider key is delivered in (adapter allowlist; e.g. Pi on the OpenAI path). */
  credentialEnv?: string;
}

export const SIM_DIR = fileURLToPath(new URL('./harness-sims/', import.meta.url));
export const SIM_SCRIPT: Record<RealAdapterId, string> = {
  pi: join(SIM_DIR, 'pi-rpc.mjs'),
  codex: join(SIM_DIR, 'codex-exec.mjs'),
  'claude-code': join(SIM_DIR, 'claude-stream.mjs'),
  antigravity: join(SIM_DIR, 'antigravity-headless.mjs'),
  'gemini-cli': join(SIM_DIR, 'gemini-stream.mjs'),
  opencode: join(SIM_DIR, 'opencode-json.mjs'),
};
export const PURPOSE = (id: string) => `harness.provider.${id}`;

/** Wraps a broker and records revocations (short-lived handle assertions). */
export class RecordingBroker implements SecretBroker {
  readonly kind;
  readonly resolved: string[] = [];
  readonly revoked: string[] = [];
  constructor(readonly inner: SecretBroker) {
    this.kind = inner.kind;
  }
  async resolve(
    ref: string,
    purpose: string,
    scope: Parameters<SecretBroker['resolve']>[2],
  ): Promise<SecretHandle> {
    const h = await this.inner.resolve(ref, purpose, scope);
    this.resolved.push(h.handleId);
    return h;
  }
  async revoke(handleId: string): Promise<void> {
    this.revoked.push(handleId);
    return this.inner.revoke(handleId);
  }
  rotate(ref: string) {
    return this.inner.rotate(ref);
  }
}

export const ORG = randomUUID();
export const PROJECT_A = randomUUID();
export const PROJECT_B = randomUUID();

/** Mock target: a FakeSecretBroker with refs for projects A and B (credential canaries minted at runtime). */
export function mockTarget(id: RealAdapterId): ContractTarget & { fake: FakeSecretBroker } {
  const fake = new FakeSecretBroker();
  for (const p of [PROJECT_A, PROJECT_B]) {
    fake.register(`fake://wp06/${id}/${p}`, {
      organizationId: ORG,
      projectId: p,
      purposes: [PURPOSE(id)],
    });
  }
  return {
    id,
    mode: 'mock',
    executable: { command: process.execPath, prefixArgs: [SIM_SCRIPT[id]] },
    broker: fake,
    fake,
    refFor: (p) => `fake://wp06/${id}/${p}`,
    model: null,
    faults: true,
    timeoutMs: 20_000,
  };
}

export interface Harnessed {
  adapter: NativeHarnessAdapter;
  broker: RecordingBroker;
  homes: SessionHomes;
  root: string;
  /** new session in its own workspace; returns config + workspace dir + abort controller */
  newSession(o?: {
    project?: string;
    role?: string;
    deadlineMs?: number;
    credentialRefs?: string[];
    files?: Record<string, string>;
    /** the handle's workspace path is a SYMLINK to the real directory (unsafe parent) */
    workspaceIsSymlink?: boolean;
  }): Promise<{ config: AgentConfig; workspace: string; abort: AbortController }>;
}

export async function harness(
  t: ContractTarget,
  extra: Partial<NativeAdapterOptions> = {},
): Promise<Harnessed> {
  const root = await fs.mkdtemp(join(tmpdir(), `jx-wp06-${t.id}-`));
  const homes = new SessionHomes(join(root, 'sessions'));
  const handles = new Map<string, { workspace: { dir: string }; signal: AbortSignal }>();
  const broker = new RecordingBroker(t.broker);
  const adapter = createNativeAdapter(t.id, {
    transport: new LocalProcessTransport(),
    executable: t.executable,
    handles: {
      resolve(id) {
        const h = handles.get(id);
        if (!h) throw new Error('unknown sandbox handle');
        return h;
      },
    },
    homes,
    secrets: broker,
    limits: { graceMs: 1000 },
    ...(t.credentialEnv ? { credentialEnv: t.credentialEnv } : {}),
    ...extra,
  });
  return {
    adapter,
    broker,
    homes,
    root,
    async newSession(o = {}) {
      const project = o.project ?? PROJECT_A;
      const workspace = await fs.mkdtemp(join(root, 'ws-'));
      for (const [k, v] of Object.entries(o.files ?? {})) await fs.writeFile(join(workspace, k), v);
      const abort = new AbortController();
      const sandboxHandle = `sbx_${randomUUID()}`;
      let dir = workspace;
      if (o.workspaceIsSymlink) {
        dir = `${workspace}-link`;
        await fs.symlink(workspace, dir);
      }
      handles.set(sandboxHandle, { workspace: { dir }, signal: abort.signal });
      const config: AgentConfig = {
        organizationId: ORG,
        projectId: project,
        taskId: randomUUID(),
        attemptId: randomUUID(),
        sessionId: randomUUID(),
        role: o.role ?? 'executor',
        sandboxHandle,
        allowedModels: t.model ? [t.model] : [],
        allowedTools: [],
        inputArtifactRefs: [],
        budget: { maxTokens: null, maxCostMicros: null },
        deadline: new Date(Date.now() + (o.deadlineMs ?? t.timeoutMs)).toISOString(),
        credentialRefs: o.credentialRefs ?? [t.refFor(project)],
      };
      return { config, workspace, abort };
    },
  };
}

export function taskMessage(
  c: AgentConfig,
  goal: string,
  criteria = ['the file out/result.json exists'],
): AgentMessage {
  return {
    schemaVersion: 1,
    messageId: randomUUID(),
    organizationId: c.organizationId,
    projectId: c.projectId,
    taskId: c.taskId,
    attemptId: c.attemptId,
    senderId: 'jinxed-worker',
    recipientId: 'agent',
    senderSessionId: randomUUID(),
    recipientSessionId: c.sessionId,
    type: 'task',
    correlationId: randomUUID(),
    idempotencyKey: `task-${c.attemptId}`,
    createdAt: new Date().toISOString(),
    classification: 'internal',
    payload: { goal, details: null, acceptanceCriteria: criteria, role: c.role, answers: [] },
    artifactRefs: [],
  };
}

const TERMINAL = new Set(['completed', 'failed', 'cancelled', 'timed_out']);
export async function waitTerminal(
  a: NativeHarnessAdapter,
  sessionId: string,
  ms: number,
): Promise<AgentResult> {
  const until = Date.now() + ms;
  for (;;) {
    const st = await a.getStatus(sessionId);
    if (TERMINAL.has(st.state)) return a.getResult(sessionId);
    if (Date.now() > until) throw new Error(`session did not end (state ${st.state})`);
    await new Promise((r) => setTimeout(r, 25));
  }
}

export async function launchRecord(home: string): Promise<{
  label: string;
  argv: string[];
  envNames: string[];
  cwd: string;
  home: string;
  credentialSha256: string | null;
  pid: number;
}> {
  const f = join(home, '.sim-launch.json');
  // the simulator writes its record right after it starts: wait for it (bounded)
  await eventually(async () => {
    try {
      JSON.parse(await fs.readFile(f, 'utf8'));
      return true;
    } catch {
      return false;
    }
  });
  return JSON.parse(await fs.readFile(f, 'utf8'));
}

export const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

export async function eventually(fn: () => boolean | Promise<boolean>, ms = 5000): Promise<void> {
  const until = Date.now() + ms;
  while (!(await fn())) {
    if (Date.now() > until) throw new Error('condition not reached');
    await new Promise((r) => setTimeout(r, 25));
  }
}

const codeOf = (e: unknown) => (e instanceof HarnessError ? `${e.code}:${e.reason}` : String(e));
export async function harnessErr(p: Promise<unknown> | (() => Promise<unknown>)): Promise<string> {
  try {
    await (typeof p === 'function' ? p() : p);
  } catch (e) {
    return codeOf(e);
  }
  return 'NO_ERROR';
}

async function drain(it: AsyncIterable<AgentEvent>): Promise<AgentEvent[]> {
  const out: AgentEvent[] = [];
  for await (const e of it) out.push(e);
  return out;
}

const WRONG_SESSION_SCENARIO: Record<RealAdapterId, string> = {
  pi: 'unknown-response',
  codex: 'wrong-session',
  'claude-code': 'wrong-session',
  antigravity: 'wrong-session',
  'gemini-cli': 'wrong-session',
  opencode: 'wrong-session',
};
const CREDENTIAL_ENV: Record<RealAdapterId, string> = {
  pi: 'ANTHROPIC_API_KEY',
  codex: 'CODEX_API_KEY',
  'claude-code': 'ANTHROPIC_API_KEY',
  antigravity: 'GEMINI_API_KEY',
  'gemini-cli': 'GEMINI_API_KEY',
  opencode: 'OPENAI_API_KEY',
};
const CONFIG_ENV: Record<RealAdapterId, string[]> = {
  pi: ['PI_CODING_AGENT_DIR', 'PI_CODING_AGENT_SESSION_DIR'],
  codex: ['CODEX_HOME'],
  'claude-code': ['CLAUDE_CONFIG_DIR'],
  antigravity: ['ANTIGRAVITY_HOME', 'XDG_CONFIG_HOME', 'XDG_STATE_HOME'],
  'gemini-cli': ['GEMINI_CLI_HOME', 'XDG_CONFIG_HOME', 'XDG_STATE_HOME'],
  opencode: ['XDG_CONFIG_HOME', 'XDG_DATA_HOME', 'XDG_CACHE_HOME'],
};
const LIVE_LONG_GOAL =
  'Write the numbers 1 to 300 to out/count.txt, one Write/Edit call per number, then write out/result.json ' +
  'containing {"summary":"ok","criteria":[true]}. Do not run commands.';
const LIVE_GOAL =
  'Create the file out/result.json containing {"summary":"ok","criteria":[true]} and nothing else. Do not run commands.';

/**
 * Registers the contract suite for one target. Contract ops covered: describe, healthCheck, start, send, getStatus,
 * getResult, interrupt, terminate, stream, resume; plus the WP-06 negative obligations.
 */
export function defineHarnessContract(t: ContractTarget): void {
  const goal = (scenario: string) =>
    t.mode === 'mock'
      ? `sim-scenario:${scenario} ${LIVE_GOAL}`
      : scenario === 'interruptible' || scenario === 'hang'
        ? LIVE_LONG_GOAL
        : LIVE_GOAL;
  const T = t.timeoutMs;
  let h: Harnessed;
  // a sentinel in the TEST process env: a child that inherited the parent env would see it
  const SENTINEL = `JINXED_WP06_SENTINEL_${t.id.replace('-', '_').toUpperCase()}`;

  beforeAll(async () => {
    process.env[SENTINEL] = 'parent-only';
    h = await harness(t);
  });
  afterAll(async () => {
    delete process.env[SENTINEL];
    await fs.rm(h.root, { recursive: true, force: true });
  });

  async function run(scenario: string, o: Parameters<Harnessed['newSession']>[0] = {}) {
    const { config, workspace, abort } = await h.newSession(o);
    await h.adapter.start(config);
    const dirs = h.adapter.sessionDirs(config.sessionId)!;
    await h.adapter.send(config.sessionId, taskMessage(config, goal(scenario)));
    return { config, workspace, abort, dirs };
  }

  describe(`[${t.mode}] ${t.id}: descriptor and health`, () => {
    it('describe() returns the matrix capabilities; validation is unverified, never validated, not fake', async () => {
      const caps = await h.adapter.describe();
      expect(caps).toEqual(capabilityEntry(t.id).capabilities);
      const rep = h.adapter.capabilityReport();
      expect(rep.validation).toBe('unverified');
      expect(caps.mediatedTools).toBe(false);
      expect(caps.isolationMode).toBe('unverified');
      expect(caps.nativeSubagents).toBe(false);
    });
    it('healthCheck: healthy with the executable, unavailable without it (health is not capability evidence)', async () => {
      const ok = await h.adapter.healthCheck();
      expect(ok.status).toBe('healthy');
      expect(ok.detail).toMatch(/unverified/);
      const missing = await harness({
        ...t,
        executable: { command: '/nonexistent/jinxed-harness-bin' },
      });
      expect((await missing.adapter.healthCheck()).status).toBe('unavailable');
      await fs.rm(missing.root, { recursive: true, force: true });
    });
  });

  describe(`[${t.mode}] ${t.id}: lifecycle start/send/status/result/stream/terminate`, () => {
    it(
      'runs one task to a terminal result with estimated usage and non-fake provenance; terminate cleans up',
      async () => {
        const { config, workspace, dirs } = await run('success');
        const st = await h.adapter.getStatus(config.sessionId);
        expect(['running', 'completed']).toContain(st.state);
        expect(await harnessErr(h.adapter.getResult(randomUUID()))).toBe(
          'UNKNOWN_SESSION:UNKNOWN_SESSION',
        );
        const r = await waitTerminal(h.adapter, config.sessionId, T);
        expect(r.status).toBe('succeeded');
        expect(r.attemptId).toBe(config.attemptId);
        expect(r.sessionId).toBe(config.sessionId);
        expect(r.providerSessionId).toBeTruthy();
        expect(r.provenance.fake).toBe(false);
        expect(r.provenance.harness).toBe(t.id);
        if (r.usage) expect(r.usage.source).toBe('estimated');
        expect(existsSync(join(workspace, 'out', 'result.json'))).toBe(true);
        const evs = await drain(h.adapter.stream!(config.sessionId));
        expect(evs.every((e) => e.sessionId === config.sessionId)).toBe(true);
        expect(evs.some((e) => e.kind === 'checkpoint')).toBe(true);
        expect(evs.at(-1)?.data).toMatchObject({ phase: 'ended', status: 'succeeded' });
        // a second task on the same session is refused (single task per session)
        expect(
          await harnessErr(h.adapter.send(config.sessionId, taskMessage(config, 'again'))),
        ).toMatch(/^SESSION_STATE/);
        await h.adapter.terminate(config.sessionId);
        expect(existsSync(dirs.base)).toBe(false);
        await h.adapter.terminate(config.sessionId); // idempotent
        expect(await harnessErr(h.adapter.getStatus(config.sessionId))).toBe(
          'UNKNOWN_SESSION:UNKNOWN_SESSION',
        );
      },
      T * 2,
    );

    it(
      'interrupt ends a running turn as cancelled',
      async () => {
        const { config } = await run('interruptible');
        await new Promise((r) => setTimeout(r, t.mode === 'mock' ? 300 : 3000));
        await h.adapter.interrupt(config.sessionId);
        const r = await waitTerminal(h.adapter, config.sessionId, T);
        expect(r.status).toBe('cancelled');
        expect(r.errorClass).toBe('cancelled');
        await h.adapter.terminate(config.sessionId);
      },
      T * 2,
    );

    it(
      'resume continues the SAME provider session with an HMAC checkpoint; forged / foreign checkpoints are refused',
      async () => {
        const a = await run('success');
        await waitTerminal(h.adapter, a.config.sessionId, T);
        const ck = h.adapter.eventsOf(a.config.sessionId).find((e) => e.kind === 'checkpoint')!.data
          .checkpoint as string;
        const b = await run('success', { project: PROJECT_B });
        await waitTerminal(h.adapter, b.config.sessionId, T);
        const ckB = h.adapter.eventsOf(b.config.sessionId).find((e) => e.kind === 'checkpoint')!
          .data.checkpoint as string;
        // B's checkpoint (other project) cannot resume A, and a tampered token is refused
        expect(await harnessErr(h.adapter.resume!(a.config.sessionId, ckB))).toBe(
          'INVALID_CHECKPOINT:INVALID_CHECKPOINT',
        );
        const [body] = ck.split('.');
        expect(await harnessErr(h.adapter.resume!(a.config.sessionId, `${body}.AAAA`))).toBe(
          'INVALID_CHECKPOINT:INVALID_CHECKPOINT',
        );
        const before = (await h.adapter.getResult(a.config.sessionId)).providerSessionId;
        const resumed = await h.adapter.resume!(a.config.sessionId, ck);
        expect(resumed.providerSessionId).toBe(before);
        await h.adapter.send(a.config.sessionId, taskMessage(a.config, goal('success')));
        const r = await waitTerminal(h.adapter, a.config.sessionId, T);
        expect(r.status).toBe('succeeded');
        expect(r.providerSessionId).toBe(before);
        await h.adapter.terminate(a.config.sessionId);
        await h.adapter.terminate(b.config.sessionId);
      },
      T * 4,
    );
  });

  describe(`[${t.mode}] ${t.id}: unsupported optional operations fail with UNSUPPORTED (never a silent no-op)`, () => {
    it(
      'stream/resume/interrupt throw UNSUPPORTED when not declared; usage is withheld when not declared',
      async () => {
        const n = await harness(t, { disable: ['streaming', 'resume', 'interrupt', 'usage'] });
        const caps = await n.adapter.describe();
        expect(caps).toMatchObject({
          streaming: false,
          resume: false,
          interrupt: false,
          usage: false,
        });
        const { config } = await n.newSession();
        await n.adapter.start(config);
        await n.adapter.send(config.sessionId, taskMessage(config, goal('success')));
        expect(await harnessErr(() => drain(n.adapter.stream!(config.sessionId)))).toBe(
          'UNSUPPORTED:operation stream',
        );
        expect(await harnessErr(n.adapter.interrupt(config.sessionId))).toBe(
          'UNSUPPORTED:operation interrupt',
        );
        const r = await waitTerminal(n.adapter, config.sessionId, T);
        expect(r.usage).toBeNull();
        expect(await harnessErr(n.adapter.resume!(config.sessionId, 'x.y'))).toBe(
          'UNSUPPORTED:operation resume',
        );
        await n.adapter.terminate(config.sessionId);
        await fs.rm(n.root, { recursive: true, force: true });
      },
      T * 2,
    );
  });

  describe(`[${t.mode}] ${t.id}: deadline / timeout`, () => {
    it(
      'a session that outlives its deadline ends timed_out and its process is killed',
      async () => {
        const { config, dirs } = await run(t.mode === 'mock' ? 'hang' : 'success', {
          deadlineMs: t.mode === 'mock' ? 1500 : 4000,
        });
        const rec = t.mode === 'mock' ? await launchRecord(dirs.home) : null;
        const r = await waitTerminal(h.adapter, config.sessionId, T);
        if (t.mode === 'mock') {
          expect(r.status).toBe('timed_out');
          expect(r.errorClass).toBe('timeout');
          await eventually(() => !alive(rec!.pid));
        } else {
          expect(['timed_out', 'succeeded']).toContain(r.status);
        }
        await h.adapter.terminate(config.sessionId);
      },
      T * 2,
    );
    it('a deadline in the past is refused at start', async () => {
      const { config } = await h.newSession();
      expect(
        await harnessErr(
          h.adapter.start({ ...config, deadline: new Date(Date.now() - 1000).toISOString() }),
        ),
      ).toBe('INVALID_CONFIG:DEADLINE');
    });
  });

  describe(`[${t.mode}] ${t.id}: no wrong-session routing`, () => {
    it(
      'two concurrent sessions stay separate: events, results, workspaces and provider ids never cross',
      async () => {
        const a = await run('slow');
        const b = await run('slow', { project: PROJECT_B });
        const [ra, rb] = await Promise.all([
          waitTerminal(h.adapter, a.config.sessionId, T),
          waitTerminal(h.adapter, b.config.sessionId, T),
        ]);
        expect(ra.sessionId).toBe(a.config.sessionId);
        expect(rb.sessionId).toBe(b.config.sessionId);
        expect(ra.providerSessionId).not.toBe(rb.providerSessionId);
        expect(
          h.adapter.eventsOf(a.config.sessionId).every((e) => e.sessionId === a.config.sessionId),
        ).toBe(true);
        expect(
          h.adapter.eventsOf(b.config.sessionId).every((e) => e.sessionId === b.config.sessionId),
        ).toBe(true);
        expect(existsSync(join(a.workspace, 'out', 'result.json'))).toBe(true);
        expect(existsSync(join(b.workspace, 'out', 'result.json'))).toBe(true);
        await h.adapter.terminate(a.config.sessionId);
        await h.adapter.terminate(b.config.sessionId);
      },
      T * 2,
    );
    it('a task message addressed to another session/attempt/project is refused', async () => {
      const { config } = await h.newSession();
      await h.adapter.start(config);
      const m = taskMessage(config, goal('success'));
      for (const bad of [
        { ...m, recipientSessionId: randomUUID() },
        { ...m, attemptId: randomUUID() },
        { ...m, projectId: PROJECT_B },
      ]) {
        expect(await harnessErr(h.adapter.send(config.sessionId, bad))).toBe(
          'SESSION_STATE:MESSAGE_SCOPE_MISMATCH',
        );
      }
      expect(await harnessErr(h.adapter.send(randomUUID(), m))).toBe(
        'UNKNOWN_SESSION:UNKNOWN_SESSION',
      );
      await h.adapter.terminate(config.sessionId);
    });
    if (t.faults) {
      it(
        'a frame of a foreign provider session / an unsolicited response fails the session (malformed_output)',
        async () => {
          const { config } = await run(WRONG_SESSION_SCENARIO[t.id]);
          const r = await waitTerminal(h.adapter, config.sessionId, T);
          expect(r.status).toBe('failed');
          expect(r.errorClass).toBe('malformed_output');
          const reasons = h.adapter
            .eventsOf(config.sessionId)
            .filter((e) => e.kind === 'error')
            .map((e) => e.data.reason);
          expect(reasons).toContain(t.id === 'pi' ? 'UNKNOWN_RESPONSE' : 'WRONG_SESSION');
          await h.adapter.terminate(config.sessionId);
        },
        T,
      );
    }
  });

  describe(`[${t.mode}] ${t.id}: no cross-project home/state`, () => {
    it(
      'each session gets its own HOME/config/state under <org>/<project>/<session>; nothing inherited from the parent env',
      async () => {
        const a = await run('success');
        const b = await run('success', { project: PROJECT_B });
        await waitTerminal(h.adapter, a.config.sessionId, T);
        await waitTerminal(h.adapter, b.config.sessionId, T);
        expect(a.dirs.base).toBe(join(h.homes.root, ORG, PROJECT_A, a.config.sessionId));
        expect(b.dirs.base).toBe(join(h.homes.root, ORG, PROJECT_B, b.config.sessionId));
        if (t.mode === 'mock') {
          const ra = await launchRecord(a.dirs.home);
          const rb = await launchRecord(b.dirs.home);
          expect(ra.home).toBe(a.dirs.home);
          expect(rb.home).toBe(b.dirs.home);
          expect(ra.cwd).toBe(a.workspace);
          // the state A wrote into its home is not visible from B's tree
          expect(existsSync(join(b.dirs.home, 'sim-state.txt'))).toBe(true);
          expect(await fs.readFile(join(b.dirs.home, 'sim-state.txt'), 'utf8')).not.toContain(
            a.workspace,
          );
          expect(ra.envNames).not.toContain(SENTINEL);
          for (const n of CONFIG_ENV[t.id]) expect(ra.envNames).toContain(n);
          // only an explicit allowlist reaches the child
          const allowed = new Set([
            'PATH',
            'HOME',
            'TMPDIR',
            'LANG',
            'NO_COLOR',
            t.credentialEnv ?? CREDENTIAL_ENV[t.id],
            ...CONFIG_ENV[t.id],
            'PI_OFFLINE',
            'PI_SKIP_VERSION_CHECK',
            'PI_TELEMETRY',
            'CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC',
            'DISABLE_AUTOUPDATER',
            'PWD',
          ]);
          expect(ra.envNames.filter((n) => !allowed.has(n))).toEqual([]);
        }
        // a second start with the same session id (state reuse) is refused
        expect(await harnessErr(h.adapter.start(a.config))).toBe('SESSION_STATE:DUPLICATE');
        await h.adapter.terminate(a.config.sessionId);
        await h.adapter.terminate(b.config.sessionId);
        expect(existsSync(a.dirs.base)).toBe(false);
      },
      T * 2,
    );
  });

  describe(`[${t.mode}] ${t.id}: no direct external write outside the Action Broker`, () => {
    it('the launch uses native restrictions only (no bypass flags, no shell/web/subagent tools)', async () => {
      const { config } = await h.newSession();
      await h.adapter.start(config);
      const dirs = h.adapter.sessionDirs(config.sessionId)!;
      await h.adapter.send(config.sessionId, taskMessage(config, goal('hang')));
      if (t.mode === 'mock') {
        const rec = await launchRecord(dirs.home);
        expect(() => assertNoBypassFlags(rec.argv)).not.toThrow();
        const argv = rec.argv.join(' ');
        if (t.id === 'pi') {
          expect(argv).toContain('--tools read,grep,find,ls,edit,write');
          expect(argv).not.toMatch(/\bbash\b/);
          expect(argv).toContain('--no-extensions');
        } else if (t.id === 'codex') {
          expect(argv).toContain('--sandbox workspace-write');
          expect(argv).toContain('approval_policy="never"');
          expect(argv).toContain('sandbox_workspace_write.network_access=false');
          expect(argv).toContain('web_search="disabled"');
        } else if (t.id === 'claude-code') {
          expect(argv).toContain('--permission-mode dontAsk');
          expect(argv).toMatch(/--disallowedTools \S*Bash\S*WebFetch\S*WebSearch\S*Task/);
        } else if (t.id === 'antigravity') {
          expect(argv).toContain('--sandbox workspace-write');
          expect(argv).toContain('--output-format stream-json');
        } else if (t.id === 'gemini-cli') {
          expect(argv).toContain('-p --output-format stream-json');
        } else if (t.id === 'opencode') {
          expect(argv).toContain('run --format json');
        }
      }
      await h.adapter.terminate(config.sessionId);
    });
    it('bypass flags are refused before any process exists', () => {
      for (const f of [
        ['--dangerously-bypass-approvals-and-sandbox'],
        ['--sandbox', 'danger-full-access'],
        ['--permission-mode', 'bypassPermissions'],
        ['--dangerously-skip-permissions'],
        ['--config', 'sandbox_workspace_write.network_access=true'],
        ['--yolo'],
      ]) {
        expect(() => assertNoBypassFlags(f)).toThrow(/FORBIDDEN_LAUNCH/);
      }
    });
    if (t.faults) {
      const policyCases: Record<RealAdapterId, string[]> = {
        pi: [],
        codex: ['web-search'],
        'claude-code': ['permission-mismatch', 'forbidden-tool', 'subagent'],
        antigravity: ['forbidden-tool', 'subagent'],
        'gemini-cli': ['forbidden-tool', 'subagent'],
        opencode: ['forbidden-tool', 'subagent'],
      };
      for (const sc of policyCases[t.id]) {
        it(`native restriction not holding (${sc}) fails the session as policy_denied`, async () => {
          const { config } = await run(sc);
          const r = await waitTerminal(h.adapter, config.sessionId, T);
          expect(r.status).toBe('failed');
          expect(r.errorClass).toBe('policy_denied');
          await h.adapter.terminate(config.sessionId);
        });
      }
    }
  });

  describe(`[${t.mode}] ${t.id}: locked for sensitive tasks without secure tool mediation`, () => {
    it('sensitive roles are refused at start (no process, no credential resolved)', async () => {
      for (const role of [
        'primary_orchestrator',
        'co_orchestrator',
        'blind_reviewer',
        'verifier',
      ]) {
        const resolvedBefore = h.broker.resolved.length;
        const { config } = await h.newSession({ role });
        expect(await harnessErr(h.adapter.start(config))).toBe(
          'LOCKED_SENSITIVE:CAPABILITY_UNVERIFIED',
        );
        expect(h.broker.resolved.length).toBe(resolvedBefore);
        expect(h.adapter.sessionDirs(config.sessionId)).toBeNull();
      }
    });
    it('the per-task gate admits only non-sensitive work for an unverified adapter', () => {
      const ok = {
        classification: 'internal',
        riskClass: 'low',
        requestedCapabilities: [],
        zone: 'A_EXECUTION',
        role: 'executor',
      };
      expect(gateForKind(t.id, ok)).toEqual({ allowed: true });
      for (const bad of [
        { ...ok, classification: 'confidential' },
        { ...ok, riskClass: 'medium' },
        { ...ok, requestedCapabilities: ['external_write'] },
        { ...ok, zone: 'B_VERIFICATION' },
        { ...ok, role: 'primary_orchestrator' },
        {},
      ]) {
        expect(gateForKind(t.id, bad)).toEqual({ allowed: false, reason: 'CAPABILITY_UNVERIFIED' });
      }
    });
  });

  describe(`[${t.mode}] ${t.id}: credentials via short-lived Secret Broker handles`, () => {
    it(
      'the credential reaches only the child env, the handle is revoked right after spawn, nothing leaks',
      async () => {
        const revokedBefore = h.broker.revoked.length;
        const { config, workspace, dirs } = await run(
          t.mode === 'mock' ? 'echo-secret' : 'success',
        );
        expect(h.broker.revoked.length).toBeGreaterThan(revokedBefore);
        const r = await waitTerminal(h.adapter, config.sessionId, T);
        const material = await (
          await h.broker.inner.resolve(config.credentialRefs[0]!, PURPOSE(t.id), {
            organizationId: config.organizationId,
            projectId: config.projectId,
            principalId: config.sessionId,
          })
        ).use(PURPOSE(t.id), (m) => m);
        if (t.mode === 'mock') {
          const rec = await launchRecord(dirs.home);
          expect(rec.credentialSha256).toBe(createHash('sha256').update(material).digest('hex'));
          expect(rec.argv.join(' ')).not.toContain(material);
        }
        const sinks = [
          JSON.stringify(r),
          JSON.stringify(h.adapter.eventsOf(config.sessionId)),
          JSON.stringify(await h.adapter.describe()),
          JSON.stringify(h.adapter.capabilityReport()),
        ];
        await eventually(
          () => existsSync(join(workspace, 'out', 'harness-final-message.txt')),
          3000,
        ).catch(() => undefined);
        if (existsSync(join(workspace, 'out', 'harness-final-message.txt'))) {
          sinks.push(
            await fs.readFile(join(workspace, 'out', 'harness-final-message.txt'), 'utf8'),
          );
        }
        for (const s of sinks) expect(s).not.toContain(material);
        if (t.mode === 'mock') expect(sinks.join('\n')).toContain('[REDACTED]');
        await h.adapter.terminate(config.sessionId);
      },
      T * 2,
    );
    it('no ref, two refs, or a ref of another project → CREDENTIAL_UNAVAILABLE without a process', async () => {
      for (const refs of [[], [t.refFor(PROJECT_A), t.refFor(PROJECT_B)]]) {
        const { config } = await h.newSession({ credentialRefs: refs });
        expect(await harnessErr(h.adapter.start(config))).toBe(
          'CREDENTIAL_UNAVAILABLE:EXACTLY_ONE_CREDENTIAL_REF',
        );
      }
      const { config } = await h.newSession({ credentialRefs: [t.refFor(PROJECT_B)] });
      const err = await harnessErr(async () => {
        await h.adapter.start(config);
        await h.adapter.send(config.sessionId, taskMessage(config, goal('success')));
      });
      expect(err).toBe('CREDENTIAL_UNAVAILABLE:SECRET_BROKER_DENIED');
      // persistent protocols: the session is gone; exec protocols (spawn per turn): the session is failed
      if (h.adapter.sessionDirs(config.sessionId) !== null) {
        const r = await h.adapter.getResult(config.sessionId);
        expect([r.status, r.errorClass]).toEqual(['failed', 'policy_denied']);
        expect(
          existsSync(join(h.adapter.sessionDirs(config.sessionId)!.home, '.sim-launch.json')),
        ).toBe(false);
        await h.adapter.terminate(config.sessionId);
      }
    });
  });

  if (t.faults) defineRound1Cases(t, () => h, run, goal);

  if (t.faults) {
    describe(`[${t.mode}] ${t.id}: malformed output and process faults (simulator only)`, () => {
      const cases: [string, string, string | null][] = [
        ['malformed', 'malformed_output', 'INVALID_JSON'],
        ['not-object', 'malformed_output', 'NOT_OBJECT'],
        ['oversize', 'malformed_output', 'LINE_TOO_LONG'],
        ['truncated', 'malformed_output', 'TRUNCATED_RECORD'],
        ['exit0', 'malformed_output', 'NO_RESULT'],
        ['crash', 'crashed', 'EXIT_3'],
        [
          'provider-error',
          t.id === 'codex' ? 'functional' : t.id === 'claude-code' ? 'crashed' : 'transient',
          null,
        ],
      ];
      for (const [sc, cls, reason] of cases) {
        it(`${sc} → failed/${cls}${reason ? ` (${reason})` : ''}; the process is gone`, async () => {
          const { config, dirs } = await run(sc);
          const rec = await launchRecord(dirs.home);
          const r = await waitTerminal(h.adapter, config.sessionId, T);
          expect(r.status).toBe('failed');
          expect(r.errorClass).toBe(cls);
          if (reason) {
            const reasons = h.adapter
              .eventsOf(config.sessionId)
              .filter((e) => e.kind === 'error')
              .map((e) => e.data.reason);
            expect(reasons).toContain(reason);
          }
          await h.adapter.terminate(config.sessionId);
          await eventually(() => !alive(rec.pid));
        });
      }
      it('terminate kills the whole process group (a grandchild does not survive)', async () => {
        const { config, workspace } = await run('grandchild');
        await eventually(() => existsSync(join(workspace, 'grandchild.pid')));
        const pid = Number(await fs.readFile(join(workspace, 'grandchild.pid'), 'utf8'));
        expect(alive(pid)).toBe(true);
        await h.adapter.terminate(config.sessionId);
        await eventually(() => !alive(pid));
      });
      it('the worker attempt abort signal terminates the session', async () => {
        const { config, abort, dirs } = await run('hang');
        const rec = await launchRecord(dirs.home);
        abort.abort();
        await eventually(() => h.adapter.sessionDirs(config.sessionId) === null);
        await eventually(() => !alive(rec.pid));
      });
      it('a missing executable fails start with SPAWN_FAILED semantics, not a hang', async () => {
        const n = await harness({
          ...t,
          executable: { command: '/nonexistent/jinxed-harness-bin' },
        });
        const { config } = await n.newSession();
        const err = await harnessErr(async () => {
          await n.adapter.start(config);
          await n.adapter.send(config.sessionId, taskMessage(config, goal('success')));
          const r = await waitTerminal(n.adapter, config.sessionId, T);
          throw new Error(`${r.status}/${r.errorClass}`);
        });
        expect(err).toMatch(/failed\/unsupported|TRANSPORT_FAILED|crashed/);
        await n.adapter.terminate(config.sessionId).catch(() => undefined);
        await fs.rm(n.root, { recursive: true, force: true });
      });
    });
  }
}

// -------------------------------------------------------------------------------------------------------------------
// WP-06 review round 1 regressions (simulator only): MAJOR 1 (key unscrubbed after a non-zero exit), MAJOR 2 (writes
// through agent-planted symlinks), MINOR 4 (Claude init gating), MINOR 5 (provider session id in argv), MINOR 6
// (launch allowlist / denylist), MINOR 7 (encoded and chunk-split secrets).

const FINAL = join('out', 'harness-final-message.txt');

function encodings(key: string): string[] {
  const b = Buffer.from(key, 'utf8');
  return [
    Buffer.concat([Buffer.from('x'), b]).toString('base64'),
    b.toString('base64url'),
    b.toString('hex'),
    encodeURIComponent(key),
  ];
}

function defineRound1Cases(
  t: ContractTarget,
  hh: () => Harnessed,
  run: (
    scenario: string,
    o?: Parameters<Harnessed['newSession']>[0],
  ) => Promise<{ config: AgentConfig; workspace: string; dirs: { home: string } }>,
  goal: (scenario: string) => string,
): void {
  const T = t.timeoutMs;
  async function materialOf(c: AgentConfig): Promise<string> {
    const h = hh();
    return (
      await h.broker.inner.resolve(c.credentialRefs[0]!, PURPOSE(t.id), {
        organizationId: c.organizationId,
        projectId: c.projectId,
        principalId: c.sessionId,
      })
    ).use(PURPOSE(t.id), (m) => m);
  }
  async function sinksOf(c: AgentConfig, workspace: string, r: AgentResult): Promise<string[]> {
    const h = hh();
    const out = [JSON.stringify(r), JSON.stringify(h.adapter.eventsOf(c.sessionId))];
    // getResult settles the adapter's own write: the file exists now when the adapter wrote one
    if (existsSync(join(workspace, FINAL)))
      out.push(await fs.readFile(join(workspace, FINAL), 'utf8'));
    return out;
  }
  const noSecret = (sinks: string[], key: string) => {
    for (const s of sinks) {
      expect(s).not.toContain(key);
      // not even the alignment-independent middle of an encoding survives
      for (const e of encodings(key)) expect(s).not.toContain(e.slice(4, -4));
    }
  };

  describe(`[${t.mode}] ${t.id}: round 1 MAJOR 1 — no output path is finalised unscrubbed`, () => {
    it('exact repro: the key is printed, then the process exits non-zero → the final-message file is scrubbed', async () => {
      const h = hh();
      const { config, workspace } = await run('leak-crash');
      const r = await waitTerminal(h.adapter, config.sessionId, T);
      expect([r.status, r.errorClass]).toEqual(['failed', 'crashed']);
      const key = await materialOf(config);
      expect(existsSync(join(workspace, FINAL))).toBe(true);
      const file = await fs.readFile(join(workspace, FINAL), 'utf8');
      expect(file).toContain('[REDACTED]');
      noSecret(await sinksOf(config, workspace, r), key);
      await h.adapter.terminate(config.sessionId);
    });
    it('timeout path: the key is printed, the process hangs past its deadline → timed_out, scrubbed', async () => {
      const h = hh();
      const { config, workspace } = await run('leak-hang', { deadlineMs: 1500 });
      const r = await waitTerminal(h.adapter, config.sessionId, T);
      expect(r.status).toBe('timed_out');
      noSecret(await sinksOf(config, workspace, r), await materialOf(config));
      await h.adapter.terminate(config.sessionId);
    });
    it('terminate path: the key is printed, the session is terminated mid-run → nothing unscrubbed', async () => {
      const h = hh();
      const { config, workspace } = await run('leak-hang');
      const key = await materialOf(config);
      await eventually(() =>
        h.adapter.eventsOf(config.sessionId).some((e) => e.kind === 'output'),
      ).catch(() => undefined);
      const events = () => JSON.stringify(h.adapter.eventsOf(config.sessionId));
      await h.adapter.terminate(config.sessionId);
      expect(events()).not.toContain(key);
      if (existsSync(join(workspace, FINAL)))
        expect(await fs.readFile(join(workspace, FINAL), 'utf8')).not.toContain(key);
    });
    it('MINOR 7: base64 / base64url / hex / URL-encoded forms of the key are redacted', async () => {
      const h = hh();
      const { config, workspace } = await run('leak-encoded');
      const r = await waitTerminal(h.adapter, config.sessionId, T);
      const sinks = await sinksOf(config, workspace, r);
      noSecret(sinks, await materialOf(config));
      expect(sinks.join('\n')).toContain('[REDACTED]');
      await h.adapter.terminate(config.sessionId);
    });
    it('MINOR 7: a key split across two output chunks is redacted (rolling buffer), no half is released', async () => {
      const h = hh();
      const { config, workspace } = await run('leak-split');
      const r = await waitTerminal(h.adapter, config.sessionId, T);
      const key = await materialOf(config);
      const half = Math.floor(key.length / 2);
      const streamed = h.adapter
        .eventsOf(config.sessionId)
        .filter((e) => e.kind === 'output')
        .map((e) => String(e.data.text))
        .join('');
      expect(streamed).not.toContain(key);
      expect(streamed).not.toContain(key.slice(0, half));
      expect(streamed).toContain('[REDACTED]');
      noSecret(await sinksOf(config, workspace, r), key);
      await h.adapter.terminate(config.sessionId);
    });
    it('the worker-side detector flags out/ files carrying the key (raw or encoded) and outlives terminate', async () => {
      const h = hh();
      const { config, workspace } = await run('leak-file');
      await waitTerminal(h.adapter, config.sessionId, T);
      const scan = h.adapter.outputSecretScan(config.sessionId)!;
      await h.adapter.terminate(config.sessionId);
      expect(h.adapter.outputSecretScan(config.sessionId)).toBeNull();
      expect(scan(await fs.readFile(join(workspace, 'out', 'notes.txt')))).toBe(true);
      expect(scan(await fs.readFile(join(workspace, 'out', 'encoded.txt')))).toBe(true);
      expect(scan(await fs.readFile(join(workspace, 'out', 'result.json')))).toBe(false);
      for (const e of encodings(await materialOf(config)))
        expect(scan(Buffer.from(`x ${e} y`))).toBe(true);
    });
  });

  describe(`[${t.mode}] ${t.id}: round 1 MAJOR 2 — adapter writes never follow agent-planted links`, () => {
    it('out/harness-final-message.txt planted as a symlink → refused, the outside file is untouched', async () => {
      const h = hh();
      const outside = join(h.root, `outside-${randomUUID()}.txt`);
      await fs.writeFile(outside, 'ORIGINAL');
      const { config } = await run('symlink-final', {
        files: { 'sim-control.json': JSON.stringify({ outside }) },
      });
      const r = await waitTerminal(h.adapter, config.sessionId, T);
      expect(r.status).toBe('succeeded');
      expect(await fs.readFile(outside, 'utf8')).toBe('ORIGINAL');
      expect(h.adapter.eventsOf(config.sessionId).map((e) => e.data)).toContainEqual({
        finalMessage: 'refused',
        reason: 'SYMLINK_REFUSED',
      });
      await h.adapter.terminate(config.sessionId);
    });
    it('out/ itself planted as a symlink to an outside directory → refused, nothing written there', async () => {
      const h = hh();
      const outside = await fs.mkdtemp(join(h.root, 'outside-dir-'));
      const { config } = await run('symlink-out', {
        files: { 'sim-control.json': JSON.stringify({ outside }) },
      });
      await waitTerminal(h.adapter, config.sessionId, T);
      expect(existsSync(join(outside, 'harness-final-message.txt'))).toBe(false);
      expect(h.adapter.eventsOf(config.sessionId).map((e) => e.data)).toContainEqual({
        finalMessage: 'refused',
        reason: 'SYMLINK_REFUSED',
      });
      await h.adapter.terminate(config.sessionId);
    });
    it('task.json planted as a symlink → send refused (UNSAFE_WORKSPACE), the outside file is untouched', async () => {
      const h = hh();
      const outside = join(h.root, `outside-${randomUUID()}.txt`);
      await fs.writeFile(outside, 'ORIGINAL');
      const { config, workspace } = await h.newSession();
      await fs.symlink(outside, join(workspace, 'task.json'));
      await h.adapter.start(config);
      expect(
        await harnessErr(h.adapter.send(config.sessionId, taskMessage(config, goal('success')))),
      ).toBe('UNSAFE_WORKSPACE:TASK_FILE_SYMLINK_REFUSED');
      expect(await fs.readFile(outside, 'utf8')).toBe('ORIGINAL');
      const r = await h.adapter.getResult(config.sessionId);
      expect([r.status, r.errorClass]).toEqual(['failed', 'policy_denied']);
      await h.adapter.terminate(config.sessionId);
    });
    it('task.json under a symlinked workspace directory (parent) → send refused', async () => {
      const h = hh();
      const { config, workspace } = await h.newSession({ workspaceIsSymlink: true });
      await h.adapter.start(config);
      expect(
        await harnessErr(h.adapter.send(config.sessionId, taskMessage(config, goal('success')))),
      ).toBe('UNSAFE_WORKSPACE:TASK_FILE_SYMLINK_REFUSED');
      expect(existsSync(join(workspace, 'task.json'))).toBe(false);
      await h.adapter.terminate(config.sessionId);
    });
  });

  describe(`[${t.mode}] ${t.id}: round 1 MINOR 5/6 — argv`, () => {
    it('a hostile provider session id (`--add-dir=/`) fails the session and never reaches argv', async () => {
      const h = hh();
      const { config } = await h.newSession({
        files: { 'sim-control.json': JSON.stringify({ scenario: 'hostile-session-id' }) },
      });
      await h.adapter.start(config);
      await h.adapter
        .send(config.sessionId, taskMessage(config, goal('hostile-session-id')))
        .catch(() => undefined);
      const r = await waitTerminal(h.adapter, config.sessionId, T);
      expect([r.status, r.errorClass]).toEqual(['failed', 'malformed_output']);
      expect(
        h.adapter
          .eventsOf(config.sessionId)
          .filter((e) => e.kind === 'error')
          .map((e) => e.data.reason),
      ).toContain('PROVIDER_SESSION_ID_INVALID');
      expect(r.providerSessionId ?? '').not.toContain('--');
      await h.adapter.terminate(config.sessionId);
    });
    it("the launch allowlist admits the adapter's own argv and refuses anything else", async () => {
      const h = hh();
      const { config } = await h.newSession();
      await h.adapter.start(config);
      const dirs = h.adapter.sessionDirs(config.sessionId)!;
      await h.adapter.send(config.sessionId, taskMessage(config, goal('success')));
      const rec = await launchRecord(dirs.home);
      await waitTerminal(h.adapter, config.sessionId, T);
      const psid = (await h.adapter.getResult(config.sessionId)).providerSessionId;
      const ctx = {
        phase: 'start' as const,
        dirs: { ...dirs, base: dirs.home },
        workspaceDir: rec.cwd,
        config,
        model: null,
        providerSessionId: psid,
        authMode: config.authMode ?? 'api_key',
      };
      const spec = h.adapter.launchArgSpec;
      expect(() => assertLaunchArgs(rec.argv, spec, ctx)).not.toThrow();
      const resumeFlag: Record<RealAdapterId, string[]> = {
        pi: ['--session', '--add-dir=/'],
        codex: ['resume', '--', '--add-dir=/'],
        'claude-code': ['--resume', '--add-dir=/'],
        antigravity: ['--resume', '--add-dir=/'],
        'gemini-cli': ['--resume', '--add-dir=/'],
        opencode: ['--session', '--add-dir=/'],
      };
      for (const extra of [
        resumeFlag[t.id],
        ['--add-dir', '/'],
        ['--add-dir=/'],
        ['--model=x'],
        ['--unknown-flag'],
        ['stray-positional'],
        ['--', 'after-dash-dash'],
      ]) {
        expect(() => assertLaunchArgs([...rec.argv, ...extra], spec, ctx)).toThrow(
          /FORBIDDEN_LAUNCH/,
        );
      }
      await h.adapter.terminate(config.sessionId);
    });
    it('the denylist covers every documented bypass/widening flag (also in --flag=value form)', () => {
      for (const f of [
        ['--full-auto'],
        ['--add-dir', '/'],
        ['--add-dir=/'],
        ['--mcp-config', 'x.json'],
        ['--dangerously-skip-permissions'],
        ['--allow-dangerously-skip-permissions'],
        ['--yolo'],
        ['--sandbox', 'danger-full-access'],
        ['--sandbox=danger-full-access'],
        ['--permission-mode', 'bypassPermissions'],
        ['--approval-mode', 'yolo'],
        ['--agents', '{}'],
        ['--settings', 'x.json'],
        ['--continue'],
        ['--api-key', 'k'],
        ['--search'],
      ]) {
        expect(() => assertNoBypassFlags(f)).toThrow(/FORBIDDEN_LAUNCH/);
      }
    });
  });

  if (t.id === 'claude-code') {
    describe(`[${t.mode}] ${t.id}: round 1 MINOR 4 — init gating`, () => {
      it('assistant/result frames before a valid system/init fail the session (PROTOCOL_NO_INIT)', async () => {
        const h = hh();
        const { config } = await run('no-init');
        const r = await waitTerminal(h.adapter, config.sessionId, T);
        expect([r.status, r.errorClass]).toEqual(['failed', 'malformed_output']);
        expect(
          h.adapter
            .eventsOf(config.sessionId)
            .filter((e) => e.kind === 'error')
            .map((e) => e.data.reason),
        ).toContain('PROTOCOL_NO_INIT');
        await h.adapter.terminate(config.sessionId);
      });
    });
  }

  if (t.id === 'pi') {
    describe(`[${t.mode}] ${t.id}: round 1 MINOR 8 — configurable provider key variable`, () => {
      it('credentialEnv OPENAI_API_KEY delivers the key in that variable only', async () => {
        const n = await harness(t, { credentialEnv: 'OPENAI_API_KEY' });
        const { config } = await n.newSession();
        await n.adapter.start(config);
        const dirs = n.adapter.sessionDirs(config.sessionId)!;
        await n.adapter.send(config.sessionId, taskMessage(config, goal('success')));
        const rec = await launchRecord(dirs.home);
        expect(rec.envNames).toContain('OPENAI_API_KEY');
        expect(rec.envNames).not.toContain('ANTHROPIC_API_KEY');
        expect(rec.credentialSha256).toBeTruthy();
        expect((await waitTerminal(n.adapter, config.sessionId, T)).status).toBe('succeeded');
        await n.adapter.terminate(config.sessionId);
        await fs.rm(n.root, { recursive: true, force: true });
        await expect(
          harness(t, { credentialEnv: 'GEMINI_API_KEY' }).then(async (x) => {
            const { config: c } = await x.newSession();
            try {
              await x.adapter.start(c);
              await x.adapter.send(c.sessionId, taskMessage(c, goal('success')));
            } finally {
              await fs.rm(x.root, { recursive: true, force: true });
            }
          }),
        ).rejects.toThrow(/CREDENTIAL_ENV/);
      });
    });
  }
}
