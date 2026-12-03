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
  },
  { additionalProperties: false },
);
type CreateToken = Static<typeof CreateToken>;
const TokenView = Type.Object({
  id: Uuid,
  projectIds: Type.Array(Uuid),
  sandboxTier: Type.String(),
  expiresAt: DateTime,
  /** Shown ONCE on the first response; an idempotent replay answers null (only the hash is stored). */
  token: Type.Union([Type.String(), Type.Null()]),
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
      const res = await inProject(
        ctx,
        req,
        projectId,
        'project.workers.enroll',
        { lock: true },
        ({ q, organizationId }) =>
          idempotent(req, q, { organizationId, projectId }, async () => {
            const r = await q.query<{ o_id: string; o_expires_at: Date }>(
              'SELECT * FROM jinxed.worker_enrollment_token_create($1, $2, $3, $4, $5)',
              [
                organizationId,
                [projectId],
                req.body.sandboxTier,
                req.body.ttlSeconds ?? 3600,
                createHash('sha256').update(token, 'utf8').digest('hex'),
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
                expiresAt: row.o_expires_at.toISOString(),
              },
            });
            return {
              status: 201,
              body: {
                id: row.o_id,
                projectIds: [projectId],
                sandboxTier: req.body.sandboxTier,
                expiresAt: row.o_expires_at.toISOString(),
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
