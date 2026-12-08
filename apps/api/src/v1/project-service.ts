import type { FastifyRequest } from 'fastify';
import { JinxedError } from '@jinxed/contracts';
import type { AuthzPrincipal } from '@jinxed/authz';
import { transition, type LifecycleCommand, type OrchestrationConfig } from '@jinxed/domain';
import type { Queryable } from '@jinxed/persistence';
import { recordProjectMutation, type ProjectRow } from './access';
import { iso, requirePrincipal } from './http';

export interface ProfileRow {
  revision: number;
  kind: string;
  config: OrchestrationConfig;
  valid: boolean;
  created_at: Date;
  created_by: string;
}

export async function currentProfile(
  q: Queryable,
  org: string,
  project: string,
): Promise<ProfileRow | null> {
  const r = await q.query<ProfileRow>(
    `SELECT revision, kind, config, valid, created_at, created_by FROM jinxed.orchestration_profiles
     WHERE organization_id = $1 AND project_id = $2 ORDER BY revision DESC LIMIT 1`,
    [org, project],
  );
  return r.rows[0] ?? null;
}

export function toProject(p: ProjectRow, principal: AuthzPrincipal) {
  return {
    id: p.id,
    organizationId: p.organization_id,
    workspaceId: p.workspace_id,
    slug: p.slug,
    name: p.name,
    goal: p.goal,
    lifecycle: p.lifecycle,
    allowOperatorAttested: p.allow_operator_attested,
    version: p.version,
    createdAt: iso(p.created_at),
    updatedAt: iso(p.updated_at),
    myRoles: [...(principal.projects.get(p.id)?.roles ?? [])],
  };
}

async function hasActiveOwner(q: Queryable, org: string, project: string): Promise<boolean> {
  const r = await q.query(
    `SELECT 1 FROM jinxed.project_memberships WHERE organization_id = $1 AND project_id = $2
       AND revoked_at IS NULL AND 'project_owner' = ANY(roles) LIMIT 1`,
    [org, project],
  );
  return (r.rowCount ?? 0) > 0;
}

/** Applies a lifecycle transition (domain machine) to a locked project row, with audit + event. */
export async function applyTransition(
  q: Queryable,
  req: FastifyRequest,
  project: ProjectRow,
  command: LifecycleCommand,
  facts: { hasValidConfig: boolean },
): Promise<ProjectRow> {
  const principal = requirePrincipal(req);
  const result = transition(project.lifecycle, command, {
    hasValidConfig: facts.hasValidConfig,
    hasActiveOwner: await hasActiveOwner(q, project.organization_id, project.id),
    actorIsMember: principal.projects.get(project.id)?.organizationId === project.organization_id,
  });
  if (!result.ok) {
    throw new JinxedError(
      'CONFLICT',
      result.reason === 'INVALID_TRANSITION'
        ? `cannot ${command} a project in state ${project.lifecycle}`
        : `cannot ${command}: preconditions not met`,
      { reason: result.reason, from: result.from, failedGuards: result.failedGuards },
    );
  }
  const updated = (
    await q.query<ProjectRow>(
      `UPDATE jinxed.projects SET lifecycle = $3, version = version + 1, updated_at = now()
       WHERE organization_id = $1 AND id = $2 AND version = $4
       RETURNING id, organization_id, workspace_id, slug, name, goal, lifecycle, allow_operator_attested,
                 version, created_at, updated_at`,
      [project.organization_id, project.id, result.to, project.version],
    )
  ).rows[0];
  if (!updated) throw new JinxedError('CONFLICT', 'stale project version');
  await recordProjectMutation(q, req, {
    organizationId: project.organization_id,
    projectId: project.id,
    action: `project.${command}`,
    resourceType: 'project',
    resourceId: project.id,
    resourceVersion: updated.version,
    eventType: 'project.lifecycle_changed',
    payload: { command, from: result.from, to: result.to },
  });
  return updated;
}
