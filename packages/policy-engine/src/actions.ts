import type { Classification, RiskClass } from '@jinxed/contracts';

/**
 * Known actions (spec §8.3, §12, ADR-0010). Anything not listed here is an UNKNOWN action and is denied.
 * The category is the row of the autonomy matrix (§12) that governs the action.
 */
export const ACTION_CATEGORIES = [
  'read',
  'internal',
  'local_patch',
  'external_write',
  'issue_write',
  'pr_write',
  'review_publish',
  'merge',
  'security_patch',
  'release',
  'production_deploy',
  'governance',
  'protected_branch_bypass',
] as const;
export type ActionCategory = (typeof ACTION_CATEGORIES)[number];

export type ProjectRoleName =
  | 'project_owner'
  | 'project_admin'
  | 'operator'
  | 'contributor'
  | 'reviewer'
  | 'viewer'
  | 'auditor';

export interface ActionSpec {
  category: ActionCategory;
  /** Leaves the platform (provider write). External actions additionally need an ACTIVE project and an explicitly
   *  configured external action scope (§12 "externe Aktionen erst nach Aktivierung, Scope-Konfiguration"). */
  external: boolean;
  /** ADR-0010 protected operation: always external/operator approval, never autonomous. */
  protected: boolean;
  baseRisk: RiskClass;
  /** Human principals need one of these project roles. */
  roles: readonly ProjectRoleName[];
  /** Highest data classification the action may carry without additional approval. */
  maxClassification: Classification;
  /** Task-bound action types reject a null taskId (ADR-0012 deviation note). */
  requiresTask: boolean;
  /** Consumes budget: requires a known budget state (WP-04). */
  budgeted: boolean;
}

const ALL_ROLES: readonly ProjectRoleName[] = [
  'project_owner',
  'project_admin',
  'operator',
  'contributor',
  'reviewer',
  'viewer',
  'auditor',
];
const WRITERS: readonly ProjectRoleName[] = [
  'project_owner',
  'project_admin',
  'operator',
  'contributor',
];
const MANAGERS: readonly ProjectRoleName[] = ['project_owner', 'project_admin'];
const OPERATORS: readonly ProjectRoleName[] = ['project_owner', 'project_admin', 'operator'];

const spec = (
  category: ActionCategory,
  o: Partial<Omit<ActionSpec, 'category'>> = {},
): ActionSpec => ({
  category,
  external: false,
  protected: false,
  baseRisk: 'low',
  roles: WRITERS,
  maxClassification: 'restricted',
  requiresTask: false,
  budgeted: false,
  ...o,
});

export const ACTION_REGISTRY: Readonly<Record<string, ActionSpec>> = Object.freeze({
  'repo.read': spec('read', { roles: ALL_ROLES }),
  'artifact.read': spec('read', { roles: ALL_ROLES }),
  'context.read': spec('read', { roles: ALL_ROLES }),
  'internal.noop': spec('internal'),
  /** FAKE model call (WP-04): task-bound, needs a valid lease and an OPEN task budget with headroom. */
  'fake.model.invoke': spec('internal', { requiresTask: true, budgeted: true }),
  'report.write': spec('internal'),
  'workspace.patch.write': spec('local_patch'),
  'git.branch.push': spec('external_write', {
    external: true,
    baseRisk: 'medium',
    maxClassification: 'confidential',
  }),
  /** FAKE external write (records to a table only; WP-03 allows no real external writes). */
  'fake.external_write': spec('external_write', {
    external: true,
    baseRisk: 'medium',
    maxClassification: 'internal',
  }),
  'issue.create': spec('issue_write', { external: true, maxClassification: 'internal' }),
  'issue.update': spec('issue_write', { external: true, maxClassification: 'internal' }),
  /** WP-10: comment on an issue (same matrix row as issue writes). */
  'issue.comment': spec('issue_write', { external: true, maxClassification: 'internal' }),
  'pr.create': spec('pr_write', {
    external: true,
    baseRisk: 'medium',
    maxClassification: 'confidential',
  }),
  'pr.update': spec('pr_write', {
    external: true,
    baseRisk: 'medium',
    maxClassification: 'confidential',
  }),
  /** WP-10: comment on a pull request (PR write). */
  'pr.comment': spec('pr_write', { external: true, maxClassification: 'internal' }),
  'review.publish': spec('review_publish', { external: true, maxClassification: 'internal' }),
  'pr.merge': spec('merge', {
    external: true,
    baseRisk: 'high',
    roles: OPERATORS,
    maxClassification: 'confidential',
  }),
  'security.patch.apply': spec('security_patch', {
    external: true,
    baseRisk: 'high',
    roles: OPERATORS,
    maxClassification: 'confidential',
  }),
  'release.create': spec('release', {
    external: true,
    baseRisk: 'high',
    roles: OPERATORS,
    maxClassification: 'internal',
  }),
  'deploy.production': spec('production_deploy', {
    external: true,
    protected: true,
    baseRisk: 'critical',
    roles: MANAGERS,
    maxClassification: 'internal',
  }),
  'iam.modify': spec('governance', { protected: true, baseRisk: 'critical', roles: MANAGERS }),
  'secret.modify': spec('governance', { protected: true, baseRisk: 'critical', roles: MANAGERS }),
  'policy.modify': spec('governance', { protected: true, baseRisk: 'critical', roles: MANAGERS }),
  'autonomy.modify': spec('governance', { protected: true, baseRisk: 'critical', roles: MANAGERS }),
  'protected_tests.modify': spec('governance', {
    protected: true,
    baseRisk: 'critical',
    roles: MANAGERS,
  }),
  'ci.gates.modify': spec('governance', { protected: true, baseRisk: 'critical', roles: MANAGERS }),
  'git.branch.protection_bypass': spec('protected_branch_bypass', {
    external: true,
    protected: true,
    baseRisk: 'critical',
    roles: MANAGERS,
  }),
});

export const lookupAction = (action: string): ActionSpec | undefined =>
  Object.hasOwn(ACTION_REGISTRY, action) ? ACTION_REGISTRY[action] : undefined;
