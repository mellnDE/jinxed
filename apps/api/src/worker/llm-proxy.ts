import { createHmac, timingSafeEqual } from 'node:crypto';
import { lookup as dnsLookup } from 'node:dns/promises';
import { isIP } from 'node:net';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { Type, type Static } from '@sinclair/typebox';
import { JinxedError, type AuthMode, type HarnessName } from '@jinxed/contracts';
import { withScope, type Queryable } from '@jinxed/persistence';
import type { SecretBroker } from '@jinxed/secret-broker';
import type { Logger } from '@jinxed/observability';
import { LeaseRefBody } from '@jinxed/worker-runtime';

const Uuid = Type.String({ format: 'uuid' });
const WORKER_GATEWAY_PRINCIPAL_ID = '00000000-0000-4000-8000-00000000f002';

export interface LlmProxyConfig {
  profile?: 'development' | 'test' | 'production';
  allowLocalProviders: boolean;
  localProviderAllowlist: readonly string[];
  signingSecret: string;
  secrets: SecretBroker;
  fetchImpl?: typeof fetch;
  lookupFn?: (hostname: string) => Promise<Array<{ address: string; family: number }>>;
}

function isIpv4PrivateOrSpecial(ip: string): { isPrivate: boolean; isMetadata: boolean } {
  const parts = ip.split('.').map(Number);
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) {
    return { isPrivate: true, isMetadata: false };
  }
  const [a, b] = parts as [number, number, number, number];
  if (a === 169 && b === 254) return { isPrivate: true, isMetadata: true };
  if (a === 127 || a === 10 || a === 0) return { isPrivate: true, isMetadata: false };
  if (a === 172 && b >= 16 && b <= 31) return { isPrivate: true, isMetadata: false };
  if (a === 192 && b === 168) return { isPrivate: true, isMetadata: false };
  if (a === 100 && b >= 64 && b <= 127) return { isPrivate: true, isMetadata: false };
  return { isPrivate: false, isMetadata: false };
}

function isIpv6PrivateOrSpecial(raw: string): { isPrivate: boolean; isMetadata: boolean } {
  const lower = raw.toLowerCase();
  if (lower === '::1' || lower === '::') return { isPrivate: true, isMetadata: false };
  if (lower.startsWith('fe80:')) return { isPrivate: true, isMetadata: true };
  if (lower.startsWith('fc') || lower.startsWith('fd'))
    return { isPrivate: true, isMetadata: false };
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(lower);
  if (mapped) return isIpv4PrivateOrSpecial(mapped[1]!);
  return { isPrivate: false, isMetadata: false };
}

function classifyIp(address: string): { isPrivate: boolean; isMetadata: boolean } {
  const v = isIP(address);
  if (v === 4) return isIpv4PrivateOrSpecial(address);
  if (v === 6) return isIpv6PrivateOrSpecial(address);
  return { isPrivate: true, isMetadata: false };
}

