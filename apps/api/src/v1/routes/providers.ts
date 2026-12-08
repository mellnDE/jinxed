import type { FastifyInstance } from 'fastify';
import { Type, type Static } from '@sinclair/typebox';
import {
  AUTH_MODES,
  CAPABILITY_STATUSES,
  EXECUTION_MODES,
  HARNESS_NAMES,
  JinxedError,
  ProviderConnectionSummary,
  type AuthMode,
  type CapabilityStatus,
  type ExecutionMode,
  type HarnessName,
} from '@jinxed/contracts';
import { isWritableSecretBroker } from '@jinxed/secret-broker';
import { withScope } from '@jinxed/persistence';
import type { ApiContext } from '../context';
import {
  check,
  inProject,
  orgScope,
  recordOrgMutation,
  recordProjectMutation,
  withIdempotencyRetry,
  idempotent,
} from '../access';
import { notFound } from '../errors';
import { etag, iso, requireIfMatch, requirePrincipal } from '../http';
import {
  OrgIdParams,
  ProjectIdParams,
  Uuid,
  idempotencyHeader,
  updateHeaders,
  withErrors,
} from '../schemas';
import { assertSafeUpstreamUrl, defaultUpstreamUrl } from '../../worker/llm-proxy';

const ProviderParams = Type.Object({ orgId: Uuid, providerId: Uuid });
const ProjectProviderParams = Type.Object({ projectId: Uuid, providerId: Uuid });

const CreateProviderBody = Type.Object(
  {
    name: Type.String({ pattern: '^[a-z0-9][a-z0-9._-]{0,78}$' }),
    harness: Type.Union(HARNESS_NAMES.map((h) => Type.Literal(h))),
    authMode: Type.Optional(Type.Union(AUTH_MODES.map((m) => Type.Literal(m)))),
    executionMode: Type.Optional(Type.Union(EXECUTION_MODES.map((m) => Type.Literal(m)))),
    capabilityStatus: Type.Optional(Type.Union(CAPABILITY_STATUSES.map((c) => Type.Literal(c)))),
    baseUrl: Type.Optional(
      Type.Union([Type.String({ minLength: 8, maxLength: 500 }), Type.Null()]),
    ),
    apiKey: Type.Optional(Type.Union([Type.String({ minLength: 1, maxLength: 500 }), Type.Null()])),
    defaultModel: Type.Optional(
      Type.Union([Type.String({ minLength: 1, maxLength: 120 }), Type.Null()]),
    ),
    allowedModels: Type.Optional(
      Type.Array(Type.String({ minLength: 1, maxLength: 120 }), { maxItems: 100 }),
    ),
    region: Type.Optional(
      Type.Union([Type.String({ pattern: '^[a-z0-9][a-z0-9._-]{0,62}$' }), Type.Null()]),
    ),
    enabled: Type.Optional(Type.Boolean()),
    operatorTermsAck: Type.Optional(Type.Boolean()),
  },
  { additionalProperties: false },
);
type CreateProviderBody = Static<typeof CreateProviderBody>;

const PatchProviderBody = Type.Object(
  {
    enabled: Type.Optional(Type.Boolean()),
    capabilityStatus: Type.Optional(Type.Union(CAPABILITY_STATUSES.map((c) => Type.Literal(c)))),
    baseUrl: Type.Optional(
      Type.Union([Type.String({ minLength: 8, maxLength: 500 }), Type.Null()]),
    ),
    apiKey: Type.Optional(Type.Union([Type.String({ minLength: 1, maxLength: 500 }), Type.Null()])),
    defaultModel: Type.Optional(
      Type.Union([Type.String({ minLength: 1, maxLength: 120 }), Type.Null()]),
    ),
    allowedModels: Type.Optional(
      Type.Array(Type.String({ minLength: 1, maxLength: 120 }), { maxItems: 100 }),
    ),
    region: Type.Optional(
      Type.Union([Type.String({ pattern: '^[a-z0-9][a-z0-9._-]{0,62}$' }), Type.Null()]),
    ),
    operatorTermsAck: Type.Optional(Type.Boolean()),
  },
  { additionalProperties: false, minProperties: 1 },
);
type PatchProviderBody = Static<typeof PatchProviderBody>;

