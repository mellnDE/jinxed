import { createHash, randomBytes } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { Type, type Static } from '@sinclair/typebox';
import type { ApiContext } from '../context';
import {
  check,
  idempotent,
  inProject,
  orgScope,
  recordOrgMutation,
  recordProjectMutation,
} from '../access';
import {
  AUTH_MODES,
  CAPABILITY_STATUSES,
  EXECUTION_MODES,
  HARNESS_NAMES,
  JinxedError,
  type AuthMode,
  type CapabilityStatus,
  type ExecutionMode,
  type HarnessName,
} from '@jinxed/contracts';
import { notFound } from '../errors';
import { iso, requireIfMatch } from '../http';
import { withScope } from '@jinxed/persistence';
import {
  DateTime,
  idempotencyHeader,
  OrgIdParams,
  pageOfSchema,
  ProjectIdParams,
  updateHeaders,
  Uuid,
  withErrors,
} from '../schemas';

const ROLE_NAME_RE =
  '^(primary_orchestrator|co_orchestrator|executor|blind_reviewer|adversarial_reviewer|reviewer|arbiter|researcher|qa|security_analyst|release_agent)$';

const Tier = Type.Union([
  Type.Literal('fake'),
  Type.Literal('process'),
  Type.Literal('container'),
  Type.Literal('vm'),
]);
const CreateToken = Type.Object(
  {
    sandboxTier: Tier,
    ttlSeconds: Type.Optional(Type.Integer({ minimum: 60, maximum: 86_400 })),
    /**
     * Operator-granted harness adapter (default `fake`). Real adapters carry capabilityStatus `unverified`
     * unless `operator_attested` (with terms ack) or `validated` (via live gate).
     */
    harness: Type.Optional(Type.Union(HARNESS_NAMES.map((h) => Type.Literal(h)))),
    modelFamily: Type.Optional(Type.String({ pattern: '^[a-z0-9][a-z0-9:._-]{0,62}$' })),
    servesRole: Type.Optional(Type.Literal('co_orchestrator')),
    authMode: Type.Optional(Type.Union(AUTH_MODES.map((m) => Type.Literal(m)))),
    executionMode: Type.Optional(Type.Union(EXECUTION_MODES.map((m) => Type.Literal(m)))),
    capabilityStatus: Type.Optional(Type.Union(CAPABILITY_STATUSES.map((c) => Type.Literal(c)))),
    region: Type.Optional(Type.String({ pattern: '^[a-z0-9][a-z0-9._-]{0,62}$' })),
    providerConnectionId: Type.Optional(Uuid),
    operatorTermsAck: Type.Optional(Type.Boolean()),
    supportedRoles: Type.Optional(
      Type.Array(Type.String({ pattern: ROLE_NAME_RE }), { maxItems: 12 }),
    ),
  },
  { additionalProperties: false },
);
type CreateToken = Static<typeof CreateToken>;

function defaultAuthModeForHarness(harness: HarnessName): AuthMode {
  if (harness === 'fake') return 'fake';
  if (harness === 'ollama' || harness === 'vllm') return 'local_no_auth';
  if (harness === 'mcp-bridge') return 'mcp_bridge';
  return 'api_key';
}

