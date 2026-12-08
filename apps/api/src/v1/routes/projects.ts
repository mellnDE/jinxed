import { randomUUID } from 'node:crypto';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { Type } from '@sinclair/typebox';
import { JinxedError } from '@jinxed/contracts';
import { authorize } from '@jinxed/authz';
import type { LifecycleCommand } from '@jinxed/domain';
import { withScope } from '@jinxed/persistence';
import type { ApiContext } from '../context';
import {
  check,
  idempotent,
  idempotentIfKeyed,
  inProject,
  notVisible,
  orgScope,
  recordProjectMutation,
  withIdempotencyRetry,
  type ProjectRow,
} from '../access';
import { etag, iso, paginate, requireIfMatch, requirePrincipal } from '../http';
import {
  CreateProject,
  PageQuery,
  PatchProject,
  Project,
  ProjectIdParams,
  ProjectSummary,
  WorkspaceIdParams,
  idempotencyHeader,
  ifMatchHeader,
  updateHeaders,
  pageOfSchema,
  withErrors,
} from '../schemas';
import { applyTransition, currentProfile, toProject } from '../project-service';

/** Finds the org of a workspace by probing only the caller's own orgs (each under its own scope). */
async function workspaceOrg(
  ctx: ApiContext,
  req: FastifyRequest,
  workspaceId: string,
): Promise<string> {
  const principal = requirePrincipal(req);
  for (const orgId of principal.orgRoles.keys()) {
    const found = await withScope(
      ctx.pool,
      orgScope(req, orgId),
      async (q) =>
        (
          await q.query('SELECT 1 FROM jinxed.workspaces WHERE organization_id = $1 AND id = $2', [
            orgId,
            workspaceId,
          ])
        ).rowCount,
    );
    if (found) return orgId;
  }
  throw notVisible(ctx, req, 'workspace.read', workspaceId);
}

function slugify(name: string): string {
  const s = name
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 50);
  return /^[a-z0-9][a-z0-9-]{1,62}$/.test(s) ? s : `project-${randomUUID().slice(0, 8)}`;
}

const LIFECYCLE_ROUTES = [
  'activate',
  'pause',
  'resume',
  'archive',
] as const satisfies readonly LifecycleCommand[];

