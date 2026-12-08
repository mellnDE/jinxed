import type { PlanStep } from '@jinxed/contracts';
import { TRUST_RANK, type AllocationPolicy, type TrustLevel } from '@jinxed/domain';

/**
 * Dynamic agent allocation for plan steps (WP-07, spec §5.1 assignment modes, §5.3 capabilities from documented
 * interfaces, §14). Deterministic and pure: the caller loads the registry rows in its scoped transaction; the
 * database re-checks quotas and DEDICATED exclusivity when the instance is created (jinxed.agent_instance_allocate).
 *
 * Per routed role the project needs an ACTIVE assignment (else ROLE_NOT_ASSIGNED):
 *   SHARED_TEMPLATE / DEDICATED → exactly the referenced definition, which must still satisfy every constraint;
 *   DYNAMIC → every ACTIVE definition of the org that satisfies the constraints; the choice is deterministic
 *             (highest trust, then fewest active instances, then ref).
 * Constraints: requested capabilities ⊆ definition capabilities; trust ≥ max(profile minTrust, classification floor);
 * residency (profile regions ∩ definition regions ≠ ∅ when the profile restricts regions); reviewer roles use a model
 * family different from the Primary's when the profile requires independence; instance quota; a definition
 * DEDICATED to another project is never used.
 * Steps are the EFFECTIVE steps from validatePlan (classification/risk never below the request's), so the trust floor
 * cannot be lowered by the plan (review WP-07 MAJOR 1).
 * Capability evidence (§5.3 "Capabilities stammen aus dokumentierter Schnittstelle und Contract-Tests, nicht aus
 * Selbsteinschätzung"; §9 "Capability `unverified` nie für sensible Aufgaben"): a definition whose capability status is
 * `unverified` (self-declared, no contract-test evidence) is eligible ONLY for steps that request no capability, are
 * classified public/internal, have risk class low and are not reviewer roles; otherwise CAPABILITY_UNVERIFIED (the
 * database re-checks the same rule on insert, migration 0018). `fake` (the FakeHarness,
 * covered by the repository's contract tests) counts as evidenced for development.
 */
import type { CapabilityStatus } from '@jinxed/contracts';

export interface AgentDefinitionRow {
  id: string;
  ref: string;
  harness: string;
  model_family: string;
  capabilities: string[];
  capability_status: CapabilityStatus;
  trust_level: TrustLevel;
  regions: string[];
  max_instances: number;
}

export interface AssignmentRow {
  role: string;
  mode: 'SHARED_TEMPLATE' | 'DEDICATED' | 'DYNAMIC';
  agent_definition_ref: string | null;
}

export interface DefinitionUsage {
  activeInstances: number;
  /** Active instances of this definition in OTHER projects. */
  boundElsewhere: boolean;
  /** An active DEDICATED instance of this definition exists in another project. */
  dedicatedElsewhere: boolean;
}

export interface AllocationContext {
  assignments: readonly AssignmentRow[];
  definitions: readonly AgentDefinitionRow[];
  usage: ReadonlyMap<string, DefinitionUsage>;
  /** role → definition ids that already have an ACTIVE instance in this project for that role. */
  existing: ReadonlyMap<string, ReadonlySet<string>>;
  policy: AllocationPolicy;
  independentReviewers: boolean;
  primaryModelFamily: string;
  /** Project-level opt-in permitting operator_attested harnesses (ADR-0026). */
  allowOperatorAttested?: boolean;
}

export interface Allocation {
  stepKey: string;
  role: string;
  mode: AssignmentRow['mode'];
  definitionId: string;
}

export type AllocationResult =
  { ok: true; allocations: Allocation[] } | { ok: false; reasons: string[] };

export const REVIEWER_ROLES = [
  'blind_reviewer',
  'adversarial_reviewer',
  'security_analyst',
] as const;

const CLASSIFICATION_TRUST: Record<string, TrustLevel> = {
  public: 'low',
  internal: 'low',
  confidential: 'standard',
  restricted: 'high',
};

export function requiredTrust(
  policy: AllocationPolicy,
  classification: string | undefined,
): TrustLevel {
  const byClass = CLASSIFICATION_TRUST[classification ?? 'internal'] ?? 'high';
  const min = policy.minTrust ?? 'low';
  return TRUST_RANK[byClass] >= TRUST_RANK[min] ? byClass : min;
}

