import { randomUUID } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { withScope } from '@jinxed/persistence';
import type { ApiContext } from '../context';
import { check, idempotent, orgScope, recordOrgMutation, withIdempotencyRetry } from '../access';
import { iso, pageOf, requirePrincipal } from '../http';
import {
  CreateOrganization,
  CreateWorkspace,
  OrgIdParams,
  Organization,
  PageQuery,
  Workspace,
  idempotencyHeader,
  pageOfSchema,
  withErrors,
} from '../schemas';

interface OrgRow {
  id: string;
  slug: string;
  name: string;
  status: string;
  version: number;
  created_at: Date;
}
interface WorkspaceRow {
  id: string;
  organization_id: string;
  slug: string;
  name: string;
  version: number;
  created_at: Date;
}

const toWorkspace = (w: WorkspaceRow) => ({
  id: w.id,
  organizationId: w.organization_id,
  slug: w.slug,
  name: w.name,
  version: w.version,
  createdAt: iso(w.created_at),
});

export function orgRoutes(app: FastifyInstance, ctx: ApiContext): void {
  app.get<{ Querystring: PageQuery }>(
    '/organizations',
    {
      schema: {
        tags: ['organizations'],
        summary: 'Organizations the caller is a member of',
        querystring: PageQuery,
        response: withErrors({ 200: pageOfSchema(Organization) }),
      },
    },
    async (req) => {
      const principal = requirePrincipal(req);
      const limit = req.query.limit ?? 50;
      const orgIds = [...principal.orgRoles.keys()];
      const rows = await withScope(ctx.pool, { principalId: principal.id }, async (q) =>
        orgIds.length === 0
          ? []
          : (
              await q.query<OrgRow>(
                `SELECT id, slug, name, status, version, created_at FROM jinxed.organizations
                 WHERE id = ANY($1::uuid[]) AND ($2::uuid IS NULL OR id > $2) ORDER BY id LIMIT $3`,
                [orgIds, req.query.after ?? null, limit + 1],
              )
            ).rows,
      );
      const page = pageOf(rows, limit);
      return {
        nextCursor: page.nextCursor,
        items: page.items.map((o) => ({
          id: o.id,
          slug: o.slug,
          name: o.name,
          status: o.status,
          version: o.version,
          createdAt: iso(o.created_at),
          myRoles: [...(principal.orgRoles.get(o.id) ?? [])],
        })),
      };
    },
  );

  app.post<{ Body: CreateOrganization }>(
    '/organizations',
    {
      schema: {
        tags: ['organizations'],
        summary: 'Create an organization; the caller becomes org_owner',
        headers: idempotencyHeader,
        body: CreateOrganization,
        response: withErrors({ 201: Organization }),
      },
    },
    async (req, reply) => {
      check(ctx, req, 'organization.create', {});
      const principal = requirePrincipal(req);
      return withIdempotencyRetry(reply, () => {
        const id = randomUUID();
        // Scope is the NEW org id generated server-side; the key is bound to the principal only (org null),
        // so a replay finds it even though each attempt generates a fresh id.
        return withScope(
          ctx.pool,
          { principalId: principal.id, organizationId: id, projectIds: [] },
          (q) =>
            idempotent(req, q, { organizationId: null, projectId: null }, async () => {
              const o = (
                await q.query<OrgRow>(
                  `INSERT INTO jinxed.organizations (id, slug, name) VALUES ($1, $2, $3)
                 RETURNING id, slug, name, status, version, created_at`,
                  [id, req.body.slug, req.body.name],
                )
              ).rows[0]!;
              await q.query(
                `INSERT INTO jinxed.org_memberships (organization_id, user_id, roles) VALUES ($1, $2, '{org_owner}')`,
                [id, principal.id],
              );
              await recordOrgMutation(q, req, {
                organizationId: id,
                action: 'organization.create',
                resourceType: 'organization',
                resourceId: id,
                resourceVersion: o.version,
                details: { slug: o.slug },
              });
              return {
                status: 201,
                body: {
                  id: o.id,
                  slug: o.slug,
                  name: o.name,
                  status: o.status,
                  version: o.version,
                  createdAt: iso(o.created_at),
                  myRoles: ['org_owner'],
                },
              };
            }),
        );
      });
    },
  );

  app.get<{ Params: { orgId: string }; Querystring: PageQuery }>(
    '/organizations/:orgId/workspaces',
    {
      schema: {
        tags: ['workspaces'],
        params: OrgIdParams,
        querystring: PageQuery,
        response: withErrors({ 200: pageOfSchema(Workspace) }),
      },
    },
    async (req) => {
      const { orgId } = req.params;
      check(ctx, req, 'workspace.read', { organizationId: orgId });
      const limit = req.query.limit ?? 50;
      const rows = await withScope(
        ctx.pool,
        orgScope(req, orgId),
        async (q) =>
          (
            await q.query<WorkspaceRow>(
              `SELECT id, organization_id, slug, name, version, created_at FROM jinxed.workspaces
             WHERE organization_id = $1 AND ($2::uuid IS NULL OR id > $2) ORDER BY id LIMIT $3`,
              [orgId, req.query.after ?? null, limit + 1],
            )
          ).rows,
      );
      const page = pageOf(rows, limit);
      return { nextCursor: page.nextCursor, items: page.items.map(toWorkspace) };
    },
  );

  app.post<{ Params: { orgId: string }; Body: CreateWorkspace }>(
    '/organizations/:orgId/workspaces',
    {
      schema: {
        tags: ['workspaces'],
        params: OrgIdParams,
        headers: idempotencyHeader,
        body: CreateWorkspace,
        response: withErrors({ 201: Workspace }),
      },
    },
    async (req, reply) => {
      const { orgId } = req.params;
      check(ctx, req, 'workspace.create', { organizationId: orgId });
      const scope = orgScope(req, orgId);
      return withIdempotencyRetry(reply, () =>
        withScope(ctx.pool, scope, (q) =>
          idempotent(req, q, { organizationId: orgId, projectId: null }, async () => {
            const w = (
              await q.query<WorkspaceRow>(
                `INSERT INTO jinxed.workspaces (organization_id, slug, name) VALUES ($1, $2, $3)
                 RETURNING id, organization_id, slug, name, version, created_at`,
                [orgId, req.body.slug, req.body.name],
              )
            ).rows[0]!;
            await recordOrgMutation(q, req, {
              organizationId: orgId,
              action: 'workspace.create',
              resourceType: 'workspace',
              resourceId: w.id,
              resourceVersion: w.version,
              details: { slug: w.slug },
            });
            return { status: 201, body: toWorkspace(w) };
          }),
        ),
      );
    },
  );
}