const GrantProviderBody = Type.Object(
  {
    providerConnectionId: Uuid,
    allowedModels: Type.Optional(
      Type.Union([Type.Array(Type.String({ maxLength: 120 }), { maxItems: 100 }), Type.Null()]),
    ),
    maxTokensPerTask: Type.Optional(Type.Union([Type.Integer({ minimum: 1 }), Type.Null()])),
    enabled: Type.Optional(Type.Boolean()),
  },
  { additionalProperties: false },
);

const ProjectProviderGrantView = Type.Object({
  id: Uuid,
  organizationId: Uuid,
  projectId: Uuid,
  providerConnectionId: Uuid,
  name: Type.String(),
  harness: Type.String(),
  authMode: Type.String(),
  executionMode: Type.String(),
  capabilityStatus: Type.String(),
  baseUrl: Type.Union([Type.String(), Type.Null()]),
  defaultModel: Type.Union([Type.String(), Type.Null()]),
  allowedModels: Type.Union([Type.Array(Type.String()), Type.Null()]),
  maxTokensPerTask: Type.Union([Type.Integer(), Type.Null()]),
  enabled: Type.Boolean(),
  hasSecret: Type.Boolean(),
  createdAt: Type.String(),
  updatedAt: Type.String(),
});

interface ProviderRow {
  id: string;
  organization_id: string;
  name: string;
  harness: HarnessName;
  auth_mode: AuthMode;
  execution_mode: ExecutionMode;
  capability_status: CapabilityStatus;
  base_url: string | null;
  secret_ref: string | null;
  default_model: string | null;
  allowed_models: string[];
  region: string | null;
  enabled: boolean;
  operator_terms_ack: boolean;
  version: number;
  created_at: Date;
  updated_at: Date;
}

const COLS = `id, organization_id, name, harness, auth_mode, execution_mode, capability_status,
  base_url, secret_ref, default_model, allowed_models, region, enabled, operator_terms_ack,
  version, created_at, updated_at`;

const toView = (r: ProviderRow) => ({
  id: r.id,
  organizationId: r.organization_id,
  name: r.name,
  harness: r.harness,
  authMode: r.auth_mode,
  executionMode: r.execution_mode,
  capabilityStatus: r.capability_status,
  baseUrl: r.base_url,
  defaultModel: r.default_model,
  allowedModels: r.allowed_models ?? [],
  region: r.region,
  enabled: r.enabled,
  hasSecret: r.secret_ref !== null,
  operatorTermsAck: r.operator_terms_ack,
  version: r.version,
  createdAt: iso(r.created_at)!,
  updatedAt: iso(r.updated_at)!,
});

function defaultAuthForHarness(harness: HarnessName): AuthMode {
  if (harness === 'fake') return 'fake';
  if (harness === 'ollama' || harness === 'vllm') return 'local_no_auth';
  if (harness === 'mcp-bridge') return 'mcp_bridge';
  return 'api_key';
}

function defaultExecForHarness(harness: HarnessName): ExecutionMode {
  if (harness === 'fake') return 'in_process';
  if (
    harness === 'anthropic-api' ||
    harness === 'openai-api' ||
    harness === 'gemini-api' ||
    harness === 'ollama' ||
    harness === 'vllm' ||
    harness === 'openai-compat'
  ) {
    return 'proxy_api';
  }
  if (harness === 'mcp-bridge') return 'interactive_bridge';
  return 'headless_cli';
}

function catalogFallback(harness: HarnessName): string[] {
  switch (harness) {
    case 'anthropic-api':
    case 'claude-code':
      return ['claude-sonnet-4-6', 'claude-opus-4-6', 'claude-haiku-4-5'];
    case 'openai-api':
    case 'codex':
      return ['gpt-5', 'gpt-4.1', 'o4-mini'];
    case 'gemini-api':
    case 'gemini-cli':
    case 'antigravity':
      return ['gemini-2.5-pro', 'gemini-2.5-flash'];
    case 'ollama':
      return ['qwen2.5-coder:14b', 'llama3.3:70b'];
    case 'vllm':
    case 'openai-compat':
      return ['default-local-model'];
    default:
      return ['fake-default'];
  }
}

