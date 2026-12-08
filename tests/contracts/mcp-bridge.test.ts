import { randomUUID } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { MCP_BRIDGE_TOOLS } from '@jinxed/mcp-bridge';
import { McpBridgeServer, type BridgeClient } from '@jinxed/mcp-bridge';
import { GatewayError } from '@jinxed/worker-runtime';
import { buildWorkerEnv, loadPoolManifest } from '../../scripts/worker-pool.mjs';

const dirs: string[] = [];
afterEach(async () => {
  while (dirs.length > 0) {
    const d = dirs.pop()!;
    await rm(d, { recursive: true, force: true }).catch(() => undefined);
  }
});

function createMockClient() {
  const projectId = randomUUID();
  const taskId = randomUUID();
  const attemptId = randomUUID();
  const lease = { projectId, taskId, attemptId, fencingToken: '1' };
  const client: BridgeClient = {
    acquire: vi.fn(async () => ({
      lease: {
        ...lease,
        attemptNo: 1,
        expiresAt: new Date(Date.now() + 60_000).toISOString(),
        grantedActions: ['report.write'],
      },
      task: {
        title: 'Review feature',
        kind: 'general',
        goal: 'Review deliverable',
        details: null,
        acceptanceCriteria: ['works'],
        timeoutSeconds: 300,
        deadlineAt: new Date(Date.now() + 300_000).toISOString(),
        zone: 'C_ADVERSARIAL' as const,
      },
    })),
    start: vi.fn(async () => ({ taskState: 'RUNNING' })),
    leaseHeartbeat: vi.fn(async () => ({
      expiresAt: new Date(Date.now() + 300_000).toISOString(),
    })),
    readArtifact: vi.fn(async (_l, ref) => ({
      ref,
      name: 'deliverable.txt',
      mimeType: 'text/plain',
      sha256: 'a'.repeat(64),
      contentBase64: Buffer.from('hello candidate', 'utf8').toString('base64'),
    })),
    submitArtifact: vi.fn(async () => ({
      ref: `artifact:${randomUUID()}`,
      state: 'released',
      sha256: 'b'.repeat(64),
    })),
    invokeTool: vi.fn(async () => ({
      status: 'ok' as const,
      output: { trust: 'untrusted' as const, content: 'ok', bytes: 2 },
    })),
    sendMessage: vi.fn(async () => ({
      messageId: randomUUID(),
      status: 'QUEUED',
      replayed: false,
    })),
    pollMessages: vi.fn(async () => ({
      messages: [{ messageId: randomUUID(), payload: { hi: 1 } }],
    })),
    ackMessage: vi.fn(async () => ({ acknowledged: true })),
    report: vi.fn(async () => ({
      status: 'applied' as const,
      taskState: 'VERIFYING',
      reason: null,
    })),
  };
  return { client, projectId, taskId, attemptId, lease };
}

describe('@jinxed/mcp-bridge server contract', () => {
  it('handles initialize, ping, notifications/initialized, and lists all 10 tools', async () => {
    const { client } = createMockClient();
    const server = new McpBridgeServer(client);

    const init = await server.handleMessage({ jsonrpc: '2.0', id: 1, method: 'initialize' });
    expect(init).toMatchObject({
      jsonrpc: '2.0',
      id: 1,
      result: { protocolVersion: '2024-11-05', serverInfo: { name: '@jinxed/mcp-bridge' } },
    });

    const notif = await server.handleMessage({
      jsonrpc: '2.0',
      method: 'notifications/initialized',
    });
    expect(notif).toBeNull();

    const ping = await server.handleMessage({ jsonrpc: '2.0', id: 2, method: 'ping' });
    expect(ping).toEqual({ jsonrpc: '2.0', id: 2, result: {} });

    const list = await server.handleMessage({ jsonrpc: '2.0', id: 3, method: 'tools/list' });
    expect((list?.result as { tools: typeof MCP_BRIDGE_TOOLS }).tools).toHaveLength(10);
  });

  it('tracks active lease across acquire -> start -> heartbeat -> readArtifact -> upload -> tool -> messages -> report', async () => {
    const { client, projectId } = createMockClient();
    const server = new McpBridgeServer(client);

    // Fail closed before acquire
    const beforeAcquire = await server.handleMessage({
      jsonrpc: '2.0',
      id: 10,
      method: 'tools/call',
      params: { name: 'jinxed_start_attempt', arguments: {} },
    });
    expect(beforeAcquire?.result).toMatchObject({ isError: true });

    const acq = await server.handleMessage({
      jsonrpc: '2.0',
      id: 11,
      method: 'tools/call',
      params: { name: 'jinxed_acquire_task', arguments: { projectId, ttlSeconds: 120 } },
    });
    expect(acq?.result).not.toMatchObject({ isError: true });
    expect(server.activeLease?.projectId).toBe(projectId);

    const artRef = `artifact:${randomUUID()}`;
    const msgId = randomUUID();
    const calls: Array<{ name: string; args: Record<string, unknown> }> = [
      { name: 'jinxed_start_attempt', args: {} },
      { name: 'jinxed_heartbeat', args: { ttlSeconds: 120 } },
      { name: 'jinxed_read_candidate_artifact', args: { ref: artRef } },
      { name: 'jinxed_upload_artifact', args: { name: 'notes.txt', content: 'review ok' } },
      { name: 'jinxed_invoke_tool', args: { tool: 'echo', input: { x: 1 } } },
      {
        name: 'jinxed_send_message',
        args: { recipientId: `task:${randomUUID()}`, type: 'review', payload: { ok: true } },
      },
      { name: 'jinxed_poll_messages', args: {} },
      { name: 'jinxed_ack_message', args: { messageId: msgId } },
    ];
    for (let i = 0; i < calls.length; i++) {
      const r = await server.handleMessage({
        jsonrpc: '2.0',
        id: 20 + i,
        method: 'tools/call',
        params: { name: calls[i]!.name, arguments: calls[i]!.args },
      });
      expect(r?.result, calls[i]!.name).not.toMatchObject({ isError: true });
    }
    expect(client.readArtifact).toHaveBeenCalledWith(expect.anything(), artRef);
    expect(client.ackMessage).toHaveBeenCalledWith(expect.anything(), msgId);

    const rep = await server.handleMessage({
      jsonrpc: '2.0',
      id: 30,
      method: 'tools/call',
      params: {
        name: 'jinxed_report_result',
        arguments: { outcome: 'succeeded', summary: 'Done', criteria: [true] },
      },
    });
    expect(rep?.result).not.toMatchObject({ isError: true });
    expect(server.activeLease).toBeNull();
  });

  it('redacts gateway/worker tokens in error outputs and handles NDJSON STDIO transport', async () => {
    const { client } = createMockClient();
    const secretCanary = ['jxs', 'testcanarytoken', '0123456789abcdef'].join('_');
    client.acquire = vi.fn(async () => {
      throw new GatewayError(403, 'FORBIDDEN', `denied for token ${secretCanary}`);
    });
    const server = new McpBridgeServer(client);

    const input = new PassThrough();
    const output = new PassThrough();
    const chunks: string[] = [];
    output.on('data', (c: Buffer) => chunks.push(c.toString('utf8')));
    const h = server.attachStdio(input, output);

    input.write(
      `${JSON.stringify({
        jsonrpc: '2.0',
        id: 99,
        method: 'tools/call',
        params: { name: 'jinxed_acquire_task', arguments: {} },
      })}\n`,
    );
    await new Promise((r) => setTimeout(r, 40));
    h.close();

    const parsed = JSON.parse(chunks.join('').trim()) as {
      id: number;
      result: { isError: boolean; content: Array<{ text: string }> };
    };
    expect(parsed.id).toBe(99);
    expect(parsed.result.isError).toBe(true);
    expect(parsed.result.content[0]!.text).toContain('[REDACTED]');
    expect(parsed.result.content[0]!.text).not.toContain(secretCanary);
  });
});

