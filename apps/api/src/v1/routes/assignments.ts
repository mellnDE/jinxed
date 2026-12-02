import type { FastifyInstance } from 'fastify';
import { JinxedError } from '@jinxed/contracts';
import type { ApiContext } from '../context';
import { idempotent, inProject, recordProjectMutation, withIdempotencyRetry } from '../access';
import { iso, pageOf, requirePrincipal } from '../http';
import {
  AgentAssignment,
  CreateAssignment,
  PageQuery,
  ProjectIdParams,
  idempotencyHeader,
  pageOfSchema,
  withErrors,
} from '../schemas';

interface AssignmentRow {
  id: string;
  project_id: string;
  role: string;
  mode: string;
  agent_definition_ref: string | null;
  requirements: Record<string, unknown>;
  status: string;
  version: number;
  created_at: Date;
  created_by: string;
}
const COLS =
  'id, project_id, role, mode, agent_definition_ref, requirements, status, version, created_at, created_by';
const toAssignment = (a: AssignmentRow) => ({
  id: a.id,
  projectId: a.project_id,
  role: a.role,
  mode: a.mode,
  agentDefinitionRef: a.agent_definition_ref,
  requirements: a.requirements,
  status: a.status,
  version: a.version,
  createdAt: iso(a.created_at),
  createdBy: a.created_by,
});

export function assignmentRoutes(app: FastifyInstance, ctx: ApiContext): void {
  app.get<{ Params: { projectId: string }; Querystring: PageQuery }>(
    '/projects/:projectId/agent-assignments',
    {
      schema: {
        tags: ['agent-assignments'],
        params: ProjectIdParams,
        querystring: PageQuery,
        response: withErrors({ 200: pageOfSchema(AgentAssignment) }),
      },
    },
    async (req) => {
      const limit = req.query.limit ?? 50;
      return inProject(
        ctx,
        req,
        req.params.projectId,
        'project.assignments.read',
        { lock: false },
        async ({ q, organizationId, project }) => {
          const rows = (
            await q.query<AssignmentRow>(
              `SELECT ${COLS} FROM jinxed.agent_assignments
             WHERE organization_id = $1 AND project_id = $2 AND ($3::uuid IS NULL OR id > $3) ORDER BY id LIMIT $4`,
              [organizationId, project.id, req.query.after ?? null, limit + 1],
            )
          ).rows;
          const page = pageOf(rows, limit);
          return { nextCursor: page.nextCursor, items: page.items.map(toAssignment) };
        },
      );
    },
  );

  app.post<{ Params: { projectId: string }; Body: CreateAssignment }>(
    '/projects/:projectId/agent-assignments',
    {
      schema: {
        tags: ['agent-assignments'],
        summary:
          'Assign an agent role (skeleton). SHARED_TEMPLATE/DEDICATED bind an agent definition ref; DYNAMIC binds requirements only.',
        params: ProjectIdParams,
        headers: idempotencyHeader,
        body: CreateAssignment,
        response: withErrors({ 201: AgentAssignment }),
      },
    },
    async (req, reply) => {
      const { mode, agentDefinitionRef } = req.body;
      if (
        (mode === 'DYNAMIC') !==
        (agentDefinitionRef === undefined || agentDefinitionRef === null)
      ) {
        throw new JinxedError(
          'VALIDATION_ERROR',
          'agentDefinitionRef is required for SHARED_TEMPLATE/DEDICATED and forbidden for DYNAMIC',
        );
      }
      const projectId = req.params.projectId;
      return withIdempotencyRetry(reply, () =>
        inProject(
          ctx,
          req,
          projectId,
          'project.assignments.create',
          { lock: true },
          ({ q, organizationId }) =>
            idempotent(req, q, { organizationId, projectId }, async () => {
              const a = (
                await q.query<AssignmentRow>(
                  `INSERT INTO jinxed.agent_assignments
                   (organization_id, project_id, role, mode, agent_definition_ref, requirements, created_by)
                 VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING ${COLS}`,
                  [
                    organizationId,
                    projectId,
                    req.body.role,
                    mode,
                    agentDefinitionRef ?? null,
                    JSON.stringify(req.body.requirements ?? {}),
                    requirePrincipal(req).id,
                  ],
                )
              ).rows[0]!;
              await recordProjectMutation(q, req, {
                organizationId,
                projectId,
                action: 'project.assignments.create',
                resourceType: 'agent_assignment',
                resourceId: a.id,
                resourceVersion: a.version,
                eventType: 'agent.assigned',
                payload: { assignmentId: a.id, role: a.role, mode: a.mode },
              });
              return { status: 201, body: toAssignment(a) };
            }),
        ),
      );
    },
  );
}