export async function assertSafeUpstreamUrl(
  rawUrl: string,
  opts: {
    harness: string;
    allowLocalProviders: boolean;
    localProviderAllowlist: readonly string[];
    requireHttpsForPublic?: boolean;
    lookupFn?: (hostname: string) => Promise<Array<{ address: string; family: number }>>;
  },
): Promise<URL> {
  let u: URL;
  try {
    u = new URL(rawUrl);
  } catch {
    throw new JinxedError('VALIDATION_ERROR', 'invalid upstream provider base URL');
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') {
    throw new JinxedError('VALIDATION_ERROR', 'provider base URL must use http or https');
  }
  if (u.username || u.password) {
    throw new JinxedError('VALIDATION_ERROR', 'provider base URL must not embed credentials');
  }
  const hostname = u.hostname.replace(/^\[|\]$/g, '').toLowerCase();
  const effectivePort = u.port || (u.protocol === 'https:' ? '443' : '80');
  const hostPort = `${hostname}:${effectivePort}`;
  const isLocalCapableHarness =
    opts.harness === 'ollama' || opts.harness === 'vllm' || opts.harness === 'openai-compat';
  const allowlistedLocal =
    opts.allowLocalProviders &&
    isLocalCapableHarness &&
    opts.localProviderAllowlist.some((entry) => {
      const e = entry.toLowerCase();
      return e === hostPort || e === hostname;
    });

  const ipCheck = isIP(hostname) ? [hostname] : null;
  const resolved = ipCheck
    ? ipCheck
    : await (async () => {
        if (
          allowlistedLocal &&
          (hostname === 'localhost' || hostname === '127.0.0.1' || hostname === '::1')
        ) {
          return ['127.0.0.1'];
        }
        try {
          const fn = opts.lookupFn ?? ((h: string) => dnsLookup(h, { all: true }));
          const recs = await fn(hostname);
          return recs.map((r) => r.address);
        } catch {
          throw new JinxedError(
            'DEPENDENCY_UNAVAILABLE',
            'upstream provider host could not be resolved',
          );
        }
      })();
  if (resolved.length === 0) {
    throw new JinxedError('DEPENDENCY_UNAVAILABLE', 'upstream provider host resolved no addresses');
  }
  for (const addr of resolved) {
    const cls = classifyIp(addr);
    if (cls.isMetadata) {
      throw new JinxedError('FORBIDDEN', 'upstream metadata address is forbidden', {
        reason: 'SSRF_METADATA_BLOCKED',
      });
    }
    if (cls.isPrivate && !allowlistedLocal) {
      throw new JinxedError(
        'FORBIDDEN',
        'upstream private/loopback provider URL is not allowlisted',
        {
          reason: 'SSRF_PRIVATE_BLOCKED',
        },
      );
    }
  }
  if (opts.requireHttpsForPublic && u.protocol !== 'https:' && !allowlistedLocal) {
    throw new JinxedError('VALIDATION_ERROR', 'public provider base URL must use https://');
  }
  return u;
}

export function defaultUpstreamUrl(harness: string): string | null {
  switch (harness) {
    case 'anthropic-api':
      return 'https://api.anthropic.com';
    case 'openai-api':
      return 'https://api.openai.com';
    case 'gemini-api':
      return 'https://generativelanguage.googleapis.com';
    case 'ollama':
      return 'http://127.0.0.1:11434';
    case 'vllm':
      return 'http://127.0.0.1:8000';
    default:
      return null;
  }
}

function redactSecret(text: string, secret: string | null): string {
  if (!secret || secret.length < 6) return text;
  return text.split(secret).join('[REDACTED_SECRET]');
}

interface ConnectionGrantRow {
  o_id: string;
  o_harness: HarnessName;
  o_auth_mode: AuthMode;
  o_execution_mode: string;
  o_capability_status: string;
  o_base_url: string | null;
  o_secret_ref: string | null;
  o_default_model: string | null;
  o_conn_allowed_models: string[];
  o_grant_allowed_models: string[] | null;
  o_max_tokens_per_task: string | null;
  o_enabled: boolean;
}

function resolveAllowedModel(conn: ConnectionGrantRow, requestedModel?: string | null): string {
  const effectiveAllowlist =
    conn.o_grant_allowed_models && conn.o_grant_allowed_models.length > 0
      ? conn.o_grant_allowed_models
      : conn.o_conn_allowed_models;
  const model = requestedModel?.trim() || conn.o_default_model || effectiveAllowlist[0] || '';
  if (!model) {
    throw new JinxedError('VALIDATION_ERROR', 'no model configured or requested for provider');
  }
  if (effectiveAllowlist.length > 0 && !effectiveAllowlist.includes(model)) {
    throw new JinxedError('FORBIDDEN', `model "${model}" is not permitted for this project`, {
      reason: 'MODEL_NOT_ALLOWED',
    });
  }
  return model;
}

const ChatMessage = Type.Object({
  role: Type.Union([
    Type.Literal('system'),
    Type.Literal('user'),
    Type.Literal('assistant'),
    Type.Literal('tool'),
  ]),
  content: Type.String({ maxLength: 200_000 }),
  toolCallId: Type.Optional(Type.String({ maxLength: 120 })),
  name: Type.Optional(Type.String({ maxLength: 80 })),
});

