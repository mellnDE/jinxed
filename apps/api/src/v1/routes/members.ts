import type { FastifyInstance } from 'fastify';
import type { ProjectRole } from '@jinxed/authz';
import type { Queryable } from '@jinxed/persistence';
import type { ApiContext } from '../context';
import {
  check,
  idempotent,
  idempotentIfKeyed,
  inProject,
  recordProjectMutation,
  withIdempotencyRetry,
} from '../access';
import { notFound } from '../errors';
import { etag, iso, requireIfMatch } from '../http';
import {
  AddMember,
  Member,
  MemberParams,
  PatchMember,
  ProjectIdParams,
  idempotencyHeader,
  updateHeaders,
  pageOfSchema,
  withErrors,
} from '../schemas';
import { Type } from '@sinclair/typebox';

interface MemberRow {
  user_id: string;
  display_name: string;
  roles: ProjectRole[];
  version: number;
  created_at: Date;
  updated_at: Date;
}
const toMember = (m: MemberRow) => ({
  userId: m.user_id,
  displayName: m.display_name,
  roles: m.roles,
  version: m.version,
  createdAt: iso(m.created_at),
  updatedAt: iso(m.updated_at),
});

async function activeMember(
  q: Queryable,
  org: string,
  project: string,
  userId: string,
): Promise<MemberRow | null> {
  const r = await q.query<MemberRow>(
    `SELECT m.user_id, u.display_name, m.roles, m.version, m.created_at, m.updated_at
     FROM jinxed.project_memberships m JOIN jinxed.users u ON u.id = m.user_id
     WHERE m.organization_id = $1 AND m.project_id = $2 AND m.user_id = $3 AND m.revoked_at IS NULL`,
    [org, project, userId],
  );
  return r.rows[0] ?? null;
}

/**
 * Membership management. Role changes and revocations go through SECURITY DEFINER functions that re-check the
 * caller's rights inside the DB (the runtime role has no UPDATE on memberships; ADR-0014). Revocation is soft.
 */
