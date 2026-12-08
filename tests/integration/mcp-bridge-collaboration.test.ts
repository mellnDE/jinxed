import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { chmod, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { SchedulerLoop } from '@jinxed/communication';
import { ModelApiHarness } from '@jinxed/harness-adapters';
import { McpBridgeServer } from '@jinxed/mcp-bridge';
import { SEED } from '@jinxed/persistence';
import { TaskEngine } from '@jinxed/task-engine';
import { VerificationLoop, VerificationService } from '@jinxed/verification';
import {
  HandleRegistry,
  WorkerAgent,
  WorkerGatewayClient,
  WorkspaceManager,
} from '@jinxed/worker-runtime';
import { createTestApi, newKey, type TestApi } from '../support/api';
import { activeProject } from '../support/governance';
import { adminQuery } from '../support/tasks';

const SYNTH_KEY = ['sk', 'test', 'mcp', 'bridge', '0123456789abcdef'].join('-'); // secret-scan:allow test fixture string

function readJson(req: IncomingMessage): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>);
      } catch (err) {
        reject(err);
      }
    });
    req.on('error', reject);
  });
}

describe('M2.5 @jinxed/mcp-bridge collaborative peer_review integration', () => {
  let api: TestApi;
  let baseUrl: string;
  let root: string;
  let mockServer: ReturnType<typeof createServer>;
  let mockBaseUrl: string;

  beforeAll(async () => {
    mockServer = createServer(async (req: IncomingMessage, res: ServerResponse) => {
      const body = await readJson(req);
      const msgs = (body.messages as Array<{ content: unknown }> | undefined) ?? [];
      const hasTool = msgs.some((m) => String(m.content).includes('[tool:'));
      if (!hasTool) {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            model: 'claude-sonnet-4-6',
            stop_reason: 'tool_use',
            content: [
              {
                type: 'tool_use',
                id: 'tc_write_bridge',
                name: 'write_file',
                input: { path: 'out/deliverable.txt', content: 'bridge-verified-solution-v1\n' },
              },
            ],
            usage: { input_tokens: 30, output_tokens: 15 },
          }),
        );
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          model: 'claude-sonnet-4-6',
          stop_reason: 'end_turn',
          content: [
            {
              type: 'text',
              text: JSON.stringify({
                summary: 'Produced deliverable for MCP bridge review',
                criteria: [true],
              }),
            },
          ],
          usage: { input_tokens: 40, output_tokens: 20 },
        }),
      );
    });
    await new Promise<void>((resolve) => mockServer.listen(0, '127.0.0.1', resolve));
    const mockPort = (mockServer.address() as AddressInfo).port;
    mockBaseUrl = `http://127.0.0.1:${mockPort}`;

    api = await createTestApi({
      llmProxy: {
        allowLocalProviders: true,
        localProviderAllowlist: [`127.0.0.1:${mockPort}`],
        signingSecret: 'jinxed-dev-only-not-a-secret',
        lookupFn: async () => [{ address: '93.184.216.34', family: 4 }],
        fetchImpl: async (input, init) => {
          const urlStr = typeof input === 'string' ? input : input.toString();
          const u = new URL(urlStr);
          const target =
            u.hostname === '127.0.0.1'
              ? urlStr
              : new URL(`${u.pathname}${u.search}`, mockBaseUrl).toString();
          return fetch(target, init);
        },
      },
      worker: { fetchAllowlist: [] },
    });
    baseUrl = await api.app.listen({ port: 0, host: '127.0.0.1' });
    const wsBase = existsSync('/dev/shm') ? '/dev/shm' : tmpdir();
    root = await mkdtemp(join(wsBase, 'jinxed-mcp-int-'));
    await chmod(root, 0o711);
  }, 120_000);

  afterAll(async () => {
    await api?.close();
    if (mockServer) await new Promise<void>((resolve) => mockServer.close(() => resolve()));
    if (root) await rm(root, { recursive: true, force: true });
  });

  it('interactive mcp-bridge worker collaborates as peer_review reviewer on a ModelApiHarness executor task', async () => {
    const projectId = await activeProject(api, 'M2.5 MCP Bridge Collab');
    await api
      .as('alice')
      .put(
        `/api/v1/projects/${projectId}/budget`,
        { limit: { tokens: 500_000, costMicros: 0 } },
        { 'if-match': '"0"' },
      );
    const pCur = (await api.as('alice').get(`/api/v1/projects/${projectId}`)).json();
    await api
      .as('alice')
      .patch(
        `/api/v1/projects/${projectId}`,
        { allowOperatorAttested: true },
        { 'if-match': `"${pCur.version}"` },
      );

    // 1. Register API executor (anthropic-api)
    const connRes = await api.as('alice').post(
      `/api/v1/orgs/${SEED.orgs.acme.id}/providers`,
      {
        name: `claude-mcp-${randomUUID().slice(0, 8)}`,
        harness: 'anthropic-api',
        authMode: 'api_key',
        executionMode: 'proxy_api',
        capabilityStatus: 'operator_attested',
        defaultModel: 'claude-sonnet-4-6',
        allowedModels: ['claude-sonnet-4-6'],
        apiKey: SYNTH_KEY,
      },
      { 'idempotency-key': newKey() },
    );
    expect(connRes.statusCode, connRes.body).toBe(201);
    const connId = connRes.json().id as string;
    await api.as('alice').post(`/api/v1/projects/${projectId}/providers`, {
      providerConnectionId: connId,
    });

    const execTokRes = await api.as('alice').post(
      `/api/v1/projects/${projectId}/worker-enrollment-tokens`,
      {
        sandboxTier: 'container',
        harness: 'anthropic-api',
        modelFamily: 'anthropic',
        authMode: 'api_key',
        executionMode: 'proxy_api',
        capabilityStatus: 'operator_attested',
        providerConnectionId: connId,
      },
      { 'idempotency-key': newKey() },
    );
    expect(execTokRes.statusCode, execTokRes.body).toBe(201);
    const execClient = new WorkerGatewayClient(baseUrl);
    const execEnrolled = await execClient.enroll(execTokRes.json().token as string, 'exec-claude', {
      harness: 'anthropic-api',
    });
    const handles = new HandleRegistry();
    const workspaces = new WorkspaceManager(join(root, `ws-${execEnrolled.workerId}`));
    await workspaces.init();
    const execAgent = new WorkerAgent({
      client: execClient,
      organizationId: execEnrolled.organizationId,
      harness: new ModelApiHarness({ adapterId: 'anthropic-api', handles }),
      handles,
      workspaces,
      leaseTtlSeconds: 30,
      maxRunMs: 60_000,
      pollMs: 100,
    });

    // 2. Enroll interactive MCP Bridge reviewer (separate model family)
    const mcpTokRes = await api.as('alice').post(
      `/api/v1/projects/${projectId}/worker-enrollment-tokens`,
      {
        sandboxTier: 'container',
        harness: 'mcp-bridge',
        modelFamily: 'ide-cursor',
        authMode: 'mcp_bridge',
        executionMode: 'interactive_bridge',
        capabilityStatus: 'operator_attested',
        operatorTermsAck: true,
      },
      { 'idempotency-key': newKey() },
    );
    expect(mcpTokRes.statusCode, mcpTokRes.body).toBe(201);
    const mcpClient = new WorkerGatewayClient(baseUrl);
    await mcpClient.enroll(mcpTokRes.json().token as string, 'cursor-bridge', {
      harness: 'mcp-bridge',
    });
    const mcp = new McpBridgeServer(mcpClient);

    // 3. Create peer_review task and execute
    const taskRes = await api.as('alice').post(
      `/api/v1/projects/${projectId}/tasks`,
      {
        title: 'MCP Bridge peer reviewed deliverable',
        kind: 'general',
        input: { goal: 'Produce deliverable verified via MCP bridge' },
        acceptanceCriteria: ['deliverable file exists and matches requirement'],
        budget: { tokens: 40_000, costMicros: 0 },
        verificationProfile: 'peer_review',
      },
      { 'idempotency-key': newKey() },
    );
    expect(taskRes.statusCode, taskRes.body).toBe(201);
    const taskId = taskRes.json().id as string;

    const tickOnce = async () => {
      await new SchedulerLoop(api.db.appPool, new TaskEngine(), null).tickOnce();
      await new VerificationLoop(
        api.db.appPool,
        new VerificationService({ engine: new TaskEngine() }),
      ).tickOnce();
    };

    await tickOnce();
    const execRes = await execAgent.runOnce();
    const execRows = await adminQuery<{
      state: string;
      failure_kind: string | null;
      failure_detail: string | null;
    }>(api.db, 'SELECT state, failure_kind, failure_detail FROM jinxed.tasks WHERE id = $1', [
      taskId,
    ]);
    expect(
      execRes?.taskState,
      JSON.stringify({ execRes, execRow: execRows[0], logs: api.logs.slice(-5) }),
    ).toBe('VERIFYING');
    await tickOnce(); // opens peer_review run + adversarial_reviewer task
    await tickOnce(); // promotes review task to QUEUED

    // 4. Interactive agent drives verification review purely via MCP tools
    const acqResp = await mcp.handleMessage({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: 'jinxed_acquire_task', arguments: { projectId, ttlSeconds: 120 } },
    });
    const acqData = JSON.parse(
      (acqResp!.result as { content: Array<{ text: string }> }).content[0]!.text,
    ) as {
      leased: boolean;
      task: { role: string; details: string };
    };
    expect(acqData.leased).toBe(true);
    expect(acqData.task.role).toBe('adversarial_reviewer');

    const startResp = await mcp.handleMessage({
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/call',
      params: { name: 'jinxed_start_attempt', arguments: {} },
    });
    expect(startResp!.result).not.toMatchObject({ isError: true });

    const details = JSON.parse(acqData.task.details) as {
      runId: string;
      candidateDigest: string;
      blindLockHash: string | null;
      candidate: { artifacts: Array<{ ref: string; name: string }> };
    };
    const deliv = details.candidate.artifacts.find((a) => a.name === 'deliverable.txt')!;
    expect(deliv).toBeDefined();

    const readResp = await mcp.handleMessage({
      jsonrpc: '2.0',
      id: 3,
      method: 'tools/call',
      params: { name: 'jinxed_read_candidate_artifact', arguments: { ref: deliv.ref } },
    });
    const artData = JSON.parse(
      (readResp!.result as { content: Array<{ text: string }> }).content[0]!.text,
    ) as { text: string };
    expect(artData.text).toContain('bridge-verified-solution-v1');

    const reportResp = await mcp.handleMessage({
      jsonrpc: '2.0',
      id: 4,
      method: 'tools/call',
      params: {
        name: 'jinxed_report_result',
        arguments: {
          outcome: 'succeeded',
          summary: 'Verified via interactive IDE MCP Bridge',
          criteria: [true],
          proposal: {
            schemaVersion: 1,
            kind: 'adversarial_review',
            runId: details.runId,
            candidateDigest: details.candidateDigest,
            blindLockHash: details.blindLockHash,
            findings: [
              {
                criterion: 0,
                verdict: 'supported',
                evidenceRefs: [deliv.ref],
                comment: 'Inspected deliverable.txt via MCP bridge',
              },
            ],
            overall: 'PASS',
            reasonCodes: [],
          },
        },
      },
    });
    expect(reportResp!.result).not.toMatchObject({ isError: true });

    await tickOnce();
    await tickOnce();
    const [finalTask] = await adminQuery<{ state: string }>(
      api.db,
      'SELECT state FROM jinxed.tasks WHERE id = $1',
      [taskId],
    );
    expect(finalTask!.state).toBe('COMPLETED');
  }, 120_000);
});