export function projectRoutes(app: FastifyInstance, ctx: ApiContext): void {
  app.get<{ Params: { workspaceId: string }; Querystring: PageQuery }>(
    '/workspaces/:workspaceId/projects',
    {
      schema: {
        tags: ['projects'],
        summary:
          'Projects of a workspace: full summaries for own memberships; org_owner/org_admin additionally see metadata-only entries',
        params: WorkspaceIdParams,
        querystring: PageQuery,
        response: withErrors({ 200: pageOfSchema(ProjectSummary) }),
      },
    },
    async (req) => {
      const principal = requirePrincipal(req);
      const { workspaceId } = req.params;
      const orgId = await workspaceOrg(ctx, req, workspaceId);
      check(ctx, req, 'workspace.read', { organizationId: orgId });
      const directory = authorize(principal, 'project.directory.read', {
        organizationId: orgId,
      }).allow;
      const rows = await withScope(ctx.pool, orgScope(req, orgId), async (q) => {
        const member = await q.query<ProjectRow>(
          `SELECT id, organization_id, workspace_id, slug, name, goal, lifecycle, version, created_at, updated_at
           FROM jinxed.projects WHERE organization_id = $1 AND workspace_id = $2`,
          [orgId, workspaceId],
        );
        const meta = directory
          ? (
              await q.query<Omit<ProjectRow, 'goal'>>(
                'SELECT * FROM jinxed.org_project_directory($1, $2)',
                [orgId, workspaceId],
              )
            ).rows
          : [];
        return { member: member.rows, meta };
      });
      const summary = (p: Omit<ProjectRow, 'goal'>, access: 'member' | 'metadata') => ({
        id: p.id,
        organizationId: p.organization_id,
        workspaceId: p.workspace_id,
        slug: p.slug,
        name: p.name,
        lifecycle: p.lifecycle,
        version: p.version,
        createdAt: iso(p.created_at)!,
        updatedAt: iso(p.updated_at)!,
        access,
        myRoles: access === 'member' ? [...(principal.projects.get(p.id)?.roles ?? [])] : [],
      });
      const items = new Map<string, ReturnType<typeof summary>>();
      for (const p of rows.meta) items.set(p.id, summary(p, 'metadata'));
      for (const p of rows.member) {
        if (principal.projects.has(p.id)) items.set(p.id, summary(p, 'member'));
      }
      return paginate([...items.values()], {
        limit: req.query.limit ?? 50,
        after: req.query.after,
      });
    },
  );

  app.post<{ Params: { workspaceId: string }; Body: CreateProject }>(
    '/workspaces/:workspaceId/projects',
    {
      schema: {
        tags: ['projects'],
        summary: 'Create a project (DRAFT); the caller becomes project_owner',
        params: WorkspaceIdParams,
        headers: idempotencyHeader,
        body: CreateProject,
        response: withErrors({ 201: Project }),
      },
    },
    async (req, reply) => {
      const principal = requirePrincipal(req);
      const { workspaceId } = req.params;
      const orgId = await workspaceOrg(ctx, req, workspaceId);
      check(ctx, req, 'project.create', { organizationId: orgId });
      const base = orgScope(req, orgId);
      return withIdempotencyRetry(reply, () => {
        const id = randomUUID();
        // The new (server-generated) project id joins the scope only for this creating transaction.
        const scope = { ...base, projectIds: [...base.projectIds, id] };
        return withScope(ctx.pool, scope, (q) =>
          idempotent(req, q, { organizationId: orgId, projectId: null }, async () => {
            const p = (
              await q.query<ProjectRow>(
                `INSERT INTO jinxed.projects (id, organization_id, workspace_id, slug, name, goal)
                 VALUES ($1, $2, $3, $4, $5, $6)
                 RETURNING id, organization_id, workspace_id, slug, name, goal, lifecycle, allow_operator_attested,
                           version, created_at, updated_at`,
                [
                  id,
                  orgId,
                  workspaceId,
                  req.body.slug ?? slugify(req.body.name),
                  req.body.name,
                  req.body.goal ?? '',
                ],
              )
            ).rows[0]!;
            await q.query(
              `INSERT INTO jinxed.project_memberships (organization_id, project_id, user_id, roles, granted_by)
               VALUES ($1, $2, $3, '{project_owner}', $3)`,
              [orgId, id, principal.id],
            );
            await recordProjectMutation(q, req, {
              organizationId: orgId,
              projectId: id,
              action: 'project.create',
              resourceType: 'project',
              resourceId: id,
              resourceVersion: p.version,
              eventType: 'project.created',
              payload: { name: p.name, lifecycle: p.lifecycle },
            });
            return {
              status: 201,
              body: { ...toProject(p, principal), myRoles: ['project_owner'] },
              headers: { etag: etag(p.version) },
            };
          }),
        );
      });
    },
  );

  app.get<{ Params: { projectId: string } }>(
    '/projects/:projectId',
    {
      schema: {
        tags: ['projects'],
        params: ProjectIdParams,
        response: withErrors({ 200: Project }),
      },
    },
    async (req, reply) => {
      const out = await inProject(
        ctx,
        req,
        req.params.projectId,
        'project.read',
        { lock: false },
        async ({ project }) => toProject(project, requirePrincipal(req)),
      );
      return reply.header('etag', etag(out.version)).send(out);
    },
  );

  app.patch<{ Params: { projectId: string }; Body: PatchProject }>(
    '/projects/:projectId',
    {
      schema: {
        tags: ['projects'],
        params: ProjectIdParams,
        headers: updateHeaders,
        body: PatchProject,
        response: withErrors({ 200: Project }),
      },
    },
    async (req, reply) => {
      const expected = requireIfMatch(req);
      return withIdempotencyRetry(reply, () =>
        inProject(
          ctx,
          req,
          req.params.projectId,
          'project.update',
          { lock: true },
          ({ q, project }) =>
            idempotentIfKeyed(
              req,
              q,
              { organizationId: project.organization_id, projectId: project.id },
              async () => {
                if (project.version !== expected)
                  throw new JinxedError('CONFLICT', 'stale project version');
                const updated = (
                  await q.query<ProjectRow>(
                    `UPDATE jinxed.projects SET name = COALESCE($3, name), goal = COALESCE($4, goal),
               allow_operator_attested = COALESCE($5, allow_operator_attested),
               version = version + 1, updated_at = now()
             WHERE organization_id = $1 AND id = $2 AND version = $6
             RETURNING id, organization_id, workspace_id, slug, name, goal, lifecycle, allow_operator_attested,
                       version, created_at, updated_at`,
                    [
                      project.organization_id,
                      project.id,
                      req.body.name ?? null,
                      req.body.goal ?? null,
                      req.body.allowOperatorAttested ?? null,
                      expected,
                    ],
                  )
                ).rows[0];
                if (!updated) throw new JinxedError('CONFLICT', 'stale project version');
                await recordProjectMutation(q, req, {
                  organizationId: project.organization_id,
                  projectId: project.id,
                  action: 'project.update',
                  resourceType: 'project',
                  resourceId: project.id,
                  resourceVersion: updated.version,
                  eventType: 'project.updated',
                  payload: { fields: Object.keys(req.body).sort() },
                });
                const out = toProject(updated, requirePrincipal(req));
                return { status: 200, body: out, headers: { etag: etag(out.version) } };
              },
            ),
        ),
      );
    },
  );

  for (const command of LIFECYCLE_ROUTES) {
    app.post<{ Params: { projectId: string } }>(
      `/projects/:projectId/${command}`,
      {
        schema: {
          tags: ['projects'],
          summary: `Lifecycle: ${command}`,
          params: ProjectIdParams,
          headers: Type.Object({ ...idempotencyHeader.properties, ...ifMatchHeader.properties }),
          response: withErrors({ 200: Project }),
        },
      },
      async (req, reply) => {
        const expected = requireIfMatch(req);
        const projectId = req.params.projectId;
        return withIdempotencyRetry(reply, () =>
          inProject(ctx, req, projectId, `project.${command}`, { lock: true }, ({ q, project }) =>
            idempotent(req, q, { organizationId: project.organization_id, projectId }, async () => {
              if (project.version !== expected)
                throw new JinxedError('CONFLICT', 'stale project version');
              const profile = await currentProfile(q, project.organization_id, projectId);
              const updated = await applyTransition(q, req, project, command, {
                hasValidConfig: profile?.valid === true,
              });
              return {
                status: 200,
                body: toProject(updated, requirePrincipal(req)),
                headers: { etag: etag(updated.version) },
              };
            }),
          ),
        );
      },
    );
  }
}