const ToolDef = Type.Object({
  name: Type.String({ minLength: 1, maxLength: 80 }),
  description: Type.String({ maxLength: 1000 }),
  inputSchema: Type.Record(Type.String(), Type.Unknown()),
});

export const LlmChatBody = Type.Object(
  {
    lease: LeaseRefBody,
    providerConnectionId: Uuid,
    model: Type.Optional(Type.String({ minLength: 1, maxLength: 120 })),
    messages: Type.Array(ChatMessage, { minItems: 1, maxItems: 100 }),
    tools: Type.Optional(Type.Array(ToolDef, { maxItems: 32 })),
    maxTokens: Type.Optional(Type.Integer({ minimum: 1, maximum: 65_536 })),
    temperature: Type.Optional(Type.Number({ minimum: 0, maximum: 2 })),
    jsonSchema: Type.Optional(Type.Record(Type.String(), Type.Unknown())),
  },
  { additionalProperties: false },
);
export type LlmChatBody = Static<typeof LlmChatBody>;

export const LlmChatResponse = Type.Object({
  content: Type.String(),
  toolCalls: Type.Array(
    Type.Object({
      id: Type.String(),
      name: Type.String(),
      arguments: Type.Record(Type.String(), Type.Unknown()),
    }),
  ),
  usage: Type.Object({
    inputTokens: Type.Union([Type.Integer({ minimum: 0 }), Type.Null()]),
    outputTokens: Type.Union([Type.Integer({ minimum: 0 }), Type.Null()]),
    source: Type.Union([Type.Literal('actual'), Type.Literal('unknown')]),
  }),
  model: Type.String(),
  finishReason: Type.String(),
});

export const ProxyTokenBody = Type.Object(
  {
    lease: LeaseRefBody,
    providerConnectionId: Uuid,
    ttlSeconds: Type.Optional(Type.Integer({ minimum: 30, maximum: 1800 })),
  },
  { additionalProperties: false },
);

interface ProxyClaims {
  v: 1;
  wid: string;
  org: string;
  pid: string;
  tid: string;
  aid: string;
  ft: string;
  cid: string;
  exp: number;
}

function signProxyToken(claims: ProxyClaims, secret: string): string {
  const payload = Buffer.from(JSON.stringify(claims), 'utf8').toString('base64url');
  const sig = createHmac('sha256', secret).update(payload).digest('base64url');
  return `jxp_${payload}.${sig}`;
}

export function verifyProxyToken(raw: string, secret: string): ProxyClaims | null {
  if (!raw.startsWith('jxp_')) return null;
  const rest = raw.slice(4);
  const dot = rest.indexOf('.');
  if (dot <= 0) return null;
  const payload = rest.slice(0, dot);
  const sig = rest.slice(dot + 1);
  const expected = createHmac('sha256', secret).update(payload).digest('base64url');
  const a = Buffer.from(sig, 'utf8');
  const b = Buffer.from(expected, 'utf8');
  if (a.length !== b.length || !timingSafeEqual(a, b)) return null;
  try {
    const parsed = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')) as ProxyClaims;
    if (
      parsed.v !== 1 ||
      typeof parsed.exp !== 'number' ||
      parsed.exp <= Math.floor(Date.now() / 1000)
    ) {
      return null;
    }
    return parsed;
  } catch {
    return null;
  }
}

async function resolveProviderMaterial(
  cfg: LlmProxyConfig,
  conn: ConnectionGrantRow,
  scope: { organizationId: string; projectId: string; principalId: string },
): Promise<string | null> {
  if (conn.o_auth_mode === 'local_no_auth') return null;
  if (!conn.o_secret_ref) {
    throw new JinxedError('FORBIDDEN', 'provider connection has no credential configured', {
      reason: 'PROVIDER_SECRET_MISSING',
    });
  }
  const h = await cfg.secrets.resolve(conn.o_secret_ref, 'llm.proxy', scope);
  return h.use('llm.proxy', (val) => val);
}

interface ChatOutput {
  content: string;
  toolCalls: Array<{ id: string; name: string; arguments: Record<string, unknown> }>;
  usage: { inputTokens: number | null; outputTokens: number | null; source: 'actual' | 'unknown' };
  model: string;
  finishReason: string;
}

