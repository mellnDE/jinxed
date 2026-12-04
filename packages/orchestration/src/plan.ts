import { canonicalJson, payloadDigest } from '@jinxed/audit';
import { createHash } from 'node:crypto';
import { lookupAction } from '@jinxed/policy-engine';
import {
  isValid,
  PlanProposal,
  type PlanProposalPlan,
  type PlanStep,
  type PlanToolAction,
} from '@jinxed/contracts';

/**
 * Deterministic validation of a Primary Orchestrator's PlanProposal (WP-07, spec §5.1, §7.1, §7.2, §8.3).
 *
 * The proposal is UNTRUSTED data (it is model output). It is checked in this order and every failure is a reason code
 * (never free text from the proposal):
 *   1. contract (PlanProposal v1, strict — no identity/project/approval fields can exist);
 *   2. DAG: unique keys, known parents/dependencies, no self-edge, no cycle over parent ∪ dependsOn, no dependency
 *      between an ancestor and its descendant (that would deadlock completion);
 *   3. quotas: plan size (profile `maxPlanSteps`, project `maxSubtasks` minus delegations already under the request),
 *      delegation depth (request depth + plan nesting ≤ `maxDelegationDepth`);
 *   4. budget: Σ top-level step budgets ≤ the request's remaining budget; Σ children ≤ their parent step's budget;
 *   5. capabilities: a step requests ⊆ its parent's capabilities (the request's for top-level steps); every intended
 *      tool action is one of the step's requested capabilities;
 *   6. policy: every intended tool action is evaluated by the policy engine AS THE AGENT (no lease, the step's
 *      capabilities) — a DENY rejects the plan (approvals stay due at execution time).
 * Allocation of the routed roles (assignments, capabilities, trust, residency, model family, quotas) is checked
 * separately (allocation.ts) because it needs the registry.
 */
export interface PlanLimits {
  requestDepth: number;
  maxDelegationDepth: number;
  maxSubtasks: number;
  existingDelegations: number;
  maxPlanSteps?: number | undefined;
  remainingBudget: { tokens: number; costMicros: number };
  requestCapabilities: readonly string[];
  /** The request's own project: a tool action may not name another project's resources. */
  projectId?: string | undefined;
}

const PROJECT_REF_RE = /(?:^|\/)project:([0-9a-fA-F-]{36})(?:\/|$)/g;
/** Governance/protected actions (§8.3, ADR-0010) are never part of an agent plan, whatever the policy says. */
export function isPlanForbiddenAction(action: string): boolean {
  const spec = lookupAction(action);
  return !spec || spec.protected || spec.category === 'governance';
}

export type PolicyVerdict = 'ALLOW' | 'REQUIRE_APPROVAL' | 'DENY';
export type ToolActionCheck = (step: PlanStep, action: PlanToolAction) => PolicyVerdict;

export type PlanValidation =
  | {
      ok: true;
      plan: PlanProposalPlan;
      hash: string;
      order: PlanStep[];
      depths: Map<string, number>;
    }
  | { ok: false; plan: PlanProposalPlan | null; hash: string | null; reasons: string[] };

export type ParsedProposal =
  | { kind: 'plan'; plan: PlanProposalPlan }
  | { kind: 'questions'; questions: { key: string; text: string }[] }
  | { kind: 'invalid'; reasons: string[] };

export const MAX_PROPOSAL_BYTES = 16 * 1024;

/** Server-computed plan hash: sha256 over the canonical JSON of the validated plan (the Co verdict binds to it). */
export function planHash(plan: PlanProposalPlan): string {
  return createHash('sha256').update(canonicalJson(plan)).digest('hex');
}

export const proposalDigest = (proposal: unknown): string => payloadDigest(proposal ?? null);

export function parseProposal(proposal: unknown): ParsedProposal {
  if (proposal === undefined || proposal === null)
    return { kind: 'invalid', reasons: ['PROPOSAL_MISSING'] };
  let size: number;
  try {
    size = Buffer.byteLength(JSON.stringify(proposal));
  } catch {
    return { kind: 'invalid', reasons: ['PROPOSAL_INVALID'] };
  }
  if (size > MAX_PROPOSAL_BYTES) return { kind: 'invalid', reasons: ['PROPOSAL_TOO_LARGE'] };
  if (!isValid(PlanProposal, proposal)) return { kind: 'invalid', reasons: ['SCHEMA_INVALID'] };
  if (proposal.kind === 'questions') {
    const keys = new Set(proposal.questions.map((q) => q.key));
    if (keys.size !== proposal.questions.length) {
      return { kind: 'invalid', reasons: ['DUPLICATE_QUESTION_KEY'] };
    }
    return { kind: 'questions', questions: proposal.questions.map((q) => ({ ...q })) };
  }
  return { kind: 'plan', plan: proposal };
}

const add = (
  r: { tokens: number; costMicros: number },
  b: { tokens: number; costMicros: number },
) => ({
  tokens: r.tokens + b.tokens,
  costMicros: r.costMicros + b.costMicros,
});
const exceeds = (
  a: { tokens: number; costMicros: number },
  lim: { tokens: number; costMicros: number },
) => a.tokens > lim.tokens || a.costMicros > lim.costMicros;

