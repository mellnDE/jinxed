import { createHash, randomUUID } from 'node:crypto';
import * as fs from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  capabilityEntry,
  createNativeAdapter,
  FakeHarness,
  LocalProcessTransport,
  REAL_ADAPTER_IDS,
  selectWorkerHarness,
  SessionHomes,
} from '@jinxed/harness-adapters';
import { HandleRegistry, RecordingSandbox } from '@jinxed/worker-runtime';
import {
  defineHarnessContract,
  launchRecord,
  mockTarget,
  taskMessage,
  waitTerminal,
} from '../support/harness-contract';

/**
 * WP-06 per-adapter contract suite against the deterministic MOCK protocol simulators (tests/support/harness-sims).
 * The real adapters and the real local process transport are exercised; the provider is simulated. This is NOT live
 * evidence: every real adapter stays `unverified` (see tests/live/native-harness.live.test.ts for the live G06 run).
 */
for (const id of REAL_ADAPTER_IDS) {
  describe(`native harness contract (MOCK simulator): ${id}`, () => {
    defineHarnessContract(mockTarget(id));
  });
}

describe('FakeHarness stays available and labelled fake', () => {
  it('the matrix labels it fake; real adapters are unverified', async () => {
    expect(capabilityEntry('fake').validation).toBe('fake');
    for (const id of REAL_ADAPTER_IDS) expect(capabilityEntry(id).validation).toBe('unverified');
    const h = new FakeHarness({
      sandbox: new RecordingSandbox(),
      handles: new HandleRegistry(),
      toolsDir: '/x',
    });
    expect((await h.describe()).isolationMode).toBe('external-sandbox');
  });
});