async function callUpstreamChat(opts: {
  fetchFn: typeof fetch;
  harness: string;
  upstreamBase: URL;
  apiKey: string | null;
  model: string;
  body: LlmChatBody;
}): Promise<ChatOutput> {
  const { harness, upstreamBase, apiKey, model, body } = opts;
  const systemMsg = body.messages
    .filter((m) => m.role === 'system')
    .map((m) => m.content)
    .join('\n\n');
  const nonSystem = body.messages.filter((m) => m.role !== 'system');

  if (harness === 'anthropic-api') {
    const url = new URL('/v1/messages', upstreamBase).toString();
    const headers: Record<string, string> = {
      'content-type': 'application/json',
      'anthropic-version': '2023-06-01',
    };
    if (apiKey) headers['x-api-key'] = apiKey;
    const payload = {
      model,
      max_tokens: body.maxTokens ?? 4096,
      ...(systemMsg ? { system: systemMsg } : {}),
      ...(body.temperature !== undefined ? { temperature: body.temperature } : {}),
      ...(body.tools && body.tools.length > 0
        ? {
            tools: body.tools.map((t) => ({
              name: t.name,
              description: t.description,
              input_schema: t.inputSchema,
            })),
          }
        : {}),
      messages: nonSystem.map((m) => ({
        role: m.role === 'assistant' ? 'assistant' : 'user',
        content:
          m.role === 'tool' ? `[tool:${m.name ?? m.toolCallId ?? 'tool'}] ${m.content}` : m.content,
      })),
    };
    const r = await opts.fetchFn(url, {
      method: 'POST',
      headers,
      body: JSON.stringify(payload),
      redirect: 'error',
    });
    const text = redactSecret(await r.text(), apiKey);
    if (!r.ok) {
      throw new JinxedError(
        'DEPENDENCY_UNAVAILABLE',
        `upstream provider error (${r.status}): ${text.slice(0, 300)}`,
      );
    }
    const json = JSON.parse(text) as {
      content?: Array<{
        type: string;
        text?: string;
        id?: string;
        name?: string;
        input?: Record<string, unknown>;
      }>;
      usage?: { input_tokens?: number; output_tokens?: number };
      stop_reason?: string;
      model?: string;
    };
    const blocks = json.content ?? [];
    const contentText = blocks
      .filter((b) => b.type === 'text' && typeof b.text === 'string')
      .map((b) => redactSecret(b.text!, apiKey))
      .join('\n');
    const toolCalls = blocks
      .filter((b) => b.type === 'tool_use' && b.name)
      .map((b, i) => ({
        id: b.id ?? `call_${i}`,
        name: b.name!,
        arguments: b.input ?? {},
      }));
    const inTok = typeof json.usage?.input_tokens === 'number' ? json.usage.input_tokens : null;
    const outTok = typeof json.usage?.output_tokens === 'number' ? json.usage.output_tokens : null;
    return {
      content: contentText,
      toolCalls,
      usage: {
        inputTokens: inTok,
        outputTokens: outTok,
        source: inTok !== null || outTok !== null ? 'actual' : 'unknown',
      },
      model: json.model ?? model,
      finishReason: json.stop_reason ?? 'stop',
    };
  }

  if (harness === 'gemini-api') {
    const endpoint = new URL(
      `/v1beta/models/${encodeURIComponent(model)}:generateContent`,
      upstreamBase,
    );
    const headers: Record<string, string> = { 'content-type': 'application/json' };
    if (apiKey) headers['x-goog-api-key'] = apiKey;
    const payload = {
      ...(systemMsg ? { systemInstruction: { parts: [{ text: systemMsg }] } } : {}),
      contents: nonSystem.map((m) => ({
        role: m.role === 'assistant' ? 'model' : 'user',
        parts: [
          { text: m.role === 'tool' ? `[tool:${m.name ?? 'tool'}] ${m.content}` : m.content },
        ],
      })),
      ...(body.tools && body.tools.length > 0
        ? {
            tools: [
              {
                functionDeclarations: body.tools.map((t) => ({
                  name: t.name,
                  description: t.description,
                  parameters: t.inputSchema,
                })),
              },
            ],
          }
        : {}),
      generationConfig: {
        ...(body.maxTokens ? { maxOutputTokens: body.maxTokens } : {}),
        ...(body.temperature !== undefined ? { temperature: body.temperature } : {}),
      },
    };
    const r = await opts.fetchFn(endpoint.toString(), {
      method: 'POST',
      headers,
      body: JSON.stringify(payload),
      redirect: 'error',
    });
    const text = redactSecret(await r.text(), apiKey);
    if (!r.ok) {
      throw new JinxedError(
        'DEPENDENCY_UNAVAILABLE',
        `upstream provider error (${r.status}): ${text.slice(0, 300)}`,
      );
    }
    const json = JSON.parse(text) as {
      candidates?: Array<{
        content?: {
          parts?: Array<{
            text?: string;
            functionCall?: { name?: string; args?: Record<string, unknown> };
          }>;
        };
        finishReason?: string;
      }>;
      usageMetadata?: { promptTokenCount?: number; candidatesTokenCount?: number };
    };
    const parts = json.candidates?.[0]?.content?.parts ?? [];
    const contentText = parts
      .filter((p) => typeof p.text === 'string')
      .map((p) => redactSecret(p.text!, apiKey))
      .join('\n');
    const toolCalls = parts
      .filter((p) => p.functionCall?.name)
      .map((p, i) => ({
        id: `call_${i}`,
        name: p.functionCall!.name!,
        arguments: p.functionCall!.args ?? {},
      }));
    const inTok =
      typeof json.usageMetadata?.promptTokenCount === 'number'
        ? json.usageMetadata.promptTokenCount
        : null;
    const outTok =
      typeof json.usageMetadata?.candidatesTokenCount === 'number'
        ? json.usageMetadata.candidatesTokenCount
        : null;
    return {
      content: contentText,
      toolCalls,
      usage: {
        inputTokens: inTok,
        outputTokens: outTok,
        source: inTok !== null || outTok !== null ? 'actual' : 'unknown',
      },
      model,
      finishReason: json.candidates?.[0]?.finishReason ?? 'STOP',
    };
  }

  // OpenAI-compatible protocol (`openai-api`, `ollama`, `vllm`, `openai-compat`)
  const url = new URL('/v1/chat/completions', upstreamBase).toString();
  const headers: Record<string, string> = { 'content-type': 'application/json' };
  if (apiKey) headers.authorization = `Bearer ${apiKey}`;
  const payload = {
    model,
    messages: body.messages.map((m) =>
      m.role === 'tool'
        ? { role: 'tool', content: m.content, tool_call_id: m.toolCallId ?? 'call_0' }
        : { role: m.role, content: m.content },
    ),
    ...(body.maxTokens ? { max_tokens: body.maxTokens } : {}),
    ...(body.temperature !== undefined ? { temperature: body.temperature } : {}),
    ...(body.tools && body.tools.length > 0
      ? {
          tools: body.tools.map((t) => ({
            type: 'function',
            function: { name: t.name, description: t.description, parameters: t.inputSchema },
          })),
        }
      : {}),
    ...(body.jsonSchema
      ? {
          response_format: {
            type: 'json_schema',
            json_schema: { name: 'jinxed_output', schema: body.jsonSchema, strict: false },
          },
        }
      : {}),
  };
  const r = await opts.fetchFn(url, {
    method: 'POST',
    headers,
    body: JSON.stringify(payload),
    redirect: 'error',
  });
  const text = redactSecret(await r.text(), apiKey);
  if (!r.ok) {
    throw new JinxedError(
      'DEPENDENCY_UNAVAILABLE',
      `upstream provider error (${r.status}): ${text.slice(0, 300)}`,
    );
  }
  const json = JSON.parse(text) as {
    model?: string;
    choices?: Array<{
      finish_reason?: string;
      message?: {
        content?: string | null;
        tool_calls?: Array<{ id?: string; function?: { name?: string; arguments?: string } }>;
      };
    }>;
    usage?: { prompt_tokens?: number; completion_tokens?: number };
  };
  const choice = json.choices?.[0];
  const toolCalls = (choice?.message?.tool_calls ?? []).map((tc, i) => {
    let parsedArgs: Record<string, unknown> = {};
    if (tc.function?.arguments) {
      try {
        parsedArgs = JSON.parse(redactSecret(tc.function.arguments, apiKey)) as Record<
          string,
          unknown
        >;
      } catch {
        parsedArgs = {};
      }
    }
    return {
      id: tc.id ?? `call_${i}`,
      name: tc.function?.name ?? 'unknown',
      arguments: parsedArgs,
    };
  });
  const inTok = typeof json.usage?.prompt_tokens === 'number' ? json.usage.prompt_tokens : null;
  const outTok =
    typeof json.usage?.completion_tokens === 'number' ? json.usage.completion_tokens : null;
  return {
    content: redactSecret(choice?.message?.content ?? '', apiKey),
    toolCalls,
    usage: {
      inputTokens: inTok,
      outputTokens: outTok,
      source: inTok !== null || outTok !== null ? 'actual' : 'unknown',
    },
    model: json.model ?? model,
    finishReason: choice?.finish_reason ?? 'stop',
  };
}

