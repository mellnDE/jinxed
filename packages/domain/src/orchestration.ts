/**
 * Orchestration profile skeleton (spec §5.1). A profile is valid when both the Primary and the Co-Orchestrator are
 * configured; they must be separate bindings (independent instances are started at runtime, §5.3).
 * Harness/model identifiers are not validated against a registry yet (WP-06); they are reported as `unverified`.
 */
export const PROFILE_KINDS = ['development', 'research', 'security', 'release', 'general'] as const;
export type ProfileKind = (typeof PROFILE_KINDS)[number];

export interface OrchestratorBinding {
  harness: string;
  modelFamily: string;
}

export interface OrchestrationConfig {
  primary: OrchestratorBinding | null;
  coOrchestrator: OrchestratorBinding | null;
  verificationProfile: string | null;
}

export interface ConfigValidation {
  valid: boolean;
  problems: string[];
}

export function validateOrchestrationConfig(c: OrchestrationConfig): ConfigValidation {
  const problems: string[] = [];
  if (!c.primary) problems.push('primary orchestrator not configured');
  if (!c.coOrchestrator) problems.push('co-orchestrator not configured');
  return { valid: problems.length === 0, problems };
}