function defaultExecutionModeForHarness(harness: HarnessName): ExecutionMode {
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

function defaultCapabilityStatusForHarness(harness: HarnessName): CapabilityStatus {
  return harness === 'fake' ? 'fake' : 'unverified';
}

const TokenView = Type.Object({
  id: Uuid,
  projectIds: Type.Array(Uuid),
  sandboxTier: Type.String(),
  harness: Type.String(),
  modelFamily: Type.Union([Type.String(), Type.Null()]),
  servesRole: Type.Union([Type.String(), Type.Null()]),
  authMode: Type.String(),
  executionMode: Type.String(),
  capabilityStatus: Type.String(),
  region: Type.Union([Type.String(), Type.Null()]),
  providerConnectionId: Type.Union([Uuid, Type.Null()]),
  operatorTermsAck: Type.Boolean(),
  supportedRoles: Type.Array(Type.String()),
  expiresAt: DateTime,
  /** If-Match version for revocation. */
  version: Type.Integer(),
  /** Shown ONCE on the first response; an idempotent replay answers null (only the hash is stored). */
  token: Type.Union([Type.String(), Type.Null()]),
});
const TokenMeta = Type.Object({
  id: Uuid,
  projectIds: Type.Array(Uuid),
  sandboxTier: Type.String(),
  harness: Type.String(),
  modelFamily: Type.Union([Type.String(), Type.Null()]),
  servesRole: Type.Union([Type.String(), Type.Null()]),
  authMode: Type.String(),
  executionMode: Type.String(),
  capabilityStatus: Type.String(),
  region: Type.Union([Type.String(), Type.Null()]),
  providerConnectionId: Type.Union([Uuid, Type.Null()]),
  operatorTermsAck: Type.Boolean(),
  supportedRoles: Type.Array(Type.String()),
  status: Type.Union([
    Type.Literal('ACTIVE'),
    Type.Literal('USED'),
    Type.Literal('REVOKED'),
    Type.Literal('EXPIRED'),
  ]),
  createdBy: Uuid,
  createdAt: DateTime,
  expiresAt: DateTime,
  usedAt: Type.Union([DateTime, Type.Null()]),
  usedByWorker: Type.Union([Uuid, Type.Null()]),
  revokedAt: Type.Union([DateTime, Type.Null()]),
  version: Type.Integer(),
});
const TokenParams = Type.Object({ projectId: Uuid, tokenId: Uuid });
interface TokenRow {
  o_id: string;
  o_project_ids: string[];
  o_sandbox_tier: string;
  o_harness: string;
  o_model_family: string | null;
  o_serves_role: string | null;
  o_auth_mode: string;
  o_execution_mode: string;
  o_capability_status: string;
  o_region: string | null;
  o_provider_connection_id: string | null;
  o_operator_terms_ack: boolean;
  o_supported_roles: string[];
  o_created_by: string;
  o_created_at: Date;
  o_expires_at: Date;
  o_used_at: Date | null;
  o_used_by_worker: string | null;
  o_revoked_at: Date | null;
  o_version: number;
}
const toTokenMeta = (t: TokenRow) => ({
  id: t.o_id,
  projectIds: t.o_project_ids,
  sandboxTier: t.o_sandbox_tier,
  harness: t.o_harness,
  modelFamily: t.o_model_family,
  servesRole: t.o_serves_role,
  authMode: t.o_auth_mode,
  executionMode: t.o_execution_mode,
  capabilityStatus: t.o_capability_status,
  region: t.o_region,
  providerConnectionId: t.o_provider_connection_id,
  operatorTermsAck: t.o_operator_terms_ack,
  supportedRoles: t.o_supported_roles ?? [],
  status: t.o_revoked_at
    ? ('REVOKED' as const)
    : t.o_used_at
      ? ('USED' as const)
      : t.o_expires_at.getTime() <= Date.now()
        ? ('EXPIRED' as const)
        : ('ACTIVE' as const),
  createdBy: t.o_created_by,
  createdAt: iso(t.o_created_at),
  expiresAt: iso(t.o_expires_at),
  usedAt: iso(t.o_used_at),
  usedByWorker: t.o_used_by_worker,
  revokedAt: iso(t.o_revoked_at),
  version: t.o_version,
});
const Worker = Type.Object({
  id: Uuid,
  name: Type.String(),
  status: Type.String(),
  sandboxTier: Type.String(),
  projectIds: Type.Array(Uuid),
  lastHeartbeatAt: Type.Union([DateTime, Type.Null()]),
  version: Type.Integer(),
  createdAt: DateTime,
});
const WorkerParams = Type.Object({ orgId: Uuid, workerId: Uuid });
const ProjectWorkerParams = Type.Object({ projectId: Uuid, workerId: Uuid });
const SetStatus = Type.Object(
  {
    status: Type.Union([Type.Literal('ACTIVE'), Type.Literal('DRAINING'), Type.Literal('REVOKED')]),
  },
  { additionalProperties: false },
);
type SetStatus = Static<typeof SetStatus>;

interface WorkerRow {
  id: string;
  name: string;
  status: string;
  sandbox_tier: string;
  project_ids: string[] | null;
  last_heartbeat_at: Date | null;
  version: number;
  created_at: Date;
}
const toWorker = (w: WorkerRow) => ({
  id: w.id,
  name: w.name,
  status: w.status,
  sandboxTier: w.sandbox_tier,
  projectIds: w.project_ids ?? [],
  lastHeartbeatAt: iso(w.last_heartbeat_at),
  version: w.version,
  createdAt: iso(w.created_at),
});
const WORKER_SELECT = `SELECT w.id, w.name, w.status, w.sandbox_tier, w.last_heartbeat_at, w.version, w.created_at,
   (SELECT array_agg(e.project_id ORDER BY e.project_id) FROM jinxed.worker_project_enrollments e
     WHERE e.organization_id = w.organization_id AND e.worker_id = w.id AND e.status = 'ACTIVE') AS project_ids
   FROM jinxed.workers w`;

/**
 * Worker registry administration (WP-05, ADR-0020). Enrollment tokens are issued per project by its owner/admin and
 * shown once (only the sha256 is stored, not even in the idempotency replay); revocation of a worker (org owner/admin)
 * revokes its sessions and enrollments and ends its leases; a project owner/admin can remove a worker from the project.
 * Every write goes through a SECURITY DEFINER function that re-checks the caller in the database (migration 0014).
 */
export function workerRoutes(app: FastifyInstance, ctx: ApiContext): void {
  app.post<{ Params: { projectId: string }; Body: CreateToken }>(
    '/projects/:projectId/worker-enrollment-tokens',
    {
      schema: {
        tags: ['workers'],
        summary:
          'Issue a one-time worker enrollment token for this project (shown once; default ttl 1 h, max 24 h).',
        params: ProjectIdParams,
        headers: idempotencyHeader,
        body: CreateToken,
        response: withErrors({ 201: TokenView }),
      },
    },
    async (req, reply) => {
      const { projectId } = req.params;
      const token = `jxe_${randomBytes(32).toString('base64url')}`;
      const harness: HarnessName = req.body.harness ?? 'fake';
      const authMode: AuthMode = req.body.authMode ?? defaultAuthModeForHarness(harness);
      const executionMode: ExecutionMode =
        req.body.executionMode ?? defaultExecutionModeForHarness(harness);
      const capabilityStatus: CapabilityStatus =
        req.body.capabilityStatus ?? defaultCapabilityStatusForHarness(harness);
      const region = req.body.region ?? null;
      const providerConnectionId = req.body.providerConnectionId ?? null;
      const operatorTermsAck = req.body.operatorTermsAck ?? false;
      const supportedRoles = req.body.supportedRoles ?? [];
      const modelFamily = req.body.modelFamily ?? null;
      const servesRole = req.body.servesRole ?? null;
      if (authMode === 'operator_cli_session' && ctx.profile === 'production') {
        throw new JinxedError(
          'POLICY_DENIED',
          'operator_cli_session is disabled in production profile',
          { reason: 'OPERATOR_CLI_FORBIDDEN_IN_PRODUCTION' },
        );
      }
      if (authMode === 'operator_cli_session' && !operatorTermsAck) {
        throw new JinxedError(
          'VALIDATION_ERROR',
          'operator_cli_session requires explicit operatorTermsAck = true',
        );
      }
      const res = await inProject(
        ctx,
        req,
        projectId,
        'project.workers.enroll',
        { lock: true },
        ({ q, organizationId }) =>
          idempotent(req, q, { organizationId, projectId }, async () => {
            const r = await q.query<{ o_id: string; o_expires_at: Date }>(
              'SELECT * FROM jinxed.worker_enrollment_token_create($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15)',
              [
                organizationId,
                [projectId],
                req.body.sandboxTier,
                req.body.ttlSeconds ?? 3600,
                createHash('sha256').update(token, 'utf8').digest('hex'),
                harness,
                modelFamily,
                servesRole,
                authMode,
                executionMode,
                capabilityStatus,
                region,
                providerConnectionId,
                operatorTermsAck,
                supportedRoles,
              ],
            );
            const row = r.rows[0]!;
            await recordProjectMutation(q, req, {
              organizationId,
              projectId,
              action: 'project.workers.enrollment_token_create',
              resourceType: 'worker_enrollment_token',
              resourceId: row.o_id,
              resourceVersion: null,
              eventType: 'project.worker_enrollment_token_created',
              payload: {
                sandboxTier: req.body.sandboxTier,
                harness,
                modelFamily,
                servesRole,
                authMode,
                executionMode,
                capabilityStatus,
                region,
                providerConnectionId,
                operatorTermsAck,
                supportedRoles,
                expiresAt: row.o_expires_at.toISOString(),
              },
            });
            return {
              status: 201,
              body: {
                id: row.o_id,
                projectIds: [projectId],
                sandboxTier: req.body.sandboxTier,
                harness,
                modelFamily,
                servesRole,
                authMode,
                executionMode,
                capabilityStatus,
                region,
                providerConnectionId,
                operatorTermsAck,
                supportedRoles,
                expiresAt: row.o_expires_at.toISOString(),
                version: 1,
                token: null,
              },
            };
          }),
      );
      if (res.replayed) reply.header('idempotent-replayed', 'true');
      const body = res.body as Record<string, unknown>;
      return reply.status(res.status).send(res.replayed ? body : { ...body, token });
    },
  );

  app.get<{ Params: { projectId: string } }>(
    '/projects/:projectId/worker-enrollment-tokens',
    {
      schema: {
        tags: ['workers'],
        summary:
          'Enrollment tokens covering this project (metadata only; the secret is never stored or shown again).',
        params: ProjectIdParams,
        response: withErrors({ 200: pageOfSchema(TokenMeta) }),
      },
    },
    async (req) => {
      const { projectId } = req.params;
      const rows = await inProject(
        ctx,
        req,
        projectId,
        'project.workers.enroll',
        { lock: false },
        async ({ q, organizationId }) =>
          (
            await q.query<TokenRow>(
              'SELECT * FROM jinxed.worker_enrollment_token_list_ext($1, $2)',
              [organizationId, projectId],
            )
          ).rows,
      );
      return { items: rows.map(toTokenMeta), nextCursor: null };
    },
  );

  app.delete<{ Params: { projectId: string; tokenId: string } }>(
    '/projects/:projectId/worker-enrollment-tokens/:tokenId',
    {
      schema: {
        tags: ['workers'],
        summary:
          'Revoke an unused enrollment token (If-Match: token version). A revoked token can never be redeemed.',
        params: TokenParams,
        headers: updateHeaders,
        response: withErrors({ 204: Type.Null() }),
      },
    },
    async (req, reply) => {
      const { projectId, tokenId } = req.params;
      const expected = requireIfMatch(req);
      await inProject(
        ctx,
        req,
        projectId,
        'project.workers.enroll',
        { lock: true },
        async ({ q, organizationId }) => {
          const v = await q.query<{ v: number }>(
            'SELECT jinxed.worker_enrollment_token_revoke($1, $2, $3, $4) AS v',
            [organizationId, projectId, tokenId, expected],
          );
          await recordProjectMutation(q, req, {
            organizationId,
            projectId,
            action: 'project.workers.enrollment_token_revoke',
            resourceType: 'worker_enrollment_token',
            resourceId: tokenId,
            resourceVersion: v.rows[0]!.v,
            eventType: 'project.worker_enrollment_token_revoked',
            payload: { tokenId },
          });
        },
      );
      return reply.status(204).send();
    },
  );

  app.get<{ Params: { orgId: string } }>(
    '/orgs/:orgId/workers',
    {
      schema: {
        tags: ['workers'],
        summary: 'Registered workers of the organization (org owner/admin)',
        params: OrgIdParams,
        response: withErrors({ 200: pageOfSchema(Worker) }),
      },
    },
    async (req) => {
      const { orgId } = req.params;
      check(ctx, req, 'organization.workers.read', { organizationId: orgId });
      const rows = await withScope(ctx.pool, orgScope(req, orgId), async (q) => {
        const r = await q.query<WorkerRow>(
          `${WORKER_SELECT} WHERE w.organization_id = $1 ORDER BY w.id LIMIT 500`,
          [orgId],
        );
        return r.rows;
      });
      return { items: rows.map(toWorker), nextCursor: null };
    },
  );

  app.post<{ Params: { orgId: string; workerId: string }; Body: SetStatus }>(
    '/orgs/:orgId/workers/:workerId/status',
    {
      schema: {
        tags: ['workers'],
        summary:
          'Drain, re-activate or revoke a worker (If-Match: worker version). REVOKED is final: sessions and enrollments are revoked and its leases end immediately.',
        params: WorkerParams,
        headers: updateHeaders,
        body: SetStatus,
        response: withErrors({ 200: Worker }),
      },
    },
    async (req) => {
      const { orgId, workerId } = req.params;
      const expected = requireIfMatch(req);
      check(ctx, req, 'organization.workers.manage', { organizationId: orgId });
      return withScope(ctx.pool, orgScope(req, orgId), async (q) => {
        const v = await q.query<{ v: number }>(
          'SELECT jinxed.worker_set_status($1, $2, $3, $4) AS v',
          [orgId, workerId, req.body.status, expected],
        );
        await recordOrgMutation(q, req, {
          organizationId: orgId,
          action: 'organization.workers.set_status',
          resourceType: 'worker',
          resourceId: workerId,
          resourceVersion: v.rows[0]!.v,
          details: { status: req.body.status },
        });
        const r = await q.query<WorkerRow>(
          `${WORKER_SELECT} WHERE w.organization_id = $1 AND w.id = $2`,
          [orgId, workerId],
        );
        if (!r.rows[0]) throw notFound();
        return toWorker(r.rows[0]);
      });
    },
  );

  app.delete<{ Params: { projectId: string; workerId: string } }>(
    '/projects/:projectId/workers/:workerId',
    {
      schema: {
        tags: ['workers'],
        summary:
          'Remove a worker from this project (If-Match: worker version); its leases here end immediately.',
        params: ProjectWorkerParams,
        headers: updateHeaders,
        response: withErrors({ 204: Type.Null() }),
      },
    },
    async (req, reply) => {
      const { projectId, workerId } = req.params;
      const expected = requireIfMatch(req);
      await inProject(
        ctx,
        req,
        projectId,
        'project.workers.manage',
        { lock: true },
        async ({ q, organizationId }) => {
          // The worker is readable here only while it is enrolled in this project (RLS); otherwise 404.
          const cur = await q.query<{ version: number }>(
            'SELECT version FROM jinxed.workers WHERE organization_id = $1 AND id = $2',
            [organizationId, workerId],
          );
          if (!cur.rows[0]) throw notFound();
          if (cur.rows[0].version !== expected) {
            throw new JinxedError('CONFLICT', 'stale worker version');
          }
          await q.query('SELECT jinxed.worker_enrollment_revoke($1, $2, $3)', [
            organizationId,
            projectId,
            workerId,
          ]);
          await recordProjectMutation(q, req, {
            organizationId,
            projectId,
            action: 'project.workers.enrollment_revoke',
            resourceType: 'worker',
            resourceId: workerId,
            resourceVersion: expected,
            eventType: 'project.worker_removed',
            payload: { workerId },
          });
        },
      );
      return reply.status(204).send();
    },
  );
}
