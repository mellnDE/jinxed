import {
  DEFAULT_PROFILE,
  isPreset,
  toAutonomyLayer,
  type AutonomyProfile,
} from '@jinxed/autonomy-manager';
import type { Queryable } from '@jinxed/persistence';
import {
  parsePolicyDocument,
  type AutonomyLayer,
  type BoundPolicy,
  type PolicyLevel,
} from '@jinxed/policy-engine';

/**
 * Loads everything the policy engine needs for one project FROM THE DATABASE, inside the caller's scoped
 * transaction (RLS applies). Any inconsistency yields `null` for that part, which the engine treats as
 * POLICY_UNAVAILABLE / KILL_SWITCH_STATE_UNAVAILABLE (fail closed).
 */
export interface ProjectPolicyState {
  lifecycle: string;
  workspaceId: string;
  profile: AutonomyProfile;
  autonomy: AutonomyLayer | null;
  bindings: BoundPolicy[] | null;
  killSwitch: { engaged: boolean; revision: number } | null;
}

export async function loadAutonomyProfile(
  q: Queryable,
  organizationId: string,
  projectId: string,
): Promise<AutonomyProfile | null> {
  const r = await q.query<{
    revision: number;
    preset: string;
    preset_version: number;
    external_enabled: boolean;
    external_targets: string[];
  }>(
    `SELECT revision, preset, preset_version, external_enabled, external_targets FROM jinxed.autonomy_profiles
     WHERE organization_id = $1 AND project_id = $2 ORDER BY revision DESC LIMIT 1`,
    [organizationId, projectId],
  );
  const row = r.rows[0];
  if (!row) return null;
  if (!isPreset(row.preset)) throw new Error('stored autonomy preset is unknown');
  return {
    revision: row.revision,
    preset: row.preset,
    presetVersion: row.preset_version,
    externalActionScope: { enabled: row.external_enabled, targets: row.external_targets },
  };
}

export async function loadKillSwitch(
  q: Queryable,
  organizationId: string,
  projectId: string,
): Promise<{ engaged: boolean; revision: number }> {
  const r = await q.query<{ engaged: boolean; revision: number }>(
    `SELECT engaged, revision FROM jinxed.project_kill_switch
     WHERE organization_id = $1 AND project_id = $2 ORDER BY revision DESC LIMIT 1`,
    [organizationId, projectId],
  );
  return r.rows[0] ?? { engaged: false, revision: 0 };
}

interface BindingRow {
  level: PolicyLevel;
  target: string | null;
  policy_id: string | null;
  name: string;
}

export async function loadBindings(
  q: Queryable,
  organizationId: string,
  projectId: string,
  workspaceId: string,
): Promise<BoundPolicy[] | null> {
  // Current revision per slot; slots of other projects/workspaces are excluded explicitly (and by RLS).
  const b = await q.query<BindingRow>(
    `SELECT DISTINCT ON (level, workspace_id, project_id, target, name) level, target, policy_id, name
     FROM jinxed.policy_bindings
     WHERE organization_id = $1
       AND ((level = 'org')
         OR (level = 'workspace' AND workspace_id = $3)
         OR (level IN ('project', 'repo', 'task', 'action') AND project_id = $2))
     ORDER BY level, workspace_id, project_id, target, name, revision DESC`,
    [organizationId, projectId, workspaceId],
  );
  const active = b.rows.filter((r) => r.policy_id !== null);
  if (active.length === 0) return [];
  const p = await q.query<{
    id: string;
    revision: number;
    document: unknown;
    project_id: string | null;
  }>(
    `SELECT id, revision, document, project_id FROM jinxed.policies
     WHERE organization_id = $1 AND id = ANY($2::uuid[])`,
    [organizationId, active.map((r) => r.policy_id)],
  );
  const byId = new Map(p.rows.map((r) => [r.id, r]));
  const out: BoundPolicy[] = [];
  for (const r of active) {
    const pol = byId.get(r.policy_id!);
    // A bound policy that is not visible/valid makes the whole set unavailable (fail closed).
    if (!pol || (pol.project_id !== null && pol.project_id !== projectId)) return null;
    const document = parsePolicyDocument(pol.document);
    if (!document) return null;
    out.push({
      level: r.level,
      target: r.target,
      policyId: pol.id,
      revision: pol.revision,
      document,
    });
  }
  return out;
}

export async function loadProjectPolicyState(
  q: Queryable,
  organizationId: string,
  projectId: string,
): Promise<ProjectPolicyState | null> {
  const pr = await q.query<{ lifecycle: string; workspace_id: string }>(
    'SELECT lifecycle, workspace_id FROM jinxed.projects WHERE organization_id = $1 AND id = $2',
    [organizationId, projectId],
  );
  const project = pr.rows[0];
  if (!project) return null;
  let profile: AutonomyProfile | null = null;
  let autonomy: AutonomyLayer | null = null;
  try {
    profile = await loadAutonomyProfile(q, organizationId, projectId);
    autonomy = toAutonomyLayer(profile);
  } catch {
    autonomy = null;
  }
  let bindings: BoundPolicy[] | null;
  try {
    bindings = await loadBindings(q, organizationId, projectId, project.workspace_id);
  } catch {
    bindings = null;
  }
  let killSwitch: ProjectPolicyState['killSwitch'];
  try {
    killSwitch = await loadKillSwitch(q, organizationId, projectId);
  } catch {
    killSwitch = null;
  }
  return {
    lifecycle: project.lifecycle,
    workspaceId: project.workspace_id,
    profile: profile ?? DEFAULT_PROFILE,
    autonomy,
    bindings,
    killSwitch,
  };
}