export function validatePlan(
  plan: PlanProposalPlan,
  limits: PlanLimits,
  checkToolAction: ToolActionCheck,
): PlanValidation {
  const reasons = new Set<string>();
  const hash = planHash(plan);
  const steps = plan.steps;
  const byKey = new Map<string, PlanStep>();
  for (const s of steps) {
    if (byKey.has(s.key)) reasons.add('DUPLICATE_STEP_KEY');
    byKey.set(s.key, s);
  }
  // --- 2. structure
  for (const s of steps) {
    if (s.parent !== undefined) {
      if (s.parent === s.key) reasons.add('SELF_DEPENDENCY');
      else if (!byKey.has(s.parent)) reasons.add('UNKNOWN_PARENT');
    }
    for (const d of s.dependsOn ?? []) {
      if (d === s.key) reasons.add('SELF_DEPENDENCY');
      else if (!byKey.has(d)) reasons.add('UNKNOWN_DEPENDENCY');
    }
  }
  if (reasons.size > 0) return { ok: false, plan, hash, reasons: [...reasons].sort() };
  // Kahn over parent → child and dependency → dependent edges: parents/dependencies are created first.
  const indeg = new Map<string, number>(steps.map((s) => [s.key, 0]));
  const out = new Map<string, string[]>(steps.map((s) => [s.key, []]));
  const edge = (from: string, to: string) => {
    out.get(from)!.push(to);
    indeg.set(to, (indeg.get(to) ?? 0) + 1);
  };
  for (const s of steps) {
    if (s.parent !== undefined) edge(s.parent, s.key);
    for (const d of s.dependsOn ?? []) edge(d, s.key);
  }
  const ready = steps.filter((s) => indeg.get(s.key) === 0).map((s) => s.key);
  const order: PlanStep[] = [];
  while (ready.length > 0) {
    const k = ready.shift()!;
    order.push(byKey.get(k)!);
    for (const n of out.get(k)!) {
      indeg.set(n, indeg.get(n)! - 1);
      if (indeg.get(n) === 0) ready.push(n);
    }
  }
  if (order.length !== steps.length) return { ok: false, plan, hash, reasons: ['DAG_CYCLE'] };
  // Depth (plan nesting) and ancestry.
  const depths = new Map<string, number>();
  const ancestors = new Map<string, Set<string>>();
  for (const s of order) {
    const p = s.parent;
    depths.set(s.key, p === undefined ? 1 : depths.get(p)! + 1);
    ancestors.set(s.key, p === undefined ? new Set() : new Set([p, ...ancestors.get(p)!]));
  }
  for (const s of steps) {
    for (const d of s.dependsOn ?? []) {
      if (ancestors.get(s.key)!.has(d) || ancestors.get(d)!.has(s.key))
        reasons.add('DEPENDS_ON_ANCESTOR');
    }
  }
  // --- 3. quotas
  if (limits.maxPlanSteps !== undefined && steps.length > limits.maxPlanSteps)
    reasons.add('MAX_PLAN_STEPS');
  if (limits.existingDelegations + steps.length > limits.maxSubtasks) reasons.add('MAX_SUBTASKS');
  const maxDepth = Math.max(...depths.values());
  if (limits.requestDepth + maxDepth > limits.maxDelegationDepth)
    reasons.add('MAX_DELEGATION_DEPTH');
  // --- 4. budget
  let top = { tokens: 0, costMicros: 0 };
  const childSums = new Map<string, { tokens: number; costMicros: number }>();
  for (const s of steps) {
    if (s.parent === undefined) top = add(top, s.budget);
    else
      childSums.set(
        s.parent,
        add(childSums.get(s.parent) ?? { tokens: 0, costMicros: 0 }, s.budget),
      );
  }
  if (exceeds(top, limits.remainingBudget)) reasons.add('BUDGET_EXCEEDED');
  for (const [k, sum] of childSums)
    if (exceeds(sum, byKey.get(k)!.budget)) reasons.add('BUDGET_EXCEEDED');
  // --- 5. capabilities
  for (const s of steps) {
    const caps = s.requestedCapabilities ?? [];
    const parentCaps =
      s.parent === undefined
        ? limits.requestCapabilities
        : (byKey.get(s.parent)!.requestedCapabilities ?? []);
    if (caps.some((c) => !parentCaps.includes(c))) reasons.add('CAPABILITY_NOT_INHERITED');
    for (const a of s.toolActions ?? []) {
      if (!caps.includes(a.action)) reasons.add('TOOL_ACTION_NOT_REQUESTED');
    }
  }
  // --- 5b. forbidden tools and cross-project targets (independent of the policy outcome)
  for (const s of steps) {
    for (const a of s.toolActions ?? []) {
      if (isPlanForbiddenAction(a.action)) reasons.add('FORBIDDEN_TOOL_ACTION');
      if (limits.projectId !== undefined) {
        for (const m of a.resourceId.matchAll(PROJECT_REF_RE)) {
          if (m[1]!.toLowerCase() !== limits.projectId.toLowerCase())
            reasons.add('CROSS_PROJECT_TARGET');
        }
      }
    }
  }
  // --- 6. policy (only for otherwise well-formed tool actions)
  for (const s of steps) {
    for (const a of s.toolActions ?? []) {
      if (!(s.requestedCapabilities ?? []).includes(a.action)) continue;
      let v: PolicyVerdict;
      try {
        v = checkToolAction(s, a);
      } catch {
        v = 'DENY'; // fail closed
      }
      if (v === 'DENY') reasons.add('POLICY_DENIED');
    }
  }
  if (reasons.size > 0) return { ok: false, plan, hash, reasons: [...reasons].sort() };
  return { ok: true, plan, hash, order, depths };
}
