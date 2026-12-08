/**
 * Authorization (spec §8.1): RBAC (org + project roles) + ABAC (principal kind, resource lifecycle, target roles).
 * Default deny: an action that is not in ACTION_MATRIX, or a principal/resource that does not satisfy it, is denied.
 *
 * Membership determines visibility. A management role alone never grants project CONTENT: org_owner/org_admin
 * without a project membership may only use `project.directory.read`, which returns project metadata
 * (id, slug, name, lifecycle, workspace, timestamps) — see docs/adr/0015-org-project-directory.md.
 *
 * This package is pure: it never reads the database. Callers load memberships server-side (never from request
 * payloads) and pass them in. The DB re-enforces the role rules as defence in depth (see DB_ENFORCEMENT below).
 */

export const ORG_ROLES = ['org_owner', 'org_admin', 'operator', 'auditor', 'member'] as const;
export type OrgRole = (typeof ORG_ROLES)[number];

export const PROJECT_ROLES = [
  'project_owner',
  'project_admin',
  'operator',
  'contributor',
  'reviewer',
  'viewer',
  'auditor',
] as const;
export type ProjectRole = (typeof PROJECT_ROLES)[number];

export type PrincipalKind = 'human' | 'service' | 'agent' | 'worker';

export interface ProjectMembership {
  organizationId: string;
  roles: readonly ProjectRole[];
}

/** Server-derived principal with its ACTIVE memberships. */
export interface AuthzPrincipal {
  id: string;
  kind: PrincipalKind;
  /** organizationId → org roles */
  orgRoles: ReadonlyMap<string, readonly OrgRole[]>;
  /** projectId → membership (revoked memberships are never included) */
  projects: ReadonlyMap<string, ProjectMembership>;
}

export type ProjectLifecycleAttr =
  'DRAFT' | 'CONFIGURED' | 'ACTIVE' | 'PAUSED' | 'ARCHIVED' | 'DELETING' | 'DELETED';

export interface AuthzResource {
  organizationId?: string;
  projectId?: string;
  /** Current lifecycle of the project (ABAC). */
  lifecycle?: ProjectLifecycleAttr;
  /** For membership management: the user being changed and its current / requested roles. */
  targetUserId?: string;
  targetCurrentRoles?: readonly ProjectRole[];
  requestedRoles?: readonly ProjectRole[];
}

const ALL_ORG: readonly OrgRole[] = ORG_ROLES;
const ALL_PROJECT: readonly ProjectRole[] = PROJECT_ROLES;
const PROJECT_MANAGERS: readonly ProjectRole[] = ['project_owner', 'project_admin'];
const PROJECT_WRITERS: readonly ProjectRole[] = [
  'project_owner',
  'project_admin',
  'operator',
  'contributor',
];

type Rule =
  | { scope: 'authenticated' }
  | { scope: 'org'; orgRoles: readonly OrgRole[] }
  | {
      scope: 'project';
      projectRoles: readonly ProjectRole[];
      /** Denied while the project is ARCHIVED/DELETING/DELETED. */
      blockedWhenReadOnly?: boolean;
      /** Additional ABAC rules for membership management. */
      membershipManagement?: boolean;
    };

/**
 * Explicit action → role matrix (decision: docs/adr/0015). DB_ENFORCEMENT — where the database re-checks the same
 * roles (migrations 0004/0005), so any change here must be made there too:
 * - project.read & all *.read / events.subscribe: RLS visibility = active membership (project_in_scope scope list);
 * - workspace.create, project.create: insert policies (org_owner/org_admin);
 * - project.directory.read: jinxed.org_project_directory (org_owner/org_admin);
 * - project.update (name/goal), activate, resume, pause, archive, configure/unconfigure: trigger
 *   projects_lifecycle_guard (per changed column and target lifecycle, incl. activation preconditions);
 * - project.orchestration.update, project.assignments.create: insert policies (project_owner/project_admin);
 * - project.members.manage: SECURITY DEFINER add/change_project_member (owner/admin, owner-only owner grants,
 *   no self-change, last owner kept).
 * - WP-03 (0008/0009): policy/binding, autonomy profile, kill switch, secret ref inserts (insert policies:
 *   owner/admin, human only; kill switch engage also operator); approvals decide/revoke/consume (SECURITY DEFINER,
 *   no self-approval); artifact/context writes and grants (insert policies + per-read grant/permission checks).
 *   `project.actions.submit` is open to every member: the POLICY ENGINE (roles per action, §8.3) is the gate.
 * NOT re-checked in the DB (API-only): `blockedWhenReadOnly` for child rows (orchestration profiles, assignments,
 * memberships of an ARCHIVED project) and the principal-kind rule.
 */