export function providerRoutes(app: FastifyInstance, ctx: ApiContext): void {
  const fetchFn = ctx.llmProxy.fetchImpl ?? globalThis.fetch;

  app.get<{ Params: { orgId: string } }>(
    '/orgs/:orgId/providers',
    {
      schema: {
        tags: ['providers'],
        summary: 'List organization provider connections (metadata only; never returns secrets).',
        params: OrgIdParams,
        response: withErrors({
          200: Type.Object({ items: Type.Array(ProviderConnectionSummary) }),
        }),
      },
    },
    async (req) => {
      const { orgId } = req.params;
      check(ctx, req, 'organization.providers.read', { organizationId: orgId });
      const rows = await withScope(
        ctx.pool,
        orgScope(req, orgId),
        async (q) =>
          (
            await q.query<ProviderRow>(
              `SELECT ${COLS} FROM jinxed.provider_connections WHERE organization_id = $1 ORDER BY name`,
              [orgId],
            )
          ).rows,
      );
      return { items: rows.map(toView) };
    },
  );

  app.post<{ Params: { orgId: string }; Body: CreateProviderBody }>(
    '/orgs/:orgId/providers',
    {
      schema: {
        tags: ['providers'],
        summary:
          'Register a central LLM API, local inference endpoint, or subscription CLI preset.',
        params: OrgIdParams,
        headers: idempotencyHeader,
        body: CreateProviderBody,
        response: withErrors({ 201: ProviderConnectionSummary }),
      },
    },
    async (req, reply) => {
      const { orgId } = req.params;
      check(ctx, req, 'organization.providers.manage', { organizationId: orgId });
      const b = req.body;
      const authMode: AuthMode = b.authMode ?? defaultAuthForHarness(b.harness);
      const executionMode: ExecutionMode = b.executionMode ?? defaultExecForHarness(b.harness);
      const capabilityStatus: CapabilityStatus =
        b.harness === 'fake' ? 'fake' : (b.capabilityStatus ?? 'unverified');
      const operatorTermsAck = b.operatorTermsAck ?? false;
      if (authMode === 'operator_cli_session' && ctx.profile === 'production') {
        throw new JinxedError(
          'POLICY_DENIED',
          'operator_cli_session providers are disabled in production profile',
          { reason: 'OPERATOR_CLI_FORBIDDEN_IN_PRODUCTION' },
        );
      }
      if (authMode === 'operator_cli_session' && !operatorTermsAck) {
        throw new JinxedError(
          'VALIDATION_ERROR',
          'operator_cli_session requires explicit operatorTermsAck = true',
        );
      }
      if (b.baseUrl) {
        await assertSafeUpstreamUrl(b.baseUrl, {
          harness: b.harness,
          allowLocalProviders: ctx.llmProxy.allowLocalProviders,
          localProviderAllowlist: ctx.llmProxy.localProviderAllowlist,
          requireHttpsForPublic: ctx.profile === 'production',
        });
      }
      let secretRef: string | null = null;
      const out = await withIdempotencyRetry(reply, () =>
        withScope(ctx.pool, orgScope(req, orgId), (q) =>
          idempotent(req, q, { organizationId: orgId, projectId: null }, async () => {
            if (b.apiKey) {
              if (!isWritableSecretBroker(ctx.secrets)) {
                throw new JinxedError(
                  'DEPENDENCY_UNAVAILABLE',
                  'configured secret broker is read-only',
                );
              }
              const stored = await ctx.secrets.store({
                organizationId: orgId,
                projectId: null,
                name: b.name,
                purposes: ['llm.proxy'],
                plaintext: b.apiKey,
              });
              secretRef = stored.ref;
            }
            let inserted: ProviderRow;
            try {
              inserted = (
                await q.query<ProviderRow>(
                  `INSERT INTO jinxed.provider_connections
                     (organization_id, name, harness, auth_mode, execution_mode, capability_status,
                      base_url, secret_ref, default_model, allowed_models, region, enabled,
                      operator_terms_ack, created_by)
                   VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14)
                   RETURNING ${COLS}`,
                  [
                    orgId,
                    b.name,
                    b.harness,
                    authMode,
                    executionMode,
                    capabilityStatus,
                    b.baseUrl ?? null,
                    secretRef,
                    b.defaultModel ?? null,
                    b.allowedModels ?? [],
                    b.region ?? null,
                    b.enabled ?? true,
                    operatorTermsAck,
                    requirePrincipal(req).id,
                  ],
                )
              ).rows[0]!;
              await recordOrgMutation(q, req, {
                organizationId: orgId,
                action: 'organization.providers.create',
                resourceType: 'provider_connection',
                resourceId: inserted.id,
                resourceVersion: inserted.version,
                details: {
                  name: inserted.name,
                  harness: inserted.harness,
                  authMode: inserted.auth_mode,
                  executionMode: inserted.execution_mode,
                  capabilityStatus: inserted.capability_status,
                  hasSecret: Boolean(secretRef),
                },
              });
            } catch (err) {
              if (secretRef && isWritableSecretBroker(ctx.secrets)) {
                await ctx.secrets.deleteRef(secretRef, orgId).catch(() => undefined);
              }
              if ((err as { code?: string }).code === '23505') {
                throw new JinxedError('CONFLICT', 'provider connection name already exists');
              }
              throw err;
            }
            return {
              status: 201,
              body: toView(inserted),
              headers: { etag: etag(inserted.version) },
            };
          }),
        ),
      );
      return out;
    },
  );

  app.patch<{ Params: { orgId: string; providerId: string }; Body: PatchProviderBody }>(
    '/orgs/:orgId/providers/:providerId',
    {
      schema: {
        tags: ['providers'],
        summary: 'Update a provider connection or rotate its write-only API key.',
        params: ProviderParams,
        headers: updateHeaders,
        body: PatchProviderBody,
        response: withErrors({ 200: ProviderConnectionSummary }),
      },
    },
    async (req, reply) => {
      const { orgId, providerId } = req.params;
      check(ctx, req, 'organization.providers.manage', { organizationId: orgId });
      const expected = requireIfMatch(req);
      const updated = await withScope(ctx.pool, orgScope(req, orgId), async (q) => {
        const cur = (
          await q.query<ProviderRow>(
            `SELECT ${COLS} FROM jinxed.provider_connections WHERE organization_id = $1 AND id = $2 FOR UPDATE`,
            [orgId, providerId],
          )
        ).rows[0];
        if (!cur) throw notFound();
        if (cur.version !== expected) throw new JinxedError('CONFLICT', 'stale provider version');

        if (req.body.baseUrl) {
          await assertSafeUpstreamUrl(req.body.baseUrl, {
            harness: cur.harness,
            allowLocalProviders: ctx.llmProxy.allowLocalProviders,
            localProviderAllowlist: ctx.llmProxy.localProviderAllowlist,
            requireHttpsForPublic: ctx.profile === 'production',
            lookupFn: ctx.llmProxy.lookupFn,
          });
        }

        let nextSecretRef = cur.secret_ref;
        if (req.body.apiKey === null) {
          if (cur.secret_ref && isWritableSecretBroker(ctx.secrets)) {
            await ctx.secrets.deleteRef(cur.secret_ref, orgId);
          }
          nextSecretRef = null;
        } else if (typeof req.body.apiKey === 'string') {
          if (!isWritableSecretBroker(ctx.secrets)) {
            throw new JinxedError(
              'DEPENDENCY_UNAVAILABLE',
              'configured secret broker is read-only',
            );
          }
          const stored = await ctx.secrets.store({
            organizationId: orgId,
            projectId: null,
            name: cur.name,
            purposes: ['llm.proxy'],
            plaintext: req.body.apiKey,
            existingRef: cur.secret_ref,
          });
          nextSecretRef = stored.ref;
        }

        const r = (
          await q.query<ProviderRow>(
            `UPDATE jinxed.provider_connections SET
               enabled = COALESCE($3, enabled),
               capability_status = COALESCE($4, capability_status),
               base_url = CASE WHEN $5::boolean THEN $6 ELSE base_url END,
               secret_ref = $7,
               default_model = CASE WHEN $8::boolean THEN $9 ELSE default_model END,
               allowed_models = COALESCE($10, allowed_models),
               region = CASE WHEN $11::boolean THEN $12 ELSE region END,
               operator_terms_ack = COALESCE($13, operator_terms_ack),
               version = version + 1,
               updated_at = now()
             WHERE organization_id = $1 AND id = $2 AND version = $14
             RETURNING ${COLS}`,
            [
              orgId,
              providerId,
              req.body.enabled ?? null,
              req.body.capabilityStatus ?? null,
              req.body.baseUrl !== undefined,
              req.body.baseUrl ?? null,
              nextSecretRef,
              req.body.defaultModel !== undefined,
              req.body.defaultModel ?? null,
              req.body.allowedModels ?? null,
              req.body.region !== undefined,
              req.body.region ?? null,
              req.body.operatorTermsAck ?? null,
              expected,
            ],
          )
        ).rows[0]!;
        await recordOrgMutation(q, req, {
          organizationId: orgId,
          action: 'organization.providers.update',
          resourceType: 'provider_connection',
          resourceId: r.id,
          resourceVersion: r.version,
          details: { fields: Object.keys(req.body).sort(), hasSecret: Boolean(r.secret_ref) },
        });
        return r;
      });
      return reply.header('etag', etag(updated.version)).send(toView(updated));
    },
  );

  app.delete<{ Params: { orgId: string; providerId: string } }>(
    '/orgs/:orgId/providers/:providerId',
    {
      schema: {
        tags: ['providers'],
        summary: 'Delete a provider connection and wipe its stored secret ref.',
        params: ProviderParams,
        response: withErrors({ 204: Type.Null() }),
      },
    },
    async (req, reply) => {
      const { orgId, providerId } = req.params;
      check(ctx, req, 'organization.providers.manage', { organizationId: orgId });
      const ref = await withScope(ctx.pool, orgScope(req, orgId), async (q) => {
        const deleted = (
          await q.query<{ secret_ref: string | null }>(
            `DELETE FROM jinxed.provider_connections WHERE organization_id = $1 AND id = $2 RETURNING secret_ref`,
            [orgId, providerId],
          )
        ).rows[0];
        if (!deleted) throw notFound();
        await recordOrgMutation(q, req, {
          organizationId: orgId,
          action: 'organization.providers.delete',
          resourceType: 'provider_connection',
          resourceId: providerId,
          resourceVersion: null,
          details: {},
        });
        return deleted.secret_ref;
      });
      if (ref && isWritableSecretBroker(ctx.secrets)) {
        await ctx.secrets.deleteRef(ref, orgId).catch(() => undefined);
      }
      return reply.status(204).send();
    },
  );

  app.post<{ Params: { orgId: string; providerId: string } }>(
    '/orgs/:orgId/providers/:providerId/discover-models',
    {
      schema: {
        tags: ['providers'],
        summary:
          'Probe an HTTP/local provider connection for available models or return its catalog.',
        params: ProviderParams,
        response: withErrors({
          200: Type.Object({
            models: Type.Array(Type.String()),
            source: Type.Union([Type.Literal('live'), Type.Literal('catalog')]),
            reachable: Type.Boolean(),
            detail: Type.Optional(Type.String()),
          }),
        }),
      },
    },
    async (req) => {
      const { orgId, providerId } = req.params;
      check(ctx, req, 'organization.providers.read', { organizationId: orgId });
      const row = await withScope(
        ctx.pool,
        orgScope(req, orgId),
        async (q) =>
          (
            await q.query<ProviderRow>(
              `SELECT ${COLS} FROM jinxed.provider_connections WHERE organization_id = $1 AND id = $2`,
              [orgId, providerId],
            )
          ).rows[0],
      );
      if (!row) throw notFound();

      const baseRaw = row.base_url ?? defaultUpstreamUrl(row.harness);
      if (!baseRaw) {
        return {
          models: row.allowed_models.length > 0 ? row.allowed_models : catalogFallback(row.harness),
          source: 'catalog' as const,
          reachable: true,
        };
      }
      const base = await assertSafeUpstreamUrl(baseRaw, {
        harness: row.harness,
        allowLocalProviders: ctx.llmProxy.allowLocalProviders,
        localProviderAllowlist: ctx.llmProxy.localProviderAllowlist,
      });
      let apiKey: string | null = null;
      if (row.secret_ref) {
        const h = await ctx.secrets.resolve(row.secret_ref, 'llm.proxy', {
          organizationId: orgId,
          projectId: null,
          principalId: requirePrincipal(req).id,
        });
        apiKey = h.use('llm.proxy', (v) => v);
      }
      try {
        const headers: Record<string, string> = {};
        let endpoint = '/v1/models';
        if (row.harness === 'ollama') {
          endpoint = '/api/tags';
        } else if (row.harness === 'anthropic-api') {
          if (apiKey) headers['x-api-key'] = apiKey;
          headers['anthropic-version'] = '2023-06-01';
        } else if (row.harness === 'gemini-api') {
          endpoint = '/v1beta/models';
          if (apiKey) headers['x-goog-api-key'] = apiKey;
        } else {
          if (apiKey) headers.authorization = `Bearer ${apiKey}`;
        }
        const r = await fetchFn(new URL(endpoint, base).toString(), {
          method: 'GET',
          headers,
          redirect: 'error',
        });
        if (!r.ok) {
          return {
            models:
              row.allowed_models.length > 0 ? row.allowed_models : catalogFallback(row.harness),
            source: 'catalog' as const,
            reachable: false,
            detail: `HTTP ${r.status}`,
          };
        }
        const data = (await r.json()) as {
          models?: Array<{ name?: string }>;
          data?: Array<{ id?: string }>;
        };
        const discovered =
          row.harness === 'ollama'
            ? (data.models ?? []).map((m) => m.name).filter((x): x is string => Boolean(x))
            : row.harness === 'gemini-api'
              ? (data.models ?? [])
                  .map((m) => m.name?.replace(/^models\//, ''))
                  .filter((x): x is string => Boolean(x))
              : (data.data ?? []).map((m) => m.id).filter((x): x is string => Boolean(x));
        return {
          models: discovered.length > 0 ? discovered : catalogFallback(row.harness),
          source: 'live' as const,
          reachable: true,
        };
      } catch (err) {
        return {
          models: row.allowed_models.length > 0 ? row.allowed_models : catalogFallback(row.harness),
          source: 'catalog' as const,
          reachable: false,
          detail: (err as Error).message.slice(0, 120),
        };
      }
    },
  );

  app.get<{ Params: { projectId: string } }>(
    '/projects/:projectId/providers',
    {
      schema: {
        tags: ['providers'],
        summary: 'List provider connections granted to this project.',
        params: ProjectIdParams,
        response: withErrors({ 200: Type.Object({ items: Type.Array(ProjectProviderGrantView) }) }),
      },
    },
    async (req) => {
      const { projectId } = req.params;
      const items = await inProject(
        ctx,
        req,
        projectId,
        'project.providers.read',
        { lock: false },
        async ({ q, organizationId }) => {
          const r = await q.query<{
            id: string;
            organization_id: string;
            project_id: string;
            provider_connection_id: string;
            name: string;
            harness: string;
            auth_mode: string;
            execution_mode: string;
            capability_status: string;
            base_url: string | null;
            default_model: string | null;
            allowed_models: string[] | null;
            max_tokens_per_task: string | null;
            enabled: boolean;
            secret_ref: string | null;
            created_at: Date;
            updated_at: Date;
          }>(
            `SELECT pg.id, pg.organization_id, pg.project_id, pg.provider_connection_id,
                  pc.name, pc.harness, pc.auth_mode, pc.execution_mode, pc.capability_status,
                  pc.base_url, pc.default_model, pg.allowed_models, pg.max_tokens_per_task,
                  (pg.enabled AND pc.enabled) AS enabled, pc.secret_ref, pg.created_at, pg.updated_at
           FROM jinxed.project_provider_grants pg
           JOIN jinxed.provider_connections pc
             ON pc.organization_id = pg.organization_id AND pc.id = pg.provider_connection_id
           WHERE pg.organization_id = $1 AND pg.project_id = $2
           ORDER BY pc.name`,
            [organizationId, projectId],
          );
          return r.rows.map((x) => ({
            id: x.id,
            organizationId: x.organization_id,
            projectId: x.project_id,
            providerConnectionId: x.provider_connection_id,
            name: x.name,
            harness: x.harness,
            authMode: x.auth_mode,
            executionMode: x.execution_mode,
            capabilityStatus: x.capability_status,
            baseUrl: x.base_url,
            defaultModel: x.default_model,
            allowedModels: x.allowed_models,
            maxTokensPerTask: x.max_tokens_per_task === null ? null : Number(x.max_tokens_per_task),
            enabled: x.enabled,
            hasSecret: x.secret_ref !== null,
            createdAt: iso(x.created_at)!,
            updatedAt: iso(x.updated_at)!,
          }));
        },
      );
      return { items };
    },
  );

  app.post<{ Params: { projectId: string }; Body: Static<typeof GrantProviderBody> }>(
    '/projects/:projectId/providers',
    {
      schema: {
        tags: ['providers'],
        summary: 'Grant (or update grant of) an organization provider connection to this project.',
        params: ProjectIdParams,
        body: GrantProviderBody,
        response: withErrors({ 200: Type.Object({ granted: Type.Boolean(), id: Uuid }) }),
      },
    },
    async (req) => {
      const { projectId } = req.params;
      const b = req.body;
      return inProject(
        ctx,
        req,
        projectId,
        'project.providers.manage',
        { lock: true },
        async ({ q, organizationId }) => {
          const exists = await q.query(
            'SELECT 1 FROM jinxed.provider_connections WHERE organization_id = $1 AND id = $2',
            [organizationId, b.providerConnectionId],
          );
          if (exists.rowCount === 0) throw notFound();
          const r = (
            await q.query<{ id: string }>(
              `INSERT INTO jinxed.project_provider_grants
               (organization_id, project_id, provider_connection_id, allowed_models, max_tokens_per_task,
                enabled, created_by)
             VALUES ($1, $2, $3, $4, $5, $6, $7)
             ON CONFLICT (organization_id, project_id, provider_connection_id) DO UPDATE
               SET allowed_models = EXCLUDED.allowed_models,
                   max_tokens_per_task = EXCLUDED.max_tokens_per_task,
                   enabled = EXCLUDED.enabled,
                   updated_at = now()
             RETURNING id`,
              [
                organizationId,
                projectId,
                b.providerConnectionId,
                b.allowedModels ?? null,
                b.maxTokensPerTask ?? null,
                b.enabled ?? true,
                requirePrincipal(req).id,
              ],
            )
          ).rows[0]!;
          await recordProjectMutation(q, req, {
            organizationId,
            projectId,
            action: 'project.providers.grant',
            resourceType: 'project_provider_grant',
            resourceId: r.id,
            resourceVersion: null,
            eventType: 'project.provider_granted',
            payload: { providerConnectionId: b.providerConnectionId, enabled: b.enabled ?? true },
          });
          return { granted: true, id: r.id };
        },
      );
    },
  );

  app.delete<{ Params: { projectId: string; providerId: string } }>(
    '/projects/:projectId/providers/:providerId',
    {
      schema: {
        tags: ['providers'],
        summary: 'Revoke a provider connection grant from this project.',
        params: ProjectProviderParams,
        response: withErrors({ 204: Type.Null() }),
      },
    },
    async (req, reply) => {
      const { projectId, providerId } = req.params;
      await inProject(
        ctx,
        req,
        projectId,
        'project.providers.manage',
        { lock: true },
        async ({ q, organizationId }) => {
          const d = await q.query<{ id: string }>(
            `DELETE FROM jinxed.project_provider_grants
           WHERE organization_id = $1 AND project_id = $2 AND provider_connection_id = $3
           RETURNING id`,
            [organizationId, projectId, providerId],
          );
          if (d.rowCount === 0) throw notFound();
          await recordProjectMutation(q, req, {
            organizationId,
            projectId,
            action: 'project.providers.revoke',
            resourceType: 'project_provider_grant',
            resourceId: d.rows[0]!.id,
            resourceVersion: null,
            eventType: 'project.provider_revoked',
            payload: { providerConnectionId: providerId },
          });
        },
      );
      return reply.status(204).send();
    },
  );
}