describe('worker-pool.mjs manifest & isolated env', () => {
  it('validates manifest schema, rejects missing operatorTermsAck / validated claims, and builds clean env', async () => {
    const d = await mkdtemp(join(tmpdir(), 'jx-pool-'));
    dirs.push(d);
    const validPath = join(d, 'pool.json');
    await writeFile(
      validPath,
      JSON.stringify({
        apiUrl: 'http://127.0.0.1:3001',
        defaults: { sandboxTier: 'container', workspaceQuotaMb: 0 },
        workers: [
          {
            name: 'exec-claude',
            harness: 'anthropic-api',
            authMode: 'api_key',
            executionMode: 'proxy_api',
            capabilityStatus: 'operator_attested',
            enrollmentTokenEnv: 'TOK_1',
          },
          {
            name: 'sub-codex',
            harness: 'codex',
            authMode: 'operator_cli_session',
            executionMode: 'headless_cli',
            operatorTermsAck: true,
            operatorHomeDir: '/home/dev-only-op',
            enrollmentTokenEnv: 'TOK_2',
          },
        ],
      }),
    );

    const manifest = loadPoolManifest(validPath);
    expect(manifest.workers).toHaveLength(2);
    const env1 = buildWorkerEnv(manifest.workers[0]!, manifest, {
      PATH: '/usr/bin',
      TOK_1: 'jinxed-dev-only-not-a-secret',
      ANTHROPIC_API_KEY: 'jinxed-dev-only-not-a-secret',
    });
    expect(env1.JINXED_WORKER_NAME).toBe('exec-claude');
    expect(env1.JINXED_WORKER_HARNESS).toBe('anthropic-api');
    expect(env1.JINXED_WORKER_ENROLLMENT_TOKEN).toBe('jinxed-dev-only-not-a-secret');
    expect(env1.ANTHROPIC_API_KEY).toBeUndefined();

    // Missing operatorTermsAck fails closed
    const badPath = join(d, 'bad.json');
    await writeFile(
      badPath,
      JSON.stringify({
        apiUrl: 'http://127.0.0.1:3001',
        workers: [
          {
            name: 'sub-codex',
            harness: 'codex',
            authMode: 'operator_cli_session',
            enrollmentTokenEnv: 'TOK_2',
          },
        ],
      }),
    );
    expect(() => loadPoolManifest(badPath)).toThrow(/operatorTermsAck/);

    // Asserting capabilityStatus: 'validated' in manifest fails closed
    await writeFile(
      badPath,
      JSON.stringify({
        apiUrl: 'http://127.0.0.1:3001',
        workers: [
          {
            name: 'api-w',
            harness: 'openai-api',
            capabilityStatus: 'validated',
            enrollmentTokenEnv: 'TOK_1',
          },
        ],
      }),
    );
    expect(() => loadPoolManifest(badPath)).toThrow(/capabilityStatus/);
  });
});
