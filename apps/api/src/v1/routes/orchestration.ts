import type { FastifyInstance } from 'fastify';
import { JinxedError } from '@jinxed/contracts';
import { validateOrchestrationConfig, type OrchestrationConfig } from '@jinxed/domain';
import type { ApiContext } from '../context';
import {
  idempotentIfKeyed,
  inProject,
  recordProjectMutation,
  withIdempotencyRetry,
} from '../access';
import { etag, iso, requireIfMatch } from '../http';
import {
  OrchestrationProfile,
  ProjectIdParams,
  PutOrchestration,
  updateHeaders,
  withErrors,
} from '../schemas';
import { applyTransition, currentProfile, type ProfileRow } from '../project-service';

const EMPTY: OrchestrationConfig = {
  primary: null,
  coOrchestrator: null,
  verificationProfile: null,
};

function toProfile(projectId: string, p: ProfileRow | null) {
  const config = p?.config ?? EMPTY;
  return {
    projectId,
    revision: p?.revision ?? 0,
    kind: p?.kind ?? 'general',
    config,
    valid: p?.valid ?? false,
    problems: validateOrchestrationConfig(config, p?.kind).problems,
    capabilityStatus: 'unverified' as const,
    createdAt: p ? iso(p.created_at) : null,
    createdBy: p?.created_by ?? null,
  };
}

export function orchestrationRoutes(app: FastifyInstance, ctx: ApiContext): void {
  app.get<{ Params: { projectId: string } }>(
    '/projects/:projectId/orchestration',
    {
      schema: {
        tags: ['orchestration'],
        summary: 'Current orchestration profile revision (skeleton)',
        params: ProjectIdParams,
        response: withErrors({ 200: OrchestrationProfile }),
      },
    },
    async (req, reply) => {
      const out = await inProject(
        ctx,
        req,
        req.params.projectId,
        'project.orchestration.read',
        { lock: false },
        async ({ q, organizationId, project }) =>
          toProfile(project.id, await currentProfile(q, organizationId, project.id)),
      );
      return reply.header('etag', etag(out.revision)).send(out);
    },
  );

  app.patch<{ Params: { projectId: string }; Body: PutOrchestration }>(
    '/projects/:projectId/orchestration',
    {
      schema: {
        tags: ['orchestration'],
        summary:
          'Create the next immutable profile revision (If-Match: current revision, 0 if none). A valid profile moves DRAFT→CONFIGURED.',
        params: ProjectIdParams,
        headers: updateHeaders,
        body: PutOrchestration,
        response: withErrors({ 200: OrchestrationProfile }),
      },
    },
    async (req, reply) => {
      const expected = requireIfMatch(req);
      return withIdempotencyRetry(reply, () =>
        inProject(
          ctx,
          req,
          req.params.projectId,
          'project.orchestration.update',
          { lock: true },
          ({ q, organizationId, project }) =>
            idempotentIfKeyed(req, q, { organizationId, projectId: project.id }, async () => {
              const cur = await currentProfile(q, organizationId, project.id);
              if ((cur?.revision ?? 0) !== expected) {
                throw new JinxedError('CONFLICT', 'stale orchestration profile revision');
              }
              const config: OrchestrationConfig = {
                primary: req.body.primary,
                coOrchestrator: req.body.coOrchestrator,
                verificationProfile: req.body.verificationProfile ?? null,
                ...(req.body.allocation ? { allocation: req.body.allocation } : {}),
              };
              const { valid } = validateOrchestrationConfig(config, req.body.kind);
              if (!valid && (project.lifecycle === 'ACTIVE' || project.lifecycle === 'PAUSED')) {
                throw new JinxedError(
                  'CONFLICT',
                  'an active or paused project requires a valid orchestration profile',
                );
              }
              const row = (
                await q.query<ProfileRow>(
                  `INSERT INTO jinxed.orchestration_profiles
                 (organization_id, project_id, revision, kind, config, valid, created_by)
               VALUES ($1, $2, $3, $4, $5, $6, $7)
               RETURNING revision, kind, config, valid, created_at, created_by`,
                  [
                    organizationId,
                    project.id,
                    expected + 1,
                    req.body.kind,
                    JSON.stringify(config),
                    valid,
                    req.principal!.id,
                  ],
                )
              ).rows[0]!;
              await recordProjectMutation(q, req, {
                organizationId,
                projectId: project.id,
                action: 'project.orchestration.update',
                resourceType: 'orchestration_profile',
                resourceId: project.id,
                resourceVersion: row.revision,
                eventType: 'orchestration.profile_revised',
                payload: { revision: row.revision, kind: row.kind, valid },
              });
              if (valid && project.lifecycle === 'DRAFT') {
                await applyTransition(q, req, project, 'configure', { hasValidConfig: true });
              } else if (!valid && project.lifecycle === 'CONFIGURED') {
                await applyTransition(q, req, project, 'unconfigure', { hasValidConfig: false });
              }
              const out = toProfile(project.id, row);
              return { status: 200, body: out, headers: { etag: etag(out.revision) } };
            }),
        ),
      );
    },
  );
}