export const ACTION_MATRIX = {
  'organization.create': { scope: 'authenticated' },
  'organization.read': { scope: 'org', orgRoles: ALL_ORG },
  'workspace.read': { scope: 'org', orgRoles: ALL_ORG },
  'workspace.create': { scope: 'org', orgRoles: ['org_owner', 'org_admin'] },
  'project.directory.read': { scope: 'org', orgRoles: ['org_owner', 'org_admin'] },
  'project.create': { scope: 'org', orgRoles: ['org_owner', 'org_admin'] },
  'project.read': { scope: 'project', projectRoles: ALL_PROJECT },
  'project.update': { scope: 'project', projectRoles: PROJECT_MANAGERS, blockedWhenReadOnly: true },
  'project.activate': { scope: 'project', projectRoles: PROJECT_MANAGERS },
  'project.pause': {
    scope: 'project',
    projectRoles: ['project_owner', 'project_admin', 'operator'],
  },
  'project.resume': { scope: 'project', projectRoles: PROJECT_MANAGERS },
  'project.archive': { scope: 'project', projectRoles: ['project_owner'] },
  'project.members.read': { scope: 'project', projectRoles: ALL_PROJECT },
  'project.members.manage': {
    scope: 'project',
    projectRoles: PROJECT_MANAGERS,
    blockedWhenReadOnly: true,
    membershipManagement: true,
  },
  'project.orchestration.read': { scope: 'project', projectRoles: ALL_PROJECT },
  'project.orchestration.update': {
    scope: 'project',
    projectRoles: PROJECT_MANAGERS,
    blockedWhenReadOnly: true,
  },
  'project.assignments.read': { scope: 'project', projectRoles: ALL_PROJECT },
  'project.assignments.create': {
    scope: 'project',
    projectRoles: PROJECT_MANAGERS,
    blockedWhenReadOnly: true,
  },
  'project.events.subscribe': { scope: 'project', projectRoles: ALL_PROJECT },
  // WP-03: policy, autonomy, kill switch, action broker, approvals, artifacts, contexts.
  'project.policy.read': { scope: 'project', projectRoles: ALL_PROJECT },
  'project.policy.manage': {
    scope: 'project',
    projectRoles: PROJECT_MANAGERS,
    blockedWhenReadOnly: true,
  },
  'project.autonomy.read': { scope: 'project', projectRoles: ALL_PROJECT },
  'project.autonomy.update': {
    scope: 'project',
    projectRoles: PROJECT_MANAGERS,
    blockedWhenReadOnly: true,
  },
  'project.killswitch.engage': {
    scope: 'project',
    projectRoles: ['project_owner', 'project_admin', 'operator'],
  },
  'project.killswitch.release': { scope: 'project', projectRoles: PROJECT_MANAGERS },
  'project.actions.submit': { scope: 'project', projectRoles: ALL_PROJECT },
  'project.approvals.read': { scope: 'project', projectRoles: ALL_PROJECT },
  'project.approvals.decide': {
    scope: 'project',
    projectRoles: ['project_owner', 'project_admin', 'reviewer'],
  },
  'project.approvals.revoke': {
    scope: 'project',
    projectRoles: [...PROJECT_WRITERS, 'reviewer'],
  },
  'project.artifacts.read': { scope: 'project', projectRoles: ALL_PROJECT },
  'project.artifacts.write': {
    scope: 'project',
    projectRoles: PROJECT_WRITERS,
    blockedWhenReadOnly: true,
  },
  'project.artifacts.grant': {
    scope: 'project',
    projectRoles: PROJECT_WRITERS,
    blockedWhenReadOnly: true,
  },
  'project.contexts.read': { scope: 'project', projectRoles: ALL_PROJECT },
  'project.contexts.write': {
    scope: 'project',
    projectRoles: PROJECT_WRITERS,
    blockedWhenReadOnly: true,
  },
  'project.contexts.manage': {
    scope: 'project',
    projectRoles: PROJECT_MANAGERS,
    blockedWhenReadOnly: true,
  },
  // WP-04: tasks and budgets (DB re-checks: tasks/dependencies/delegations insert + update policies → writers or
  // system/worker; root budget insert + limit/quota changes → human owner/admin, trigger budgets_guard).
  'project.tasks.read': { scope: 'project', projectRoles: ALL_PROJECT },
  'project.tasks.write': {
    scope: 'project',
    projectRoles: PROJECT_WRITERS,
    blockedWhenReadOnly: true,
  },
  'project.tasks.cancel': { scope: 'project', projectRoles: PROJECT_WRITERS },
  'project.budget.read': { scope: 'project', projectRoles: ALL_PROJECT },
  'project.budget.manage': {
    scope: 'project',
    projectRoles: PROJECT_MANAGERS,
    blockedWhenReadOnly: true,
  },
  // WP-05: worker enrollment and registry (DB re-checks: worker_enrollment_token_create / worker_enrollment_revoke →
  // human project_owner/project_admin of every listed project; worker_set_status → human org_owner/org_admin; workers
  // read policy → org owner/admin or project manager of an enrolled project).
  'project.workers.enroll': {
    scope: 'project',
    projectRoles: PROJECT_MANAGERS,
    blockedWhenReadOnly: true,
  },
  'project.workers.manage': { scope: 'project', projectRoles: PROJECT_MANAGERS },
  'organization.workers.read': { scope: 'org', orgRoles: ['org_owner', 'org_admin'] },
  'organization.workers.manage': { scope: 'org', orgRoles: ['org_owner', 'org_admin'] },
  // WP-07: orchestration (DB re-checks, migration 0016: request tasks → task writers via tasks insert policy and
  // jinxed.orchestration_instances_ensure; escalation decisions → jinxed.orchestration_plan_decide + plan guard,
  // human project_owner/project_admin; answers → questions update policy + guard, human task writers; agent
  // definitions → insert policy, human org_owner/org_admin; reads → RLS project/org scope).
  'project.orchestration.request': {
    scope: 'project',
    projectRoles: PROJECT_WRITERS,
    blockedWhenReadOnly: true,
  },
  'project.orchestration.decide': { scope: 'project', projectRoles: PROJECT_MANAGERS },
  'project.orchestration.answer': {
    scope: 'project',
    projectRoles: PROJECT_WRITERS,
    blockedWhenReadOnly: true,
  },
  // WP-08: verification (DB re-checks, migration 0021: reads → RLS project scope + RESTRICTIVE blind isolation;
  // reviewer assignment / human decisions → jinxed.verification_review_assign / verification_human_decide, human
  // project_owner/project_admin, no self-approval; blind report submission → jinxed.verification_review_submit, the
  // assigned human reviewer only; test baselines → insert policy, human project_owner/project_admin).
  'project.verification.read': { scope: 'project', projectRoles: ALL_PROJECT },
  'project.verification.manage': {
    scope: 'project',
    projectRoles: PROJECT_MANAGERS,
    blockedWhenReadOnly: true,
  },
  'project.reviews.submit': {
    scope: 'project',
    projectRoles: ALL_PROJECT,
    blockedWhenReadOnly: true,
  },
  'project.test_baselines.write': {
    scope: 'project',
    projectRoles: PROJECT_MANAGERS,
    blockedWhenReadOnly: true,
  },
  // WP-10: Git repository registry, issues, pull requests, merges, releases (ADR-0024). Provider writes additionally
  // pass the Action Broker (policy roles per action, external scope, approvals); the database re-checks the registry
  // (owner/admin), merge intents (owner/admin/operator, human) and the SHA-bound merge gate (0025).
  'project.git.read': { scope: 'project', projectRoles: ALL_PROJECT },
  'project.git.manage': {
    scope: 'project',
    projectRoles: PROJECT_MANAGERS,
    blockedWhenReadOnly: true,
  },
  'project.git.write': {
    scope: 'project',
    projectRoles: PROJECT_WRITERS,
    blockedWhenReadOnly: true,
  },
  'project.git.review': {
    scope: 'project',
    projectRoles: [...PROJECT_WRITERS, 'reviewer'],
    blockedWhenReadOnly: true,
  },
  'project.git.merge': {
    scope: 'project',
    projectRoles: ['project_owner', 'project_admin', 'operator'],
    blockedWhenReadOnly: true,
  },
  'project.git.reconcile': {
    scope: 'project',
    projectRoles: ['project_owner', 'project_admin', 'operator'],
    blockedWhenReadOnly: true,
  },
  // WP-09: read models for the command centers (ADR-0025). Sessions (task attempts + their tool requests, messages
  // metadata, usage) are visible to every member, under RLS incl. the RESTRICTIVE blind policies of migration 0021;
  // the project audit trail is limited to owner/admin/auditor.
  'project.sessions.read': { scope: 'project', projectRoles: ALL_PROJECT },
  'project.audit.read': {
    scope: 'project',
    projectRoles: ['project_owner', 'project_admin', 'auditor'],
  },
  'organization.agents.read': { scope: 'org', orgRoles: ALL_ORG },
  'organization.agents.manage': { scope: 'org', orgRoles: ['org_owner', 'org_admin'] },
  // M2.5: central provider connections & project provider grants (ADR-0026; secrets are write-only).
  'organization.providers.read': { scope: 'org', orgRoles: ALL_ORG },
  'organization.providers.manage': { scope: 'org', orgRoles: ['org_owner', 'org_admin'] },
  'project.providers.read': { scope: 'project', projectRoles: ALL_PROJECT },
  'project.providers.manage': {
    scope: 'project',
    projectRoles: PROJECT_MANAGERS,
    blockedWhenReadOnly: true,
  },
} as const satisfies Record<string, Rule>;

