import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { chmod, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { ReworkFeedbackData } from '@jinxed/contracts';
import { ModelApiHarness, type ModelApiAdapterId } from '@jinxed/harness-adapters';
import { SEED } from '@jinxed/persistence';
import {
  GatewayError,
  HandleRegistry,
  WorkerAgent,
  WorkerGatewayClient,
  WorkspaceManager,
} from '@jinxed/worker-runtime';
import { createTestApi, newKey, type TestApi } from '../support/api';
import { activeProject } from '../support/governance';
import { adminQuery, inScope } from '../support/tasks';
import { SchedulerLoop } from '@jinxed/communication';
import { TaskEngine } from '@jinxed/task-engine';
import { VerificationLoop, VerificationService } from '@jinxed/verification';

const SYNTH_KEY = ['sk', 'test', 'collab', 'fixture', '0123456789abcdef'].join('-'); // secret-scan:allow test fixture string

interface CapturedLlmCall {
  path: string;
  model: string;
  system: string;
  promptText: string;
  hasToolResult: boolean;
}

function readJsonBody(req: IncomingMessage): Promise<Record<string, unknown>> {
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

function extractPromptMeta(text: string) {
  let detailsText = text;
  const blockMatch = /<UNTRUSTED_INPUT>\s*([\s\S]*?)\s*<\/UNTRUSTED_INPUT>/.exec(text);
  if (blockMatch) {
    try {
      const outer = JSON.parse(blockMatch[1]!) as { details?: unknown };
      if (typeof outer.details === 'string') {
        detailsText = outer.details;
      }
    } catch {
      detailsText = text;
    }
  }
  const normalized = detailsText.replace(/\\"/g, '"');
  const runId = /"runId"\s*:\s*"([0-9a-f-]{36})"/i.exec(normalized)?.[1] ?? '';
  const candidateDigest = /"candidateDigest"\s*:\s*"([0-9a-f]{64})"/i.exec(normalized)?.[1] ?? '';
  const snapshotHash = /"snapshotHash"\s*:\s*"([0-9a-f]{64})"/i.exec(normalized)?.[1] ?? '';
  const bundleHash = /"bundleHash"\s*:\s*"([0-9a-f]{64})"/i.exec(normalized)?.[1] ?? '';
  const lockHash = /"blindLockHash"\s*:\s*"([0-9a-f]{64})"/i.exec(normalized)?.[1] ?? null;
  const refs = [
    ...new Set(
      normalized.match(/artifact:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi) ??
        [],
    ),
  ];
  return { runId, candidateDigest, snapshotHash, bundleHash, lockHash, refs };
}

async function waitForState(
  api: TestApi,
  taskId: string,
  check: (row: { state: string; result: Record<string, unknown> | null }) => boolean,
  tickFn: () => Promise<void>,
  agents: WorkerAgent[],
  maxSteps = 24,
) {
  for (let i = 0; i < maxSteps; i++) {
    await tickFn();
    const rows = await adminQuery<{ state: string; result: Record<string, unknown> | null }>(
      api.db,
      'SELECT state, result FROM jinxed.tasks WHERE id = $1',
      [taskId],
    );
    if (check(rows[0]!)) return rows[0]!;
    for (const a of agents) {
      await a.runOnce();
    }
  }
  const last = await adminQuery<{ state: string; result: Record<string, unknown> | null }>(
    api.db,
    'SELECT state, result FROM jinxed.tasks WHERE id = $1',
    [taskId],
  );
  return last[0]!;
}

describe('M2.5 multi-agent collaboration: peer_review rework, council consensus, and Zone B messaging', () => {
  let api: TestApi;
  let baseUrl: string;
  let root: string;
  let mockServer: ReturnType<typeof createServer>;
  let mockBaseUrl: string;

  const llmCalls: CapturedLlmCall[] = [];
  let peerReviewRound = 0;

  const handleLlmHttp = async (req: IncomingMessage, res: ServerResponse) => {
    const urlPath = req.url ?? '/';
    const body = await readJsonBody(req);

    // Inspect messages across Anthropic, Gemini, and OpenAI-compatible formats
    let model = typeof body.model === 'string' ? body.model : '';
    let system = typeof body.system === 'string' ? body.system : '';
    let promptText = '';
    let hasToolResult = false;

    if (urlPath.startsWith('/v1/messages')) {
      const msgs = (body.messages as Array<{ role: string; content: unknown }> | undefined) ?? [];
      promptText = msgs.map((m) => String(m.content)).join('\n');
      hasToolResult = msgs.some((m) => String(m.content).includes('[tool:'));
    } else if (urlPath.includes(':generateContent')) {
      model = urlPath;
      const sysInst = body.systemInstruction as { parts?: Array<{ text?: string }> } | undefined;
      system = (sysInst?.parts ?? []).map((p) => p.text ?? '').join('\n');
      const contents =
        (body.contents as Array<{ parts?: Array<{ text?: string }> }> | undefined) ?? [];
      promptText = contents.flatMap((c) => (c.parts ?? []).map((p) => p.text ?? '')).join('\n');
      hasToolResult = promptText.includes('[tool:');
    } else {
      const msgs = (body.messages as Array<{ role: string; content: unknown }> | undefined) ?? [];
      system = msgs
        .filter((m) => m.role === 'system')
        .map((m) => String(m.content))
        .join('\n');
      promptText = msgs
        .filter((m) => m.role !== 'system')
        .map((m) => String(m.content))
        .join('\n');
      hasToolResult = msgs.some((m) => m.role === 'tool');
    }

    llmCalls.push({ path: urlPath, model, system, promptText, hasToolResult });
    const meta = extractPromptMeta(promptText);

    // 1. Arbiter (zone D)
    if (meta.bundleHash) {
      const payload = JSON.stringify({
        summary: 'Council arbitration ACCEPT',
        criteria: [true],
        proposal: {
          schemaVersion: 1,
          kind: 'arbitration',
          runId: meta.runId,
          bundleHash: meta.bundleHash,
          decision: 'ACCEPT',
          reasonCodes: ['COUNCIL_CONSENSUS'],
        },
      });
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          model: model || 'deepseek-r1',
          choices: [{ finish_reason: 'stop', message: { content: payload, tool_calls: [] } }],
          usage: { prompt_tokens: 40, completion_tokens: 20 },
        }),
      );
      return;
    }

    // 2. Blind reviewer (zone B)
    if (meta.snapshotHash && !meta.candidateDigest) {
      const payload = JSON.stringify({
        summary: 'Blind verification checklist ready',
        criteria: [true],
        proposal: {
          schemaVersion: 1,
          kind: 'blind_review',
          runId: meta.runId,
          snapshotHash: meta.snapshotHash,
          criteriaChecks: [{ criterion: 0, check: 'Verify valid and null input edge cases' }],
          counterexamples: ['Null payload edge case'],
          testPlan: 'Inspect candidate deliverable and execution summary',
          verdict: 'CHECKS_READY',
          reasonCodes: [],
        },
      });
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          model: model || 'gpt-5',
          choices: [{ finish_reason: 'stop', message: { content: payload, tool_calls: [] } }],
          usage: { prompt_tokens: 40, completion_tokens: 20 },
        }),
      );
      return;
    }

    // 3. Adversarial / Peer reviewer (zone C)
    if (meta.candidateDigest) {
      let jsonReply: Record<string, unknown>;
      if (urlPath.includes(':generateContent')) {
        // Council Seat 1 (gemini-api): PASS with evidence
        jsonReply = {
          summary: 'Gemini council seat approves',
          criteria: [true],
          proposal: {
            schemaVersion: 1,
            kind: 'adversarial_review',
            runId: meta.runId,
            candidateDigest: meta.candidateDigest,
            blindLockHash: meta.lockHash,
            findings: [
              {
                criterion: 0,
                verdict: 'supported',
                evidenceRefs: meta.refs.slice(0, 1),
                comment: 'Gemini verified edge cases',
              },
            ],
            overall: 'PASS',
            reasonCodes: [],
          },
        };
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            candidates: [
              { finishReason: 'STOP', content: { parts: [{ text: JSON.stringify(jsonReply) }] } },
            ],
            usageMetadata: { promptTokenCount: 50, candidatesTokenCount: 25 },
          }),
        );
        return;
      }

      if (model.includes('qwen')) {
        // Council Seat 2 (ollama): PASS with evidence
        jsonReply = {
          summary: 'Ollama council seat approves',
          criteria: [true],
          proposal: {
            schemaVersion: 1,
            kind: 'adversarial_review',
            runId: meta.runId,
            candidateDigest: meta.candidateDigest,
            blindLockHash: meta.lockHash,
            findings: [
              {
                criterion: 0,
                verdict: 'supported',
                evidenceRefs: meta.refs.slice(0, 1),
                comment: 'Ollama verified deliverable',
              },
            ],
            overall: 'PASS',
            reasonCodes: [],
          },
        };
      } else if (model.includes('llama')) {
        // Council Seat 3 (vllm): FAIL / insufficient (tests 2-of-3 majority consensus!)
        jsonReply = {
          summary: 'vLLM council seat requests additional detail',
          criteria: [false],
          proposal: {
            schemaVersion: 1,
            kind: 'adversarial_review',
            runId: meta.runId,
            candidateDigest: meta.candidateDigest,
            blindLockHash: meta.lockHash,
            findings: [
              {
                criterion: 0,
                verdict: 'insufficient',
                evidenceRefs: [],
                comment: 'vLLM dissents on test depth',
              },
            ],
            overall: 'FAIL',
            reasonCodes: ['INSUFFICIENT_DETAIL'],
          },
        };
      } else {
        // OpenAI peer_review reviewer: FAIL on round 1 -> PASS on round 2
        peerReviewRound++;
        const pass = peerReviewRound >= 2;
        jsonReply = {
          summary: pass ? 'Rework fixed edge case cleanly' : 'Null input causes crash in v1',
          criteria: [pass],
          proposal: {
            schemaVersion: 1,
            kind: 'adversarial_review',
            runId: meta.runId,
            candidateDigest: meta.candidateDigest,
            blindLockHash: null,
            findings: [
              {
                criterion: 0,
                verdict: pass ? 'supported' : 'contradicted',
                evidenceRefs: pass ? meta.refs.slice(0, 1) : [],
                comment: pass
                  ? 'Verified null-input guard in v2'
                  : 'Null input causes unhandled exception in deliverable v1',
              },
            ],
            overall: pass ? 'PASS' : 'FAIL',
            reasonCodes: pass ? [] : ['EDGE_CASE_MISSING'],
          },
        };
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          model: model || 'gpt-5',
          choices: [
            {
              finish_reason: 'stop',
              message: { content: JSON.stringify(jsonReply), tool_calls: [] },
            },
          ],
          usage: { prompt_tokens: 55, completion_tokens: 30 },
        }),
      );
      return;
    }

    // 4. Executor (Anthropic /v1/messages or OpenAI-compat /v1/chat/completions e.g. ollama)
    if (!urlPath.startsWith('/v1/messages')) {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          model: model || 'qwen2.5-coder:14b',
          choices: [
            {
              finish_reason: 'stop',
              message: {
                content: JSON.stringify({
                  summary: 'Local executor output complete',
                  criteria: [true],
                }),
                tool_calls: [],
              },
            },
          ],
          usage: { prompt_tokens: 40, completion_tokens: 20 },
        }),
      );
      return;
    }

    const isRework = promptText.includes('rework round 1');
    if (!hasToolResult) {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          model: model || 'claude-sonnet-4-6',
          stop_reason: 'tool_use',
          content: [
            {
              type: 'tool_use',
              id: `call_write_${isRework ? 'v2' : 'v1'}`,
              name: 'write_file',
              input: {
                path: 'out/deliverable.txt',
                content: isRework ? 'safe-null-guarded-v2\n' : 'draft-v1\n',
              },
            },
          ],
          usage: { input_tokens: 45, output_tokens: 20 },
        }),
      );
      return;
    }

    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(
      JSON.stringify({
        model: model || 'claude-sonnet-4-6',
        stop_reason: 'end_turn',
        content: [
          {
            type: 'text',
            text: JSON.stringify({
              summary: isRework
                ? 'Fixed v2 with explicit null-input guard per rework feedback'
                : 'Initial implementation draft v1',
              criteria: [true],
            }),
          },
        ],
        usage: { input_tokens: 60, output_tokens: 25 },
      }),
    );
  };

  beforeAll(async () => {
    mockServer = createServer((req, res) => {
      void handleLlmHttp(req, res).catch((err) => {
        res.writeHead(500, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: String(err) }));
      });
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
    root = await mkdtemp(join(wsBase, 'jinxed-collab-'));
    await chmod(root, 0o711);
  }, 120_000);

  afterAll(async () => {
    await api?.close();
    if (mockServer) await new Promise<void>((resolve) => mockServer.close(() => resolve()));
    if (root) await rm(root, { recursive: true, force: true });
  });

  async function setupProject(name: string) {
    const projectId = await activeProject(api, name);
    const b = await api
      .as('alice')
      .put(
        `/api/v1/projects/${projectId}/budget`,
        { limit: { tokens: 1_000_000, costMicros: 0 } },
        { 'if-match': '"0"' },
      );
    expect(b.statusCode, b.body).toBe(200);
    const cur = (await api.as('alice').get(`/api/v1/projects/${projectId}`)).json();
    const p = await api
      .as('alice')
      .patch(
        `/api/v1/projects/${projectId}`,
        { allowOperatorAttested: true },
        { 'if-match': `"${cur.version}"` },
      );
    expect(p.statusCode, p.body).toBe(200);
    return projectId;
  }

  async function enrollModelWorker(
    projectId: string,
    opts: {
      name: string;
      harness: ModelApiAdapterId;
      authMode?: 'api_key' | 'local_no_auth';
      modelFamily: string;
      defaultModel: string;
      servesRole?: 'co_orchestrator';
    },
  ) {
    const authMode = opts.authMode ?? 'api_key';
    const isLocalHarness =
      opts.harness === 'ollama' || opts.harness === 'vllm' || opts.harness === 'openai-compat';
    const connRes = await api.as('alice').post(
      `/api/v1/orgs/${SEED.orgs.acme.id}/providers`,
      {
        name: `${opts.name}-conn-${randomUUID().slice(0, 8)}`,
        harness: opts.harness,
        authMode,
        executionMode: 'proxy_api',
        capabilityStatus: 'operator_attested',
        ...(isLocalHarness ? { baseUrl: mockBaseUrl } : {}),
        defaultModel: opts.defaultModel,
        allowedModels: [opts.defaultModel],
        ...(authMode === 'api_key' ? { apiKey: SYNTH_KEY } : {}),
      },
      { 'idempotency-key': newKey() },
    );
    expect(connRes.statusCode, connRes.body).toBe(201);
    const connId = connRes.json().id as string;

    const grantRes = await api.as('alice').post(`/api/v1/projects/${projectId}/providers`, {
      providerConnectionId: connId,
    });
    expect(grantRes.statusCode, grantRes.body).toBe(200);

    const tokRes = await api.as('alice').post(
      `/api/v1/projects/${projectId}/worker-enrollment-tokens`,
      {
        sandboxTier: 'container',
        harness: opts.harness,
        modelFamily: opts.modelFamily,
        authMode,
        executionMode: 'proxy_api',
        capabilityStatus: 'operator_attested',
        providerConnectionId: connId,
        ...(opts.servesRole ? { servesRole: opts.servesRole } : {}),
      },
      { 'idempotency-key': newKey() },
    );
    expect(tokRes.statusCode, tokRes.body).toBe(201);
    const tok = tokRes.json().token as string;

    const client = new WorkerGatewayClient(baseUrl);
    const enrolled = await client.enroll(tok, opts.name, { harness: opts.harness });
    const handles = new HandleRegistry();
    // Construct WorkspaceManager WITHOUT quotaBytes so tests run cleanly on non-root VMs
    const workspaces = new WorkspaceManager(join(root, `ws-${enrolled.workerId}`));
    await workspaces.init();
    const harness = new ModelApiHarness({ adapterId: opts.harness, handles });
    const agent = new WorkerAgent({
      client,
      organizationId: enrolled.organizationId,
      harness,
      handles,
      workspaces,
      leaseTtlSeconds: 30,
      maxRunMs: 60_000,
      pollMs: 100,
    });
    return {
      client,
      agent,
      harness,
      workerId: enrolled.workerId,
      principalId: enrolled.workerId,
      providerConnectionId: connId,
    };
  }

  const runTick = async () => {
    await new SchedulerLoop(api.db.appPool, new TaskEngine(), null).tickOnce();
    await new VerificationLoop(
      api.db.appPool,
      new VerificationService({ engine: new TaskEngine() }),
    ).tickOnce();
  };

  it('peer_review runs executor → peer reviewer CHANGES_REQUESTED → reworkFeedback delivered → Round 2 PASS → COMPLETED', async () => {
    peerReviewRound = 0;
    const callsBefore = llmCalls.length;
    const P = await setupProject('M2.5 Peer Review Rework');
    const executor = await enrollModelWorker(P, {
      name: 'claude-exec',
      harness: 'anthropic-api',
      modelFamily: 'anthropic',
      defaultModel: 'claude-sonnet-4-6',
    });
    const reviewer = await enrollModelWorker(P, {
      name: 'gpt-peer',
      harness: 'openai-api',
      modelFamily: 'openai',
      defaultModel: 'gpt-5',
    });

    const createRes = await api.as('alice').post(
      `/api/v1/projects/${P}/tasks`,
      {
        title: 'Peer reviewed function',
        kind: 'general',
        input: { goal: 'Implement safe parser for valid and null inputs' },
        acceptanceCriteria: ['handles valid and null inputs safely'],
        budget: { tokens: 50_000, costMicros: 0 },
        verificationProfile: 'peer_review',
      },
      { 'idempotency-key': newKey() },
    );
    expect(createRes.statusCode, createRes.body).toBe(201);
    const taskId = createRes.json().id as string;

    // Round 1: executor produces v1 -> reviewer contradicts -> READY with reworkFeedback
    await runTick();
    const r1Exec = await executor.agent.runOnce();
    expect(r1Exec).toMatchObject({ taskId, reportedOutcome: 'succeeded', taskState: 'VERIFYING' });

    await runTick(); // opens peer_review run + creates adversarial_reviewer task
    await runTick(); // promotes adversarial_reviewer task to QUEUED
    const r1Rev = await reviewer.agent.runOnce();
    expect(r1Rev).toMatchObject({ reportedOutcome: 'succeeded' });

    await runTick(); // decides Round 1 CHANGES_REQUESTED + transitions subject READY
    await new SchedulerLoop(api.db.appPool, new TaskEngine(), null).tickOnce(); // promotes subject READY -> QUEUED

    const runsAfterR1 = (
      await api.as('alice').get(`/api/v1/projects/${P}/verification/runs`)
    ).json().items as Array<{
      id: string;
      round: number;
      profile: string;
      outcome: string;
      reworkFeedback: ReworkFeedbackData | null;
    }>;
    expect(runsAfterR1).toHaveLength(1);
    expect(runsAfterR1[0]).toMatchObject({
      round: 1,
      profile: 'peer_review',
      outcome: 'CHANGES_REQUESTED',
    });
    expect(runsAfterR1[0]!.reworkFeedback).toMatchObject({
      reviewRound: 1,
      suggestedFixes: expect.arrayContaining([
        expect.stringContaining('Null input causes unhandled exception in deliverable v1'),
      ]),
    });

    // Spy on executor.client.acquire in Round 2 to assert TaskBrief.reworkFeedback is populated on /leases
    let capturedBriefFeedback: ReworkFeedbackData | null | undefined;
    const origAcquire = executor.client.acquire.bind(executor.client);
    executor.client.acquire = async (...args) => {
      const acq = await origAcquire(...args);
      if (acq?.task.reworkFeedback) capturedBriefFeedback = acq.task.reworkFeedback;
      return acq;
    };

    const r2Exec = await executor.agent.runOnce();
    expect(r2Exec).toMatchObject({ taskId, reportedOutcome: 'succeeded', taskState: 'VERIFYING' });
    expect(capturedBriefFeedback).toMatchObject({
      reviewRound: 1,
      suggestedFixes: expect.arrayContaining([
        expect.stringContaining('Null input causes unhandled exception in deliverable v1'),
      ]),
    });

    // Assert executor's Round 2 LLM prompt received the rework feedback
    const r2Prompt = llmCalls
      .slice(callsBefore)
      .find((c) => c.path.startsWith('/v1/messages') && c.promptText.includes('rework round 1'));
    expect(r2Prompt).toBeDefined();
    expect(r2Prompt!.promptText).toContain(
      'Null input causes unhandled exception in deliverable v1',
    );

    // Round 2 peer review passes -> ACCEPTED -> COMPLETED
    const finalRow = await waitForState(
      api,
      taskId,
      (t) => t.state === 'COMPLETED' || t.state === 'FAILED',
      runTick,
      [reviewer.agent],
    );
    expect(finalRow.state).toBe('COMPLETED');

    const runsAfterR2 = (
      (await api.as('alice').get(`/api/v1/projects/${P}/verification/runs`)).json().items as Array<{
        round: number;
        outcome: string;
        gates: { blindLocked: boolean; independent: boolean };
      }>
    ).sort((a, b) => a.round - b.round);
    expect(runsAfterR2.map((r) => [r.round, r.outcome])).toEqual([
      [1, 'CHANGES_REQUESTED'],
      [2, 'ACCEPTED'],
    ]);
    expect(runsAfterR2[1]!.gates.blindLocked).toBe(true);
    expect(runsAfterR2[1]!.gates.independent).toBe(true);
  }, 120_000);

  it('council spawns 3 distinct C_ADVERSARIAL seats, enforces 1-seat-per-principal conflict, and completes on 2-of-3 consensus', async () => {
    const P = await setupProject('M2.5 Council Consensus');
    const executor = await enrollModelWorker(P, {
      name: 'council-exec',
      harness: 'anthropic-api',
      modelFamily: 'anthropic',
      defaultModel: 'claude-sonnet-4-6',
    });
    const blind = await enrollModelWorker(P, {
      name: 'council-blind',
      harness: 'openai-api',
      modelFamily: 'openai',
      defaultModel: 'gpt-5',
    });
    const seat1 = await enrollModelWorker(P, {
      name: 'council-gemini',
      harness: 'gemini-api',
      modelFamily: 'gemini',
      defaultModel: 'gemini-2.5-pro',
    });
    const seat2 = await enrollModelWorker(P, {
      name: 'council-ollama',
      harness: 'ollama',
      authMode: 'local_no_auth',
      modelFamily: 'qwen',
      defaultModel: 'qwen2.5-coder:14b',
    });
    const seat3 = await enrollModelWorker(P, {
      name: 'council-vllm',
      harness: 'vllm',
      authMode: 'local_no_auth',
      modelFamily: 'llama',
      defaultModel: 'llama3.3:70b',
    });
    const arbiter = await enrollModelWorker(P, {
      name: 'council-arbiter',
      harness: 'openai-compat',
      modelFamily: 'deepseek',
      defaultModel: 'deepseek-r1',
      servesRole: 'co_orchestrator',
    });

    const primRef = `council-prim-${randomUUID().slice(0, 6)}`;
    const coRef = `council-co-${randomUUID().slice(0, 6)}`;
    expect(
      (
        await api.as('alice').post(
          `/api/v1/orgs/${SEED.orgs.acme.id}/agent-definitions`,
          {
            ref: primRef,
            harness: 'anthropic-api',
            modelFamily: 'anthropic',
            trustLevel: 'high',
            authMode: 'api_key',
            executionMode: 'proxy_api',
            capabilityStatus: 'operator_attested',
            providerConnectionId: executor.providerConnectionId,
            defaultModel: 'claude-sonnet-4-6',
          },
          { 'idempotency-key': newKey() },
        )
      ).statusCode,
    ).toBe(201);
    expect(
      (
        await api.as('alice').post(
          `/api/v1/orgs/${SEED.orgs.acme.id}/agent-definitions`,
          {
            ref: coRef,
            harness: 'openai-compat',
            modelFamily: 'deepseek',
            trustLevel: 'high',
            authMode: 'api_key',
            executionMode: 'proxy_api',
            capabilityStatus: 'operator_attested',
            providerConnectionId: arbiter.providerConnectionId,
            defaultModel: 'deepseek-r1',
          },
          { 'idempotency-key': newKey() },
        )
      ).statusCode,
    ).toBe(201);
    expect(
      (
        await api
          .as('alice')
          .post(
            `/api/v1/projects/${P}/agent-assignments`,
            { role: 'primary_orchestrator', mode: 'DEDICATED', agentDefinitionRef: primRef },
            { 'idempotency-key': newKey() },
          )
      ).statusCode,
    ).toBe(201);
    expect(
      (
        await api
          .as('alice')
          .post(
            `/api/v1/projects/${P}/agent-assignments`,
            { role: 'co_orchestrator', mode: 'DEDICATED', agentDefinitionRef: coRef },
            { 'idempotency-key': newKey() },
          )
      ).statusCode,
    ).toBe(201);
    const curProf = (await api.as('alice').get(`/api/v1/projects/${P}/orchestration`)).json();
    const profPatch = await api.as('alice').patch(
      `/api/v1/projects/${P}/orchestration`,
      {
        kind: 'general',
        primary: { harness: 'anthropic-api', modelFamily: 'anthropic' },
        coOrchestrator: { harness: 'openai-compat', modelFamily: 'deepseek' },
        verificationProfile: null,
        allocation: { requireIndependentCoFamily: true },
      },
      { 'if-match': `"${curProf.revision}"` },
    );
    expect(profPatch.statusCode, profPatch.body).toBe(200);
    expect(profPatch.json().valid, JSON.stringify(profPatch.json().problems)).toBe(true);

    const createRes = await api.as('alice').post(
      `/api/v1/projects/${P}/tasks`,
      {
        title: 'Council consensus review',
        kind: 'general',
        input: { goal: 'Produce design specification for multi-agent hub' },
        acceptanceCriteria: ['specification is complete'],
        budget: { tokens: 100_000, costMicros: 0 },
        verificationProfile: 'council',
      },
      { 'idempotency-key': newKey() },
    );
    expect(createRes.statusCode, createRes.body).toBe(201);
    const taskId = createRes.json().id as string;

    await runTick();
    expect((await executor.agent.runOnce())?.taskState).toBe('VERIFYING');

    await runTick(); // opens council run + creates blind_reviewer
    await runTick(); // promotes blind_reviewer
    expect((await blind.agent.runOnce())?.reportedOutcome).toBe('succeeded');

    await runTick(); // locks blind review + creates ALL 3 C_ADVERSARIAL tasks
    await runTick(); // promotes 3 C_ADVERSARIAL tasks to QUEUED

    const [runRow] = await adminQuery<{ id: string; council_size: number }>(
      api.db,
      'SELECT id, council_size FROM jinxed.verification_runs WHERE subject_task_id = $1',
      [taskId],
    );
    expect(runRow!.council_size).toBe(3);

    const advTasksBefore = await adminQuery<{ id: string; state: string }>(
      api.db,
      `SELECT id, state FROM jinxed.tasks WHERE verification_run_id = $1 AND verification_role = 'adversarial_reviewer'`,
      [runRow!.id],
    );
    expect(advTasksBefore).toHaveLength(3);

    // Seat 1 claims and completes the first seat
    expect((await seat1.agent.runOnce())?.reportedOutcome).toBe('succeeded');

    // Proof of 1-seat-per-principal exclusivity: seat 1 MUST NOT acquire seat 2 or seat 3 on the open run
    expect(await seat1.client.acquire(30, P)).toBeNull();

    // Seat 2 (PASS) and Seat 3 (insufficient dissent) complete the council
    expect((await seat2.agent.runOnce())?.reportedOutcome).toBe('succeeded');
    expect((await seat3.agent.runOnce())?.reportedOutcome).toBe('succeeded');

    // Bundle + arbiter complete the task
    const settled = await waitForState(
      api,
      taskId,
      (t) => t.state === 'COMPLETED' || t.state === 'FAILED',
      runTick,
      [arbiter.agent],
    );
    expect(settled.state).toBe('COMPLETED');

    const [decided] = await adminQuery<{
      bundle: {
        council?: { size: number; reviewCount: number; verdicts: Array<{ overall: string }> };
        independence?: {
          profile?: string;
          councilSize?: number;
          councilReviews?: number;
          councilAllIndependent?: boolean;
        };
        gates: { adversarialReviewed: boolean; independent: boolean; claimsSupported: boolean };
      };
    }>(api.db, 'SELECT bundle FROM jinxed.verification_runs WHERE id = $1', [runRow!.id]);
    expect(decided!.bundle.council).toMatchObject({ size: 3, reviewCount: 3 });
    expect(decided!.bundle.council!.verdicts.map((v) => v.overall).sort()).toEqual([
      'FAIL',
      'PASS',
      'PASS',
    ]);
    expect(decided!.bundle.independence).toMatchObject({
      profile: 'council',
      councilSize: 3,
      councilReviews: 3,
      councilAllIndependent: true,
    });
    expect(decided!.bundle.gates).toMatchObject({
      adversarialReviewed: true,
      independent: true,
      claimsSupported: true,
    });
  }, 120_000);

  it('worker messaging delivers between Zone A tasks and enforces 403 ZONE_BLIND_DENIED for Zone B tasks', async () => {
    const P = await setupProject('M2.5 Messaging & Zone B Isolation');
    const wA1 = await enrollModelWorker(P, {
      name: 'msg-worker-1',
      harness: 'anthropic-api',
      modelFamily: 'anthropic',
      defaultModel: 'claude-sonnet-4-6',
    });
    const wA2 = await enrollModelWorker(P, {
      name: 'msg-worker-2',
      harness: 'openai-api',
      modelFamily: 'openai',
      defaultModel: 'gpt-5',
    });
    const wBlind = await enrollModelWorker(P, {
      name: 'msg-blind-reviewer',
      harness: 'gemini-api',
      modelFamily: 'gemini',
      defaultModel: 'gemini-2.5-pro',
    });

    const t1Res = await api.as('alice').post(
      `/api/v1/projects/${P}/tasks`,
      {
        title: 'Execution Task 1',
        kind: 'general',
        input: { goal: 'Produce module A' },
        acceptanceCriteria: ['done'],
        budget: { tokens: 10_000, costMicros: 0 },
        verificationProfile: 'peer_review',
      },
      { 'idempotency-key': newKey() },
    );
    const t2Res = await api.as('alice').post(
      `/api/v1/projects/${P}/tasks`,
      {
        title: 'Execution Task 2',
        kind: 'general',
        input: { goal: 'Consume module A' },
        acceptanceCriteria: ['done'],
        budget: { tokens: 10_000, costMicros: 0 },
        verificationProfile: 'peer_review',
      },
      { 'idempotency-key': newKey() },
    );
    const t1Id = t1Res.json().id as string;
    const t2Id = t2Res.json().id as string;

    await runTick(); // READY -> QUEUED
    const acq1 = (await wA1.client.acquire(60, P))!;
    const acq2 = (await wA2.client.acquire(60, P))!;
    expect(acq1.task.zone).toBe('A_EXECUTION');
    expect(acq2.task.zone).toBe('A_EXECUTION');
    const l1 = {
      projectId: P,
      taskId: acq1.lease.taskId,
      attemptId: acq1.lease.attemptId,
      fencingToken: acq1.lease.fencingToken,
    };
    const l2 = {
      projectId: P,
      taskId: acq2.lease.taskId,
      attemptId: acq2.lease.attemptId,
      fencingToken: acq2.lease.fencingToken,
    };
    await wA1.client.start(l1);
    await wA2.client.start(l2);

    const otherTaskId = acq1.lease.taskId === t1Id ? t2Id : t1Id;
    const sent = await wA1.client.sendMessage(l1, {
      recipientId: `task:${otherTaskId}`,
      type: 'question',
      idempotencyKey: `m25-msg-${randomUUID()}`,
      classification: 'internal',
      payload: { schemaVersion: 1, question: 'Ready for API contract?' },
      artifactRefs: [],
    });
    expect(sent.status).toBe('QUEUED');

    const polled = await wA2.client.pollMessages(l2);
    expect(polled.messages).toHaveLength(1);
    expect(polled.messages[0]).toMatchObject({
      messageId: sent.messageId,
      payload: { schemaVersion: 1, question: 'Ready for API contract?' },
    });

    const acked = await wA2.client.ackMessage(l2, sent.messageId);
    expect(acked).toEqual({ acknowledged: true });
    expect((await wA2.client.pollMessages(l2)).messages).toEqual([]);

    // Now create a standard-profile task and run it into VERIFYING -> Zone B blind task
    const t3Id = (
      await api.as('alice').post(
        `/api/v1/projects/${P}/tasks`,
        {
          title: 'Blind isolation subject',
          kind: 'general',
          input: { goal: 'Produce report' },
          acceptanceCriteria: ['report valid'],
          budget: { tokens: 20_000, costMicros: 0 },
          verificationProfile: 'standard',
        },
        { 'idempotency-key': newKey() },
      )
    ).json().id as string;

    await new SchedulerLoop(api.db.appPool, new TaskEngine(), null).tickOnce();
    // Execute t3 with a separate worker so t3 settles to VERIFYING cleanly
    const wA3 = await enrollModelWorker(P, {
      name: 'msg-worker-3',
      harness: 'ollama',
      authMode: 'local_no_auth',
      modelFamily: 'qwen',
      defaultModel: 'qwen2.5-coder:14b',
    });
    await inScope(api.db.appPool, SEED.users.alice.id, P, async () => undefined);
    // Run only t3 by draining wA1/wA2 (t1 & t2 remain leased to them; t3 is only QUEUED execution task)
    const preRows = await adminQuery<{
      id: string;
      title: string;
      state: string;
      verification_role: string | null;
    }>(
      api.db,
      'SELECT id, title, state, verification_role FROM jinxed.tasks WHERE project_id = $1',
      [P],
    );
    const r3 = await wA3.agent.runOnce();
    expect(r3?.taskId, JSON.stringify({ preRows, r3, t1Id, t2Id, t3Id })).toBe(t3Id);
    expect(r3?.taskState).toBe('VERIFYING');

    await runTick(); // creates blind_reviewer (B_BLIND)
    await runTick(); // promotes blind_reviewer
    const acqBlind = (await wBlind.client.acquire(60, P))!;
    expect(acqBlind.task.zone).toBe('B_BLIND');
    const lBlind = {
      projectId: P,
      taskId: acqBlind.lease.taskId,
      attemptId: acqBlind.lease.attemptId,
      fencingToken: acqBlind.lease.fencingToken,
    };
    await wBlind.client.start(lBlind);

    // Blind task polling -> 403 ZONE_BLIND_DENIED
    await expect(wBlind.client.pollMessages(lBlind)).rejects.toSatisfy(
      (e: unknown) =>
        e instanceof GatewayError && e.status === 403 && e.reason === 'ZONE_BLIND_DENIED',
    );
    // Blind task sending -> 403 ZONE_BLIND_DENIED
    await expect(
      wBlind.client.sendMessage(lBlind, {
        recipientId: `task:${l2.taskId}`,
        type: 'notification',
        idempotencyKey: `m25-blind-${randomUUID()}`,
        classification: 'internal',
        payload: { leak: 'nope' },
        artifactRefs: [],
      }),
    ).rejects.toSatisfy(
      (e: unknown) =>
        e instanceof GatewayError && e.status === 403 && e.reason === 'ZONE_BLIND_DENIED',
    );
    // Sending TO a Zone B blind task -> 403 ZONE_BLIND_DENIED
    await expect(
      wA1.client.sendMessage(l1, {
        recipientId: `task:${lBlind.taskId}`,
        type: 'notification',
        idempotencyKey: `m25-toblind-${randomUUID()}`,
        classification: 'internal',
        payload: { hint: 'forbidden' },
        artifactRefs: [],
      }),
    ).rejects.toSatisfy(
      (e: unknown) =>
        e instanceof GatewayError && e.status === 403 && e.reason === 'ZONE_BLIND_DENIED',
    );
  }, 120_000);
});