describe('Track M2.5: operator_cli_session and proxyToken modes', () => {
  it('operator_cli_session is refused in production and works in dev/test without a SecretBroker', async () => {
    expect(() =>
      selectWorkerHarness({
        kind: 'claude-code',
        profile: 'production',
        nativeModeAck: 'dedicated-host',
        executable: '/usr/bin/claude',
        authMode: 'operator_cli_session',
        operatorTermsAck: true,
        operatorHomeDir: '/home/operator',
      }),
    ).toThrow(/OPERATOR_SESSION_FORBIDDEN_IN_PRODUCTION/);

    expect(() =>
      selectWorkerHarness({
        kind: 'claude-code',
        profile: 'development',
        nativeModeAck: 'dedicated-host',
        executable: '/usr/bin/claude',
        authMode: 'operator_cli_session',
        operatorTermsAck: true,
        operatorHomeDir: '/home/operator',
      }),
    ).not.toThrow();

    const root = await fs.mkdtemp(join(tmpdir(), 'jinxed-op-sess-'));
    try {
      const workspaceDir = join(root, 'ws');
      const operatorHomeDir = join(root, 'op-home');
      await fs.mkdir(workspaceDir, { recursive: true });
      await fs.mkdir(operatorHomeDir, { recursive: true });
      const handles = new HandleRegistry();
      const abort = new AbortController();
      const sandboxHandle = handles.register({
        workspace: { attemptId: randomUUID(), dir: workspaceDir },
        signal: abort.signal,
        invokeTool: async () => ({ status: 'refused', reasonCodes: ['DISABLED'] }),
      });
      const explodingBroker = {
        kind: 'fake' as const,
        resolve: async () => {
          throw new Error('SECRET_BROKER_MUST_NOT_BE_CALLED');
        },
        rotate: async () => ({ ref: 'vault://unused', version: 1 }),
        revoke: async () => undefined,
      };
      const target = mockTarget('claude-code');
      const prodAdapter = createNativeAdapter('claude-code', {
        executable: target.executable,
        transport: new LocalProcessTransport(),
        handles,
        homes: new SessionHomes(join(root, 'homes-prod')),
        secrets: explodingBroker,
        profile: 'production',
      });
      const baseCfg = {
        organizationId: randomUUID(),
        projectId: randomUUID(),
        taskId: randomUUID(),
        attemptId: randomUUID(),
        sessionId: randomUUID(),
        role: 'executor',
        allowedTools: ['Read', 'Write'],
        allowedModels: ['claude-sonnet'],
        inputArtifactRefs: [],
        budget: { maxTokens: null, maxCostMicros: null },
        deadline: new Date(Date.now() + 30_000).toISOString(),
        sandboxHandle,
        credentialRefs: [],
        authMode: 'operator_cli_session' as const,
        operatorTermsAck: true,
        operatorHomeDir,
      };
      await expect(prodAdapter.start(baseCfg)).rejects.toThrow();

      const devAdapter = createNativeAdapter('claude-code', {
        executable: target.executable,
        transport: new LocalProcessTransport(),
        handles,
        homes: new SessionHomes(join(root, 'homes-dev')),
        secrets: explodingBroker,
        profile: 'development',
      });
      await devAdapter.start(baseCfg);
      await devAdapter.send(baseCfg.sessionId, taskMessage(baseCfg, 'sim-scenario:success'));
      const res = await waitTerminal(devAdapter, baseCfg.sessionId, 15_000);
      expect(res.status).toBe('succeeded');
      const rec = await launchRecord(operatorHomeDir);
      expect(rec.home).toBe(operatorHomeDir);
      expect(rec.argv).not.toContain('--bare');
      expect(rec.argv).toContain('--setting-sources');
      expect(rec.argv).toContain('user');
      await devAdapter.terminate(baseCfg.sessionId);
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  }, 30_000);

  it('proxyToken mode runs with zero SecretBroker calls and injects proxy URL + short-lived token', async () => {
    const root = await fs.mkdtemp(join(tmpdir(), 'jinxed-proxy-tok-'));
    try {
      const workspaceDir = join(root, 'ws');
      await fs.mkdir(workspaceDir, { recursive: true });
      const handles = new HandleRegistry();
      const abort = new AbortController();
      const sandboxHandle = handles.register({
        workspace: { attemptId: randomUUID(), dir: workspaceDir },
        signal: abort.signal,
        invokeTool: async () => ({ status: 'refused', reasonCodes: ['DISABLED'] }),
      });
      let resolveCalls = 0;
      const zeroCallBroker = {
        kind: 'fake' as const,
        resolve: async () => {
          resolveCalls++;
          throw new Error('SECRET_BROKER_CALLED');
        },
        rotate: async () => ({ ref: 'vault://unused', version: 1 }),
        revoke: async () => undefined,
      };
      const target = mockTarget('antigravity');
      const adapter = createNativeAdapter('antigravity', {
        executable: target.executable,
        transport: new LocalProcessTransport(),
        handles,
        homes: new SessionHomes(join(root, 'homes')),
        secrets: zeroCallBroker,
        profile: 'development',
      });
      const proxyToken = ['jxp', 'dev_only_unit_test_value_12345'].join('_');
      const cfg = {
        organizationId: randomUUID(),
        projectId: randomUUID(),
        taskId: randomUUID(),
        attemptId: randomUUID(),
        sessionId: randomUUID(),
        role: 'executor',
        allowedTools: ['Read', 'Write'],
        allowedModels: ['gemini-2.5-pro'],
        inputArtifactRefs: [],
        budget: { maxTokens: null, maxCostMicros: null },
        deadline: new Date(Date.now() + 30_000).toISOString(),
        sandboxHandle,
        credentialRefs: [],
        authMode: 'api_key' as const,
        providerConnectionId: randomUUID(),
        proxyToken,
        proxyBaseUrl: 'http://127.0.0.1:4999/api/v1/worker/llm/proxy',
      };
      await adapter.start(cfg);
      const dirs = adapter.sessionDirs(cfg.sessionId)!;
      await adapter.send(cfg.sessionId, taskMessage(cfg, 'sim-scenario:success'));
      const res = await waitTerminal(adapter, cfg.sessionId, 15_000);
      expect(res.status).toBe('succeeded');
      expect(resolveCalls).toBe(0);
      const rec = await launchRecord(dirs.home);
      expect(rec.envNames).toContain('GOOGLE_GEMINI_BASE_URL');
      expect(rec.credentialSha256).toBe(createHash('sha256').update(proxyToken).digest('hex'));
      await adapter.terminate(cfg.sessionId);
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  }, 30_000);
});