export type Action = keyof typeof ACTION_MATRIX;
export const ACTIONS = Object.keys(ACTION_MATRIX) as Action[];

export type DenyReason =
  /** The principal may not even know the resource exists → callers answer NOT_FOUND. */
  | 'NOT_VISIBLE'
  | 'ROLE_REQUIRED'
  | 'RESOURCE_READ_ONLY'
  | 'PRINCIPAL_KIND'
  | 'SELF_MODIFICATION'
  | 'OWNER_ROLE_REQUIRES_OWNER'
  | 'UNKNOWN_ACTION'
  | 'INVALID_RESOURCE';

export type Decision = { allow: true } | { allow: false; reason: DenyReason };

const deny = (reason: DenyReason): Decision => ({ allow: false, reason });
const READ_ONLY: readonly ProjectLifecycleAttr[] = ['ARCHIVED', 'DELETING', 'DELETED'];

/** Default-deny authorization decision. */
export function authorize(
  principal: AuthzPrincipal,
  action: string,
  resource: AuthzResource = {},
): Decision {
  if (!Object.hasOwn(ACTION_MATRIX, action)) return deny('UNKNOWN_ACTION');
  const rule: Rule = ACTION_MATRIX[action as Action];
  // Service/agent/worker principals never receive user-management rights (§8.1); they get dedicated scopes later.
  if (principal.kind !== 'human') return deny('PRINCIPAL_KIND');

  if (rule.scope === 'authenticated') return { allow: true };

  if (rule.scope === 'org') {
    if (!resource.organizationId) return deny('INVALID_RESOURCE');
    const roles = principal.orgRoles.get(resource.organizationId);
    if (!roles || roles.length === 0) return deny('NOT_VISIBLE');
    return roles.some((r) => rule.orgRoles.includes(r)) ? { allow: true } : deny('ROLE_REQUIRED');
  }

  // Project scope: visibility comes ONLY from an active project membership in the same org.
  if (!resource.projectId || !resource.organizationId) return deny('INVALID_RESOURCE');
  const m = principal.projects.get(resource.projectId);
  if (!m || m.organizationId !== resource.organizationId || m.roles.length === 0) {
    return deny('NOT_VISIBLE');
  }
  if (!principal.orgRoles.has(resource.organizationId)) return deny('NOT_VISIBLE');
  if (!m.roles.some((r) => rule.projectRoles.includes(r))) return deny('ROLE_REQUIRED');
  if (rule.blockedWhenReadOnly && (!resource.lifecycle || READ_ONLY.includes(resource.lifecycle))) {
    return deny('RESOURCE_READ_ONLY');
  }
  if (rule.membershipManagement) {
    if (!resource.targetUserId) return deny('INVALID_RESOURCE');
    if (resource.targetUserId === principal.id) return deny('SELF_MODIFICATION');
    const touchesOwner =
      (resource.targetCurrentRoles ?? []).includes('project_owner') ||
      (resource.requestedRoles ?? []).includes('project_owner');
    if (touchesOwner && !m.roles.includes('project_owner'))
      return deny('OWNER_ROLE_REQUIRES_OWNER');
  }
  return { allow: true };
}

