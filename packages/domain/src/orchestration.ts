/**
 * Orchestration profile (spec §5.1, §5.3). A profile is valid when both the Primary and the Co-Orchestrator are
 * configured; they are always separate instances at runtime (separate principals, sessions and contexts — WP-07,
 * migration 0016). Harness/model identifiers are not validated against a live registry before WP-06; they are
 * reported as `unverified`.
 *
 * WP-07 (additive, optional): `allocation` — the per-revision allocation policy used for the Co-Orchestrator binding
 * and dynamic agent allocation (§5.1 DYNAMIC: capabilities, trust, residency, model family, quotas).
 */
export const PROFILE_KINDS = ['development', 'research', 'security', 'release', 'general'] as const;
export type ProfileKind = (typeof PROFILE_KINDS)[number];

export interface OrchestratorBinding {
  harness: string;
  modelFamily: string;
}

export const TRUST_LEVELS = ['low', 'standard', 'high'] as const;
export type TrustLevel = (typeof TRUST_LEVELS)[number];
export const TRUST_RANK: Record<TrustLevel, number> = { low: 0, standard: 1, high: 2 };

export interface AllocationPolicy {
  /** The Co-Orchestrator (and reviewer roles) MUST use another model family than the Primary. */
  requireIndependentCoFamily?: boolean;
  /** Minimum trust level of any allocated agent definition. */
  minTrust?: TrustLevel;
  /** Allowed data-residency regions of allocated agents (empty/absent = any). */
  residency?: string[];
  /** Upper bound on the steps of one plan (on top of the project budget quotas). */
  maxPlanSteps?: number;
}

export interface OrchestrationConfig {
  primary: OrchestratorBinding | null;
  coOrchestrator: OrchestratorBinding | null;
  verificationProfile: string | null;
  allocation?: AllocationPolicy;
}

export interface ConfigValidation {
  valid: boolean;
  problems: string[];
}

/** Profiles whose kind makes an independent Co model family mandatory (§5.3 "MUSS bei entsprechendem Profil"). */
export const INDEPENDENT_CO_KINDS: readonly ProfileKind[] = ['security', 'release'];

export function requiresIndependentCo(c: OrchestrationConfig, kind?: string): boolean {
  return (
    c.allocation?.requireIndependentCoFamily === true ||
    (kind !== undefined && (INDEPENDENT_CO_KINDS as readonly string[]).includes(kind))
  );
}

export function validateOrchestrationConfig(
  c: OrchestrationConfig,
  kind?: string,
): ConfigValidation {
  const problems: string[] = [];
  if (!c.primary) problems.push('primary orchestrator not configured');
  if (!c.coOrchestrator) problems.push('co-orchestrator not configured');
  if (
    c.primary &&
    c.coOrchestrator &&
    requiresIndependentCo(c, kind) &&
    c.primary.modelFamily === c.coOrchestrator.modelFamily
  ) {
    problems.push('co-orchestrator must use a different model family than the primary');
  }
  const a = c.allocation;
  if (a?.maxPlanSteps !== undefined && (a.maxPlanSteps < 1 || a.maxPlanSteps > 50)) {
    problems.push('allocation.maxPlanSteps must be between 1 and 50');
  }
  return { valid: problems.length === 0, problems };
}