export function registerWorkerLlmProxy(
  app: FastifyInstance,
  deps: {
    pool: {
      connect: () => unknown;
    };
    logger: Logger;
    cfg: LlmProxyConfig;
    assertActiveLeaseAndFetchConn: (
      req: FastifyRequest,
      lease: LeaseRefBody,
      action: string,
      connectionId: string,
    ) => Promise<{
      organizationId: string;
      projectId: string;
      workerId: string;
      principalId: string;
      conn: ConnectionGrantRow | null;
    }>;
  },
): void {
  const fetchFn = deps.cfg.fetchImpl ?? globalThis.fetch;

  app.post<{ Body: LlmChatBody }>(
    '/llm/chat',
    {
      schema: {
        tags: ['worker'],
        summary: 'Credential-injecting LLM inference proxy for workers holding an active lease.',
        security: [{ workerSession: [] }],
        body: LlmChatBody,
        response: { 200: LlmChatResponse },
      },
    },
    async (req) => {
      const ctx = await deps.assertActiveLeaseAndFetchConn(
        req,
        req.body.lease,
        'worker.llm.chat',
        req.body.providerConnectionId,
      );
      if (!ctx.conn || !ctx.conn.o_enabled) {
        throw new JinxedError('FORBIDDEN', 'provider connection is disabled or not granted', {
          reason: 'PROVIDER_NOT_GRANTED',
        });
      }
      const model = resolveAllowedModel(ctx.conn, req.body.model);
      const tokenCap =
        ctx.conn.o_max_tokens_per_task !== null ? Number(ctx.conn.o_max_tokens_per_task) : null;
      if (tokenCap !== null && req.body.maxTokens !== undefined && req.body.maxTokens > tokenCap) {
        throw new JinxedError(
          'VALIDATION_ERROR',
          `requested maxTokens (${req.body.maxTokens}) exceeds project grant limit (${tokenCap})`,
        );
      }
      const boundedBody: LlmChatBody =
        tokenCap !== null && req.body.maxTokens === undefined
          ? { ...req.body, maxTokens: Math.min(4096, tokenCap) }
          : req.body;
      const rawBase = ctx.conn.o_base_url ?? defaultUpstreamUrl(ctx.conn.o_harness);
      if (!rawBase) {
        throw new JinxedError(
          'VALIDATION_ERROR',
          `provider harness ${ctx.conn.o_harness} has no upstream URL`,
        );
      }
      const upstreamBase = await assertSafeUpstreamUrl(rawBase, {
        harness: ctx.conn.o_harness,
        allowLocalProviders: deps.cfg.allowLocalProviders,
        localProviderAllowlist: deps.cfg.localProviderAllowlist,
        requireHttpsForPublic: deps.cfg.profile === 'production',
        ...(deps.cfg.lookupFn ? { lookupFn: deps.cfg.lookupFn } : {}),
      });
      const secretMaterial = await resolveProviderMaterial(deps.cfg, ctx.conn, {
        organizationId: ctx.organizationId,
        projectId: ctx.projectId,
        principalId: ctx.principalId,
      });
      const out = await callUpstreamChat({
        fetchFn,
        harness: ctx.conn.o_harness,
        upstreamBase,
        apiKey: secretMaterial,
        model,
        body: boundedBody,
      });
      deps.logger.info('worker.llm.chat', {
        organizationId: ctx.organizationId,
        projectId: ctx.projectId,
        workerId: ctx.workerId,
        taskId: req.body.lease.taskId,
        attemptId: req.body.lease.attemptId,
        harness: ctx.conn.o_harness,
        model: out.model,
        inputTokens: out.usage.inputTokens,
        outputTokens: out.usage.outputTokens,
        usageSource: out.usage.source,
      });
      return out;
    },
  );

  app.post<{ Body: Static<typeof ProxyTokenBody> }>(
    '/llm/proxy-token',
    {
      schema: {
        tags: ['worker'],
        summary: 'Mint a short-lived lease-bound token for native CLI API-key proxy calls.',
        security: [{ workerSession: [] }],
        body: ProxyTokenBody,
        response: {
          200: Type.Object({ token: Type.String(), expiresAt: Type.String() }),
        },
      },
    },
    async (req) => {
      const ctx = await deps.assertActiveLeaseAndFetchConn(
        req,
        req.body.lease,
        'worker.llm.proxy_token',
        req.body.providerConnectionId,
      );
      if (!ctx.conn || !ctx.conn.o_enabled) {
        throw new JinxedError('FORBIDDEN', 'provider connection is disabled or not granted', {
          reason: 'PROVIDER_NOT_GRANTED',
        });
      }
      const ttl = req.body.ttlSeconds ?? 300;
      const exp = Math.floor(Date.now() / 1000) + ttl;
      const token = signProxyToken(
        {
          v: 1,
          wid: ctx.workerId,
          org: ctx.organizationId,
          pid: ctx.projectId,
          tid: req.body.lease.taskId,
          aid: req.body.lease.attemptId,
          ft: req.body.lease.fencingToken,
          cid: req.body.providerConnectionId,
          exp,
        },
        deps.cfg.signingSecret,
      );
      return { token, expiresAt: new Date(exp * 1000).toISOString() };
    },
  );

  const DIALECT_PATH_RE: Record<'anthropic' | 'openai' | 'gemini', RegExp> = {
    anthropic: /^v1\/(messages|complete|models)(\/[A-Za-z0-9._:-]+)?$/,
    openai:
      /^v1\/(chat\/completions|responses|completions|embeddings|models)(\/[A-Za-z0-9._:-]+)?$/,
    gemini: /^v1beta\/models\/[A-Za-z0-9._:-]+:(generateContent|streamGenerateContent)$/,
  };

  app.post<{ Params: { dialect: string; '*': string }; Body: Record<string, unknown> }>(
    '/llm/proxy/:dialect/*',
    async (req, reply) => {
      const dialect = req.params.dialect;
      if (dialect !== 'anthropic' && dialect !== 'openai' && dialect !== 'gemini') {
        throw new JinxedError('NOT_FOUND', 'unsupported proxy dialect');
      }
      const rawSub = req.params['*'] ?? '';
      if (
        rawSub.startsWith('/') ||
        rawSub.includes('..') ||
        rawSub.includes('\\') ||
        /\s/.test(rawSub) ||
        !DIALECT_PATH_RE[dialect].test(rawSub)
      ) {
        throw new JinxedError('FORBIDDEN', 'disallowed upstream proxy path', {
          reason: 'SSRF_PATH_BLOCKED',
        });
      }
      const rawAuth =
        (typeof req.headers.authorization === 'string' &&
          /^Bearer (\S+)$/.exec(req.headers.authorization)?.[1]) ||
        (typeof req.headers['x-api-key'] === 'string' ? req.headers['x-api-key'] : null) ||
        (typeof (req.query as Record<string, unknown>)?.key === 'string'
          ? String((req.query as Record<string, unknown>).key)
          : null);
      if (!rawAuth) {
        throw new JinxedError('UNAUTHENTICATED', 'proxy token required');
      }
      const claims = verifyProxyToken(rawAuth, deps.cfg.signingSecret);
      if (!claims) {
        throw new JinxedError('UNAUTHENTICATED', 'invalid or expired proxy token');
      }
      const row = await withScope(
        deps.pool as never,
        {
          principalId: WORKER_GATEWAY_PRINCIPAL_ID,
          organizationId: claims.org,
          projectIds: [claims.pid],
        },
        async (q: Queryable) => {
          const chk = await q.query<{ ok: boolean }>(
            'SELECT jinxed.worker_proxy_lease_check($1, $2, $3, $4, $5, $6::bigint) AS ok',
            [claims.org, claims.pid, claims.wid, claims.tid, claims.aid, claims.ft],
          );
          if (!chk.rows[0]?.ok) return null;
          const conn = await q.query<ConnectionGrantRow>(
            'SELECT * FROM jinxed.worker_provider_connection_get($1, $2, $3)',
            [claims.org, claims.pid, claims.cid],
          );
          return conn.rows[0] ?? null;
        },
      );
      if (!row || !row.o_enabled) {
        throw new JinxedError('CONFLICT', 'proxy lease fenced or provider connection disabled', {
          reason: 'LEASE_STALE',
        });
      }
      const rawBase = row.o_base_url ?? defaultUpstreamUrl(row.o_harness);
      if (!rawBase) {
        throw new JinxedError('VALIDATION_ERROR', 'provider connection has no base URL');
      }
      const upstreamBase = await assertSafeUpstreamUrl(rawBase, {
        harness: row.o_harness,
        allowLocalProviders: deps.cfg.allowLocalProviders,
        localProviderAllowlist: deps.cfg.localProviderAllowlist,
        requireHttpsForPublic: deps.cfg.profile === 'production',
        ...(deps.cfg.lookupFn ? { lookupFn: deps.cfg.lookupFn } : {}),
      });
      const bodyObj = (req.body && typeof req.body === 'object' ? req.body : {}) as Record<
        string,
        unknown
      >;
      const reqModel = typeof bodyObj.model === 'string' ? bodyObj.model : null;
      if (reqModel) resolveAllowedModel(row, reqModel);
      const apiKey = await resolveProviderMaterial(deps.cfg, row, {
        organizationId: claims.org,
        projectId: claims.pid,
        principalId: WORKER_GATEWAY_PRINCIPAL_ID,
      });
      const targetUrl = new URL(`/${rawSub}`, upstreamBase);
      if (targetUrl.origin !== upstreamBase.origin) {
        throw new JinxedError('FORBIDDEN', 'upstream origin mismatch', {
          reason: 'SSRF_ORIGIN_MISMATCH',
        });
      }
      const fwdHeaders: Record<string, string> = { 'content-type': 'application/json' };
      if (dialect === 'anthropic') {
        if (apiKey) fwdHeaders['x-api-key'] = apiKey;
        fwdHeaders['anthropic-version'] =
          typeof req.headers['anthropic-version'] === 'string'
            ? req.headers['anthropic-version']
            : '2023-06-01';
      } else if (dialect === 'openai') {
        if (apiKey) fwdHeaders.authorization = `Bearer ${apiKey}`;
      } else if (dialect === 'gemini') {
        if (apiKey) fwdHeaders['x-goog-api-key'] = apiKey;
      }
      const upstreamRes = await fetchFn(targetUrl.toString(), {
        method: 'POST',
        headers: fwdHeaders,
        body: JSON.stringify(bodyObj),
        redirect: 'error',
      });
      const respText = redactSecret(await upstreamRes.text(), apiKey);
      deps.logger.info('worker.llm.proxy', {
        organizationId: claims.org,
        projectId: claims.pid,
        workerId: claims.wid,
        taskId: claims.tid,
        attemptId: claims.aid,
        dialect,
        model: reqModel,
        statusCode: upstreamRes.status,
      });
      return reply
        .code(upstreamRes.status)
        .header('content-type', upstreamRes.headers.get('content-type') ?? 'application/json')
        .send(respText);
    },
  );
}