/** Reason code of the first violated constraint, or null when the definition can serve the step. */
export function definitionProblem(
  d: AgentDefinitionRow,
  step: PlanStep,
  ctx: AllocationContext,
  planned: ReadonlyMap<string, number>,
): string | null {
  const caps = step.requestedCapabilities ?? [];
  if (caps.some((c) => !d.capabilities.includes(c))) return 'CAPABILITY_UNSUPPORTED';
  const capOk =
    d.capability_status === 'fake' ||
    d.capability_status === 'validated' ||
    (d.capability_status === 'operator_attested' && Boolean(ctx.allowOperatorAttested));
  if (
    !capOk &&
    (caps.length > 0 ||
      !['public', 'internal'].includes(step.classification ?? 'internal') ||
      (step.riskClass ?? 'low') !== 'low' ||
      // WP-06: reviewer roles are sensitive by themselves (same rule as migration 0018 harness_sensitive_role)
      (REVIEWER_ROLES as readonly string[]).includes(step.role))
  ) {
    return 'CAPABILITY_UNVERIFIED';
  }
  const need = requiredTrust(ctx.policy, step.classification);
  if (TRUST_RANK[d.trust_level] < TRUST_RANK[need]) return 'TRUST_INSUFFICIENT';
  const residency = ctx.policy.residency ?? [];
  if (residency.length > 0 && !d.regions.some((r) => residency.includes(r)))
    return 'RESIDENCY_MISMATCH';
  if (
    ctx.independentReviewers &&
    (REVIEWER_ROLES as readonly string[]).includes(step.role) &&
    d.model_family === ctx.primaryModelFamily
  ) {
    return 'REVIEWER_NOT_INDEPENDENT';
  }
  const u = ctx.usage.get(d.id);
  if (u?.dedicatedElsewhere) return 'DEFINITION_DEDICATED_ELSEWHERE';
  const reuse = ctx.existing.get(step.role)?.has(d.id) ?? false;
  if (!reuse) {
    const active = (u?.activeInstances ?? 0) + (planned.get(d.id) ?? 0);
    if (active >= d.max_instances) return 'QUOTA_EXHAUSTED';
  }
  return null;
}

export function allocateSteps(
  steps: readonly PlanStep[],
  ctx: AllocationContext,
): AllocationResult {
  const reasons = new Set<string>();
  const allocations: Allocation[] = [];
  // New instances this plan would create, per definition (quota), keyed role|definition to count each once.
  const created = new Set<string>();
  const planned = new Map<string, number>();
  const note = (role: string, defId: string) => {
    const k = `${role}|${defId}`;
    if (created.has(k) || (ctx.existing.get(role)?.has(defId) ?? false)) return;
    created.add(k);
    planned.set(defId, (planned.get(defId) ?? 0) + 1);
  };
  for (const step of steps) {
    const asg = ctx.assignments.find((a) => a.role === step.role);
    if (!asg) {
      reasons.add('ROLE_NOT_ASSIGNED');
      continue;
    }
    if (asg.mode === 'DYNAMIC') {
      const candidates = ctx.definitions
        .filter((d) => definitionProblem(d, step, ctx, planned) === null)
        .sort(
          (a, b) =>
            TRUST_RANK[b.trust_level] - TRUST_RANK[a.trust_level] ||
            (ctx.usage.get(a.id)?.activeInstances ?? 0) -
              (ctx.usage.get(b.id)?.activeInstances ?? 0) ||
            (a.ref < b.ref ? -1 : a.ref > b.ref ? 1 : 0),
        );
      const pick = candidates[0];
      if (!pick) {
        reasons.add('NO_ELIGIBLE_AGENT');
        continue;
      }
      note(step.role, pick.id);
      allocations.push({
        stepKey: step.key,
        role: step.role,
        mode: 'DYNAMIC',
        definitionId: pick.id,
      });
      continue;
    }
    const def = ctx.definitions.find((d) => d.ref === asg.agent_definition_ref);
    if (!def) {
      reasons.add('DEFINITION_UNAVAILABLE');
      continue;
    }
    const problem = definitionProblem(def, step, ctx, planned);
    // A DEDICATED definition must not be in use by another project at all (any mode).
    const p =
      problem ??
      (asg.mode === 'DEDICATED' && ctx.usage.get(def.id)?.boundElsewhere
        ? 'DEFINITION_DEDICATED_ELSEWHERE'
        : null);
    if (p) {
      reasons.add(p);
      continue;
    }
    note(step.role, def.id);
    allocations.push({ stepKey: step.key, role: step.role, mode: asg.mode, definitionId: def.id });
  }
  return reasons.size > 0 ? { ok: false, reasons: [...reasons].sort() } : { ok: true, allocations };
}