/** Trusted DB scope for one transaction (shape of `DbScope` in @jinxed/persistence). */
export interface ResolvedScope {
  principalId: string;
  organizationId: string;
  projectIds: string[];
}

/**
 * Derives the transaction scope for `organizationId` from the principal's server-loaded memberships.
 * Returns null (fail closed) when the principal has no membership in that organization.
 * Project ids are only those with an active membership in the SAME organization.
 */
export function resolveScope(
  principal: AuthzPrincipal,
  organizationId: string,
): ResolvedScope | null {
  const orgRoles = principal.orgRoles.get(organizationId);
  if (!orgRoles || orgRoles.length === 0) return null;
  const projectIds = [...principal.projects.entries()]
    .filter(([, m]) => m.organizationId === organizationId && m.roles.length > 0)
    .map(([id]) => id)
    .sort();
  return { principalId: principal.id, organizationId, projectIds };
}

/** Builds an AuthzPrincipal from raw membership rows, dropping unknown roles (fail closed). */
export function buildPrincipal(input: {
  id: string;
  kind: PrincipalKind;
  orgMemberships: readonly { organizationId: string; roles: readonly string[] }[];
  projectMemberships: readonly {
    organizationId: string;
    projectId: string;
    roles: readonly string[];
  }[];
}): AuthzPrincipal {
  const orgRoles = new Map<string, OrgRole[]>();
  for (const m of input.orgMemberships) {
    const roles = m.roles.filter((r): r is OrgRole => (ORG_ROLES as readonly string[]).includes(r));
    if (roles.length > 0) orgRoles.set(m.organizationId, roles);
  }
  const projects = new Map<string, ProjectMembership>();
  for (const m of input.projectMemberships) {
    // A project membership without a matching org membership is ignored (cannot happen with FKs; fail closed).
    if (!orgRoles.has(m.organizationId)) continue;
    const roles = m.roles.filter((r): r is ProjectRole =>
      (PROJECT_ROLES as readonly string[]).includes(r),
    );
    if (roles.length > 0) projects.set(m.projectId, { organizationId: m.organizationId, roles });
  }
  return { id: input.id, kind: input.kind, orgRoles, projects };
}