export function memberRoutes(app: FastifyInstance, ctx: ApiContext): void {
  app.get<{ Params: { projectId: string } }>(
    '/projects/:projectId/members',
    {
      schema: {
        tags: ['members'],
        params: ProjectIdParams,
        response: withErrors({ 200: pageOfSchema(Member) }),
      },
    },
    async (req) =>
      inProject(
        ctx,
        req,
        req.params.projectId,
        'project.members.read',
        { lock: false },
        async ({ q, organizationId, project }) => {
          const rows = (
            await q.query<MemberRow>(
              `SELECT m.user_id, u.display_name, m.roles, m.version, m.created_at, m.updated_at
             FROM jinxed.project_memberships m JOIN jinxed.users u ON u.id = m.user_id
             WHERE m.organization_id = $1 AND m.project_id = $2 AND m.revoked_at IS NULL
             ORDER BY m.user_id LIMIT 500`,
              [organizationId, project.id],
            )
          ).rows;
          return { items: rows.map(toMember), nextCursor: null };
        },
      ),
  );

  app.post<{ Params: { projectId: string }; Body: AddMember }>(
    '/projects/:projectId/members',
    {
      schema: {
        tags: ['members'],
        summary: 'Add an organization member to the project (or re-activate a revoked membership)',
        params: ProjectIdParams,
        headers: idempotencyHeader,
        body: AddMember,
        response: withErrors({ 201: Member }),
      },
    },
    async (req, reply) => {
      const projectId = req.params.projectId;
      const { userId, roles } = req.body;
      return withIdempotencyRetry(reply, () =>
        inProject(
          ctx,
          req,
          projectId,
          'project.members.manage',
          { lock: true, resource: { targetUserId: userId, requestedRoles: roles } },
          ({ q, organizationId }) =>
            idempotent(req, q, { organizationId, projectId }, async () => {
              await q.query('SELECT jinxed.add_project_member($1, $2, $3, $4)', [
                organizationId,
                projectId,
                userId,
                roles,
              ]);
              const m = await activeMember(q, organizationId, projectId, userId);
              if (!m) throw notFound();
              await recordProjectMutation(q, req, {
                organizationId,
                projectId,
                action: 'project.members.add',
                resourceType: 'project_membership',
                resourceId: userId,
                resourceVersion: m.version,
                eventType: 'project.member_added',
                payload: { userId, roles: m.roles },
              });
              return { status: 201, body: toMember(m), headers: { etag: etag(m.version) } };
            }),
        ),
      );
    },
  );

  const changeSchema = {
    tags: ['members'],
    params: MemberParams,
    headers: updateHeaders,
  };

  app.patch<{ Params: { projectId: string; userId: string }; Body: PatchMember }>(
    '/projects/:projectId/members/:userId',
    {
      schema: {
        ...changeSchema,
        summary:
          'Change membership roles (explicit authorized operation; If-Match: membership version)',
        body: PatchMember,
        response: withErrors({ 200: Member }),
      },
    },
    async (req, reply) => {
      const expected = requireIfMatch(req);
      const { projectId, userId } = req.params;
      return withIdempotencyRetry(reply, () =>
        inProject(
          ctx,
          req,
          projectId,
          'project.members.manage',
          { lock: true, resource: { targetUserId: userId, requestedRoles: req.body.roles } },
          ({ q, organizationId, project }) =>
            idempotentIfKeyed(req, q, { organizationId, projectId }, async () => {
              const cur = await activeMember(q, organizationId, projectId, userId);
              if (!cur) throw notFound();
              check(ctx, req, 'project.members.manage', {
                organizationId,
                projectId,
                lifecycle: project.lifecycle,
                targetUserId: userId,
                targetCurrentRoles: cur.roles,
                requestedRoles: req.body.roles,
              });
              await q.query('SELECT jinxed.change_project_member($1, $2, $3, $4, $5)', [
                organizationId,
                projectId,
                userId,
                req.body.roles,
                expected,
              ]);
              const m = (await activeMember(q, organizationId, projectId, userId))!;
              await recordProjectMutation(q, req, {
                organizationId,
                projectId,
                action: 'project.members.change_roles',
                resourceType: 'project_membership',
                resourceId: userId,
                resourceVersion: m.version,
                eventType: 'project.member_roles_changed',
                payload: { userId, from: cur.roles, to: m.roles },
              });
              const out = toMember(m);
              return { status: 200, body: out, headers: { etag: etag(out.version) } };
            }),
        ),
      );
    },
  );

  app.delete<{ Params: { projectId: string; userId: string } }>(
    '/projects/:projectId/members/:userId',
    {
      schema: {
        ...changeSchema,
        summary: 'Revoke a membership (soft revoke; If-Match: membership version)',
        response: withErrors({ 204: Type.Null() }),
      },
    },
    async (req, reply) => {
      const expected = requireIfMatch(req);
      const { projectId, userId } = req.params;
      return withIdempotencyRetry(reply, () =>
        inProject(
          ctx,
          req,
          projectId,
          'project.members.manage',
          { lock: true, resource: { targetUserId: userId } },
          ({ q, organizationId, project }) =>
            idempotentIfKeyed(req, q, { organizationId, projectId }, async () => {
              const cur = await activeMember(q, organizationId, projectId, userId);
              if (!cur) throw notFound();
              check(ctx, req, 'project.members.manage', {
                organizationId,
                projectId,
                lifecycle: project.lifecycle,
                targetUserId: userId,
                targetCurrentRoles: cur.roles,
              });
              const version = (
                await q.query<{ v: number }>(
                  'SELECT jinxed.change_project_member($1, $2, $3, NULL, $4) AS v',
                  [organizationId, projectId, userId, expected],
                )
              ).rows[0]!.v;
              await recordProjectMutation(q, req, {
                organizationId,
                projectId,
                action: 'project.members.revoke',
                resourceType: 'project_membership',
                resourceId: userId,
                resourceVersion: version,
                eventType: 'project.member_revoked',
                payload: { userId },
              });
              return { status: 204, body: null };
            }),
        ),
      );
    },
  );
}
