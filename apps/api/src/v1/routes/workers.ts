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
import { JinxedError } from '@jinxed/contracts';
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
     * WP-06: the harness this worker is GRANTED (default `fake`). Real adapters (`pi`, `codex`, `claude-code`) are
     * capability status `unverified`: such a worker receives non-sensitive tasks only and its results carry
     * provenance `fake: false`. The worker must declare exactly this harness at enrollment.
     */
    harness: Type.Optional(
      Type.Union([
        Type.Literal('fake'),
        Type.Literal('pi'),
        Type.Literal('codex'),
        Type.Literal('claude-code'),
      ]),
    ),
    /**
     * WP-08 (additive): the model family this worker is GRANTED (operator decision, never worker-declared). Used for
     * the model-family separation of critical verification. A fake harness grant must name a `fake:` family (default
     * `fake:default`); a real adapter without a family is "unknown" and never counts as a separate family.
     */
    modelFamily: Type.Optional(Type.String({ pattern: '^[a-z0-9][a-z0-9:._-]{0,62}$' })),
    /**
     * WP-08 review round 1 (additive): operator grant of the Co-Orchestrator role. A worker enrolled with this token
     * leases ONLY Co-Orchestrator work (plan reviews, zone-D arbitration) — it never executes or reviews — and that
     * work is never leased to any other worker (migration 0023).
     */
    servesRole: Type.Optional(Type.Literal('co_orchestrator')),
  },
  { additionalProperties: false },
);
type CreateToken = Static<typeof CreateToken>;
const TokenView = Type.Object({
  id: Uuid,
  projectIds: Type.Array(Uuid),
  sandboxTier: Type.String(),
  harness: Type.String(),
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
      const harness = req.body.harness ?? 'fake';
      const res = await inProject(
        ctx,
        req,
        projectId,
        'project.workers.enroll',
        { lock: true },
        ({ q, organizationId }) =>
          idempotent(req, q, { organizationId, projectId }, async () => {
            const r = await q.query<{ o_id: string; o_expires_at: Date }>(
              'SELECT * FROM jinxed.worker_enrollment_token_create($1, $2, $3, $4, $5, $6, $7, $8)',
              [
                organizationId,
                [projectId],
                req.body.sandboxTier,
                req.body.ttlSeconds ?? 3600,
                createHash('sha256').update(token, 'utf8').digest('hex'),
                harness,
                req.body.modelFamily ?? null,
                req.body.servesRole ?? null,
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
                // WP-06: the harness grant is audited (a real adapter grant is an operator decision)
                harness,
                // WP-08: so is the model-family grant
                modelFamily: req.body.modelFamily ?? null,
                // review round 1: and the Co-Orchestrator role grant
                servesRole: req.body.servesRole ?? null,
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
            await q.query<TokenRow>('SELECT * FROM jinxed.worker_enrollment_token_list($1, $2)', [
              organizationId,
              projectId,
            ])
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
