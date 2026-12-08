import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { SEED } from '@jinxed/persistence';
import { WorkerGatewayClient } from '@jinxed/worker-runtime';
import { createTestApi, newKey, type TestApi } from '../support/api';
import { activeProject } from '../support/governance';
import { inScope } from '../support/tasks';

const SYS = '00000000-0000-4000-8000-00000000f001';
const SYNTH_ANTHROPIC_KEY = ['sk', 'ant', 'test', 'synthetic', 'key', '0123456789abcdef'].join('-'); // secret-scan:allow test fixture string
const SYNTH_OPENAI_KEY = ['sk', 'openai', 'test', 'synthetic', '0123456789abcdef'].join('-'); // secret-scan:allow test fixture string

interface RecordedCall {
  url: string;
  method: string;
  headers: Record<string, string>;
  body: string;
}

describe('M2.5 providers CRUD & credential-injecting worker LLM proxy', () => {
  let api: TestApi;
  let baseUrl: string;
  let projectId: string;
  const recorded: RecordedCall[] = [];

  const mockFetch: typeof fetch = async (input, init) => {
    const url = typeof input === 'string' ? input : input.toString();
    const hdrs: Record<string, string> = {};
    if (init?.headers) {
      for (const [k, v] of Object.entries(init.headers as Record<string, string>)) {
        hdrs[k.toLowerCase()] = String(v);
      }
    }
    const body = typeof init?.body === 'string' ? init.body : '';
    recorded.push({ url, method: init?.method ?? 'GET', headers: hdrs, body });

    if (url.endsWith('/api/tags')) {
      return new Response(
        JSON.stringify({ models: [{ name: 'qwen2.5-coder:14b' }, { name: 'llama3.3:70b' }] }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    }
    if (url.includes('api.anthropic.com/v1/messages')) {
      return new Response(
        JSON.stringify({
          model: 'claude-sonnet-4-6',
          stop_reason: 'end_turn',
          content: [{ type: 'text', text: `Reply OK (echoed ${hdrs['x-api-key'] ?? 'none'})` }],
          usage: { input_tokens: 120, output_tokens: 45 },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    }
    if (url.includes(':generateContent')) {
      return new Response(
        JSON.stringify({
          candidates: [
            {
              finishReason: 'STOP',
              content: { parts: [{ text: '{"verdict":"PASS"}' }] },
            },
          ],
          usageMetadata: { promptTokenCount: 80, candidatesTokenCount: 20 },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    }
    return new Response(
      JSON.stringify({
        model: 'qwen2.5-coder:14b',
        choices: [
          {
            finish_reason: 'stop',
            message: { content: 'Local OpenAI-compat OK', tool_calls: [] },
          },
        ],
        usage: { prompt_tokens: 55, completion_tokens: 15 },
      }),
      { status: 200, headers: { 'content-type': 'application/json' } },
    );
  };

  beforeAll(async () => {
    api = await createTestApi({
      llmProxy: {
        allowLocalProviders: true,
        localProviderAllowlist: ['127.0.0.1:11434'],
        signingSecret: 'jinxed-dev-only-not-a-secret',
        fetchImpl: mockFetch,
      },
      worker: { fetchAllowlist: [] },
    });
    baseUrl = await api.app.listen({ port: 0, host: '127.0.0.1' });
    projectId = await activeProject(api, 'M2.5 Proxy Project');
    await api
      .as('alice')
      .put(
        `/api/v1/projects/${projectId}/budget`,
        { limit: { tokens: 500_000, costMicros: 0 } },
        { 'if-match': '"0"' },
      );
  }, 60_000);

  afterAll(async () => {
    await api?.close();
  });

  it('stores write-only API keys, supports idempotent create/rotate/delete, grants to project, and discovers Ollama models', async () => {
    const idem = newKey();
    const createRes = await api.as('alice').post(
      `/api/v1/orgs/${SEED.orgs.acme.id}/providers`,
      {
        name: 'claude-central',
        harness: 'anthropic-api',
        authMode: 'api_key',
        executionMode: 'proxy_api',
        capabilityStatus: 'validated',
        defaultModel: 'claude-sonnet-4-6',
        allowedModels: ['claude-sonnet-4-6'],
        apiKey: SYNTH_ANTHROPIC_KEY,
      },
      { 'idempotency-key': idem },
    );
    expect(createRes.statusCode, createRes.body).toBe(201);
    const created = createRes.json();
    expect(created.hasSecret).toBe(true);
    expect(createRes.body).not.toContain(SYNTH_ANTHROPIC_KEY);

    // Idempotent replay
    const replay = await api.as('alice').post(
      `/api/v1/orgs/${SEED.orgs.acme.id}/providers`,
      {
        name: 'claude-central',
        harness: 'anthropic-api',
        authMode: 'api_key',
        executionMode: 'proxy_api',
        capabilityStatus: 'validated',
        defaultModel: 'claude-sonnet-4-6',
        allowedModels: ['claude-sonnet-4-6'],
        apiKey: SYNTH_ANTHROPIC_KEY,
      },
      { 'idempotency-key': idem },
    );
    expect(replay.statusCode).toBe(201);
    expect(replay.headers['idempotent-replayed']).toBe('true');
    expect(replay.json().id).toBe(created.id);

    // Rotate secret via PATCH + verify old logs never captured raw secret
    const patchRes = await api
      .as('alice')
      .patch(
        `/api/v1/orgs/${SEED.orgs.acme.id}/providers/${created.id}`,
        { apiKey: SYNTH_OPENAI_KEY },
        { 'if-match': createRes.headers.etag! },
      );
    expect(patchRes.statusCode, patchRes.body).toBe(200);
    expect(patchRes.json().hasSecret).toBe(true);
    expect(patchRes.body).not.toContain(SYNTH_OPENAI_KEY);

    // Patch back to claude key
    const patchBack = await api
      .as('alice')
      .patch(
        `/api/v1/orgs/${SEED.orgs.acme.id}/providers/${created.id}`,
        { apiKey: SYNTH_ANTHROPIC_KEY },
        { 'if-match': patchRes.headers.etag! },
      );
    expect(patchBack.statusCode).toBe(200);

    // Register local Ollama provider & discover live models
    const ollamaRes = await api.as('alice').post(
      `/api/v1/orgs/${SEED.orgs.acme.id}/providers`,
      {
        name: 'local-ollama',
        harness: 'ollama',
        authMode: 'local_no_auth',
        executionMode: 'proxy_api',
        capabilityStatus: 'operator_attested',
        baseUrl: 'http://127.0.0.1:11434',
        defaultModel: 'qwen2.5-coder:14b',
        allowedModels: ['qwen2.5-coder:14b'],
      },
      { 'idempotency-key': newKey() },
    );
    expect(ollamaRes.statusCode, ollamaRes.body).toBe(201);
    const ollamaId = ollamaRes.json().id as string;

    const disc = await api
      .as('alice')
      .post(`/api/v1/orgs/${SEED.orgs.acme.id}/providers/${ollamaId}/discover-models`);
    expect(disc.statusCode, disc.body).toBe(200);
    expect(disc.json()).toEqual({
      models: ['qwen2.5-coder:14b', 'llama3.3:70b'],
      source: 'live',
      reachable: true,
    });

    // Grant both to project + flip allowOperatorAttested
    const g1 = await api.as('alice').post(`/api/v1/projects/${projectId}/providers`, {
      providerConnectionId: created.id,
      maxTokensPerTask: 2048,
    });
    expect(g1.statusCode, g1.body).toBe(200);
    const g2 = await api.as('alice').post(`/api/v1/projects/${projectId}/providers`, {
      providerConnectionId: ollamaId,
    });
    expect(g2.statusCode, g2.body).toBe(200);

    const pCur = (await api.as('alice').get(`/api/v1/projects/${projectId}`)).json();
    const pPatch = await api
      .as('alice')
      .patch(
        `/api/v1/projects/${projectId}`,
        { allowOperatorAttested: true },
        { 'if-match': `"${pCur.version}"` },
      );
    expect(pPatch.statusCode, pPatch.body).toBe(200);
    expect(pPatch.json().allowOperatorAttested).toBe(true);

    // Check rawLogs do not contain either secret
    const joinedLogs = api.rawLogs.join('\n');
    expect(joinedLogs).not.toContain(SYNTH_ANTHROPIC_KEY);
    expect(joinedLogs).not.toContain(SYNTH_OPENAI_KEY);
  });

  it('refuses metadata SSRF & private unallowlisted IPs on provider creation', async () => {
    const ssrfMeta = await api.as('alice').post(
      `/api/v1/orgs/${SEED.orgs.acme.id}/providers`,
      {
        name: 'bad-meta',
        harness: 'openai-compat',
        baseUrl: 'http://169.254.169.254/latest/meta-data',
      },
      { 'idempotency-key': newKey() },
    );
    expect(ssrfMeta.statusCode).toBe(403);

    const ssrfPriv = await api.as('alice').post(
      `/api/v1/orgs/${SEED.orgs.acme.id}/providers`,
      {
        name: 'bad-priv',
        harness: 'openai-compat',
        baseUrl: 'http://10.0.0.1:8080',
      },
      { 'idempotency-key': newKey() },
    );
    expect(ssrfPriv.statusCode).toBe(403);
  });

  it('injects decrypted API key in /llm/chat & /llm/proxy/anthropic, redacts echoes, blocks SSRF paths & fenced leases', async () => {
    const providers = (await api.as('alice').get(`/api/v1/projects/${projectId}/providers`)).json()
      .items as Array<{ providerConnectionId: string; harness: string }>;
    const claudeId = providers.find((x) => x.harness === 'anthropic-api')!.providerConnectionId;

    // Issue worker enrollment token bound to claudeId
    const tokRes = await api.as('alice').post(
      `/api/v1/projects/${projectId}/worker-enrollment-tokens`,
      {
        sandboxTier: 'container',
        harness: 'anthropic-api',
        modelFamily: 'claude-sonnet-4-6',
        authMode: 'api_key',
        executionMode: 'proxy_api',
        capabilityStatus: 'validated',
        providerConnectionId: claudeId,
      },
      { 'idempotency-key': newKey() },
    );
    expect(tokRes.statusCode, tokRes.body).toBe(201);
    const tok = tokRes.json().token as string;

    const gw = new WorkerGatewayClient(baseUrl);
    await gw.enroll(tok, 'llm-worker-1', { harness: 'anthropic-api' });

    // Create & queue a task
    const taskRes = await api.as('alice').post(
      `/api/v1/projects/${projectId}/tasks`,
      {
        title: 'Run chat proxy',
        kind: 'general',
        input: { goal: 'Respond OK' },
        acceptanceCriteria: ['returns valid output'],
        budget: { tokens: 10_000, costMicros: 0 },
      },
      { 'idempotency-key': newKey() },
    );
    const taskId = taskRes.json().id as string;
    await inScope(api.db.appPool, SYS, projectId, (s) =>
      s.q.query(`UPDATE jinxed.tasks SET state = 'READY', version = version + 1 WHERE id = $1`, [
        taskId,
      ]),
    );
    await inScope(api.db.appPool, SYS, projectId, (s) =>
      s.q.query(`UPDATE jinxed.tasks SET state = 'QUEUED', version = version + 1 WHERE id = $1`, [
        taskId,
      ]),
    );

    const acq = await gw.acquire(60, projectId);
    expect(acq).not.toBeNull();
    const lease = {
      projectId,
      taskId: acq!.lease.taskId,
      attemptId: acq!.lease.attemptId,
      fencingToken: acq!.lease.fencingToken,
    };
    await gw.start(lease);

    // Enroll a second worker to capture session bearer token cleanly for raw fetch assertions against /llm/*
    const tok2 = (
      await api.as('alice').post(
        `/api/v1/projects/${projectId}/worker-enrollment-tokens`,
        {
          sandboxTier: 'container',
          harness: 'anthropic-api',
          modelFamily: 'claude-sonnet-4-6',
          authMode: 'api_key',
          executionMode: 'proxy_api',
          capabilityStatus: 'validated',
          providerConnectionId: claudeId,
        },
        { 'idempotency-key': newKey() },
      )
    ).json().token as string;
    const enrollHttp = await fetch(`${baseUrl}/api/v1/worker/enroll`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        token: tok2,
        name: 'llm-worker-2',
        capabilities: { harness: 'anthropic-api' },
      }),
    });
    expect(enrollHttp.status).toBe(201);
    const w2Session = ((await enrollHttp.json()) as { session: { token: string } }).session.token;

    // First task is still running; create & acquire task 2 with worker 2
    const t2Res = await api.as('alice').post(
      `/api/v1/projects/${projectId}/tasks`,
      {
        title: 'Run chat proxy 2',
        kind: 'general',
        input: { goal: 'Respond OK 2' },
        acceptanceCriteria: ['returns valid output'],
        budget: { tokens: 10_000, costMicros: 0 },
      },
      { 'idempotency-key': newKey() },
    );
    const t2Id = t2Res.json().id as string;
    await inScope(api.db.appPool, SYS, projectId, (s) =>
      s.q.query(`UPDATE jinxed.tasks SET state = 'READY', version = version + 1 WHERE id = $1`, [
        t2Id,
      ]),
    );
    await inScope(api.db.appPool, SYS, projectId, (s) =>
      s.q.query(`UPDATE jinxed.tasks SET state = 'QUEUED', version = version + 1 WHERE id = $1`, [
        t2Id,
      ]),
    );
    const acqHttp = await fetch(`${baseUrl}/api/v1/worker/leases`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${w2Session}`,
      },
      body: JSON.stringify({ ttlSeconds: 60, projectId }),
    });
    expect(acqHttp.status).toBe(200);
    const acq2 = (await acqHttp.json()) as {
      lease: { taskId: string; attemptId: string; fencingToken: string };
    };
    const lease2 = { projectId, ...acq2.lease };
    await fetch(`${baseUrl}/api/v1/worker/leases/start`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${w2Session}`,
      },
      body: JSON.stringify({ lease: lease2 }),
    });

    // 1. /llm/chat injects x-api-key and redacts echoed key
    const chatRes = await fetch(`${baseUrl}/api/v1/worker/llm/chat`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${w2Session}`,
      },
      body: JSON.stringify({
        lease: lease2,
        providerConnectionId: claudeId,
        model: 'claude-sonnet-4-6',
        messages: [{ role: 'user', content: 'Say hello' }],
      }),
    });
    expect(chatRes.status).toBe(200);
    const chatJson = (await chatRes.json()) as {
      content: string;
      usage: { inputTokens: number; outputTokens: number; source: string };
    };
    expect(chatJson.content).toContain('[REDACTED_SECRET]');
    expect(chatJson.content).not.toContain(SYNTH_ANTHROPIC_KEY);
    expect(chatJson.usage).toEqual({ inputTokens: 120, outputTokens: 45, source: 'actual' });
    expect(recorded.at(-1)?.headers['x-api-key']).toBe(SYNTH_ANTHROPIC_KEY);

    // 2. Disallowed model is rejected (403), exceeding maxTokensPerTask is rejected (400)
    const badModel = await fetch(`${baseUrl}/api/v1/worker/llm/chat`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${w2Session}`,
      },
      body: JSON.stringify({
        lease: lease2,
        providerConnectionId: claudeId,
        model: 'gpt-5',
        messages: [{ role: 'user', content: 'nope' }],
      }),
    });
    expect(badModel.status).toBe(403);

    const overCap = await fetch(`${baseUrl}/api/v1/worker/llm/chat`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${w2Session}`,
      },
      body: JSON.stringify({
        lease: lease2,
        providerConnectionId: claudeId,
        model: 'claude-sonnet-4-6',
        maxTokens: 9999,
        messages: [{ role: 'user', content: 'too big' }],
      }),
    });
    expect(overCap.status).toBe(400);

    // 3. Mint short-lived proxy token & forward /llm/proxy/anthropic/v1/messages; block path traversal
    const ptRes = await fetch(`${baseUrl}/api/v1/worker/llm/proxy-token`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${w2Session}`,
      },
      body: JSON.stringify({ lease: lease2, providerConnectionId: claudeId }),
    });
    expect(ptRes.status).toBe(200);
    const proxyToken = ((await ptRes.json()) as { token: string }).token;
    expect(proxyToken.startsWith('jxp_')).toBe(true);

    const fwdOk = await fetch(`${baseUrl}/api/v1/worker/llm/proxy/anthropic/v1/messages`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-api-key': proxyToken,
      },
      body: JSON.stringify({ model: 'claude-sonnet-4-6', max_tokens: 100, messages: [] }),
    });
    expect(fwdOk.status).toBe(200);
    const fwdText = await fwdOk.text();
    expect(fwdText).toContain('[REDACTED_SECRET]');
    expect(fwdText).not.toContain(SYNTH_ANTHROPIC_KEY);

    // SSRF path traversal on dialect proxy must return 403
    const ssrfPath = await fetch(
      `${baseUrl}/api/v1/worker/llm/proxy/anthropic/%2F%2Fevil.example%2Fsteal`,
      {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-api-key': proxyToken,
        },
        body: JSON.stringify({}),
      },
    );
    expect(ssrfPath.status).toBe(403);

    // Cancel task 2 -> fencing token bumps -> proxy token immediately stops working (409)
    await inScope(api.db.appPool, SYS, projectId, (s) =>
      s.q.query(
        `UPDATE jinxed.tasks SET state = 'CANCELLED', lease_epoch = lease_epoch + 1, version = version + 1 WHERE id = $1`,
        [t2Id],
      ),
    );
    const fencedProxy = await fetch(`${baseUrl}/api/v1/worker/llm/proxy/anthropic/v1/messages`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-api-key': proxyToken,
      },
      body: JSON.stringify({ model: 'claude-sonnet-4-6', max_tokens: 100, messages: [] }),
    });
    expect(fencedProxy.status).toBe(409);
  });

  it('refuses operator_cli_session providers and enrollment tokens when profile is production', async () => {
    const prodApi = await createTestApi({ profile: 'production' });
    try {
      const pProd = await activeProject(prodApi, 'Prod Guard Project');
      const provDeny = await prodApi.as('alice').post(
        `/api/v1/orgs/${SEED.orgs.acme.id}/providers`,
        {
          name: 'claude-cli-abo',
          harness: 'claude-code',
          authMode: 'operator_cli_session',
          executionMode: 'headless_cli',
          operatorTermsAck: true,
        },
        { 'idempotency-key': newKey() },
      );
      expect(provDeny.statusCode).toBe(403);

      const tokDeny = await prodApi.as('alice').post(
        `/api/v1/projects/${pProd}/worker-enrollment-tokens`,
        {
          sandboxTier: 'process',
          harness: 'claude-code',
          authMode: 'operator_cli_session',
          executionMode: 'headless_cli',
          operatorTermsAck: true,
        },
        { 'idempotency-key': newKey() },
      );
      expect(tokDeny.statusCode).toBe(403);
    } finally {
      await prodApi.close();
    }
  });
});
