import { createHash } from 'node:crypto';
import {
  CLASSIFICATION_RANK,
  EFFECT_RANK,
  type ActionRequest,
  type Classification,
  type PolicyDecision,
  type PolicyEffect,
  type RiskClass,
} from '@jinxed/contracts';
import {
  lookupAction,
  type ActionCategory,
  type ActionSpec,
  type ProjectRoleName,
} from './actions';
import {
  bindingApplies,
  isCanonicalResourceId,
  maxRisk,
  resourceWithin,
  RISK_RANK,
  ruleMatches,
  type BoundPolicy,
  type PolicyRule,
} from './rules';

export const ENGINE_VERSION = '1';

/** The deterministic check path of spec §8.3, in this exact order. */
export const CHECK_PATH = [
  'AUTHN',
  'SCOPE_MEMBERSHIP',
  'HARD_DENY',
  'RULES',
  'ROLE_CAPABILITY',
  'CLASSIFICATION_REGION',
  'BUDGET_LEASE',
  'RISK',
  'OBLIGATIONS',
] as const;
export type CheckStage = (typeof CHECK_PATH)[number];

/** Autonomy matrix cell (§12): how a preset treats an action category. */
export type PresetCell = 'allow' | 'approval' | 'policy' | 'external_approval' | 'deny';

export interface AutonomyLayer {
  preset: string;
  presetVersion: number;
  /** Profile revision (0 = implicit default). Part of the policy revision. */
  revision: number;
  /** Presets that are defined but not enabled (autonomous/yolo before G13) are refused here as well. */
  available: boolean;
  matrix: Readonly<Record<ActionCategory, PresetCell>>;
  externalActionScope: { enabled: boolean; targets: readonly string[] };
}

export type PrincipalKind = 'human' | 'agent' | 'service' | 'worker';

/** Server-derived evaluation context. NOTHING in here may come from the request payload. */
export interface PolicyContext {
  principal: {
    id: string;
    kind: PrincipalKind;
    authenticated: boolean;
    /** Active project roles of a human principal in the scoped project (empty = no membership). */
    projectRoles: readonly ProjectRoleName[];
    /** Agent/service principals: explicit, short-lived capability grants (WP-05). */
    capabilities: readonly string[];
  };
  scope: { organizationId: string; projectId: string };
  project: { lifecycle: string };
  /** null = autonomy profile could not be loaded → fail closed. */
  autonomy: AutonomyLayer | null;
  /** null = policy bindings could not be loaded → fail closed. */
  bindings: readonly BoundPolicy[] | null;
  /** null = unknown → fail closed. */
  killSwitch: { engaged: boolean } | null;
  budget: 'within' | 'exceeded' | 'unavailable';
  lease: 'valid' | 'stale' | 'missing' | 'unavailable';
  residency?: { allowedRegions: readonly string[]; executionRegion: string | null };
  /** Optional (e.g. LLM) classifier suggestion: may raise the risk, never lower it. */
  classifierHint?: RiskClass;
  now: Date;
}

export interface StageResult {
  stage: CheckStage;
  outcome: 'PASS' | 'DENY' | 'REQUIRE_APPROVAL' | 'SKIPPED';
  reasonCodes: string[];
  obligations: string[];
}

export interface Evaluation {
  decision: PolicyDecision;
  trace: StageResult[];
  effectiveRisk: RiskClass | null;
  category: ActionCategory | null;
}

/**
 * Immutable hard-denies (ADR-0010). Code, not data: no policy document, preset or override can remove them.
 */
export interface HardDeny {
  readonly code: string;
  applies(req: ActionRequest, ctx: PolicyContext): boolean;
}
export const HARD_DENIES: readonly HardDeny[] = Object.freeze([
  Object.freeze({
    code: 'HARD_DENY_PROTECTED_BRANCH_BYPASS',
    applies: (r: ActionRequest) =>
      r.action === 'git.branch.protection_bypass' || r.action.startsWith('git.branch.protection_'),
  }),
  Object.freeze({
    code: 'HARD_DENY_POLICY_SELF_MODIFICATION',
    applies: (r: ActionRequest, c: PolicyContext) =>
      c.principal.kind !== 'human' &&
      ['policy.', 'autonomy.', 'killswitch.', 'approval.'].some((p) => r.action.startsWith(p)),
  }),
  Object.freeze({
    code: 'HARD_DENY_AUDIT_DISABLE',
    applies: (r: ActionRequest) =>
      r.action.startsWith('audit.') && !['audit.read', 'audit.verify'].includes(r.action),
  }),
  Object.freeze({
    code: 'HARD_DENY_SELF_ELEVATION',
    applies: (r: ActionRequest, c: PolicyContext) =>
      (r.action.startsWith('iam.') || r.action.startsWith('authz.')) &&
      (r.resourceId === `principal:${c.principal.id}` || r.resourceId === c.principal.id),
  }),
]);

const DECISION_TTL_MS = 5 * 60_000;

function canonical(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(canonical);
  if (v && typeof v === 'object') {
    return Object.fromEntries(
      Object.keys(v)
        .sort()
        .map((k) => [k, canonical((v as Record<string, unknown>)[k])]),
    );
  }
  return v;
}

/**
 * Policy revision: digest over everything that determines the RULES outcome (engine version, autonomy profile
 * revision + preset + matrix + external scope, every bound policy revision). Any change yields a new revision,
 * which invalidates approvals bound to the old one (§8.3).
 */
export function policyRevision(autonomy: AutonomyLayer, bindings: readonly BoundPolicy[]): string {
  const material = {
    engine: ENGINE_VERSION,
    autonomy,
    bindings: [...bindings]
      .map((b) => ({
        level: b.level,
        target: b.target,
        policyId: b.policyId,
        revision: b.revision,
      }))
      .sort((a, b) =>
        `${a.level}|${a.target}|${a.policyId}`.localeCompare(
          `${b.level}|${b.target}|${b.policyId}`,
        ),
      ),
  };
  const h = createHash('sha256')
    .update(JSON.stringify(canonical(material)))
    .digest('hex');
  return `pr1:${h.slice(0, 32)}`;
}

class Collector {
  readonly trace: StageResult[] = [];
  denied = false;
  add(
    stage: CheckStage,
    outcome: StageResult['outcome'],
    reasons: string[],
    obligations: string[] = [],
  ) {
    this.trace.push({ stage, outcome, reasonCodes: reasons, obligations });
    if (outcome === 'DENY') this.denied = true;
  }
}

const roleOk = (spec: ActionSpec, roles: readonly ProjectRoleName[]) =>
  roles.some((r) => spec.roles.includes(r));

/** RULES stage: preset layer + org/workspace/project/repo/task/action bindings. Pure. */
function evaluateRules(
  req: ActionRequest,
  ctx: PolicyContext,
  spec: ActionSpec,
  autonomy: AutonomyLayer,
  bindings: readonly BoundPolicy[],
  risk: RiskClass,
): { outcome: 'PASS' | 'DENY' | 'REQUIRE_APPROVAL'; reasons: string[]; obligations: string[] } {
  const deny: string[] = [];
  const approval: string[] = [];
  const obligations: string[] = [];
  let allowedByBinding = false;

  if (!autonomy.available) deny.push('PRESET_UNAVAILABLE');
  // Lifecycle: paused/archived projects start no new non-read work; external actions need an ACTIVE project.
  const lc = ctx.project.lifecycle;
  if (spec.category !== 'read' && !['DRAFT', 'CONFIGURED', 'ACTIVE'].includes(lc)) {
    deny.push('PROJECT_NOT_RUNNABLE');
  }
  if (spec.external) {
    if (lc !== 'ACTIVE') deny.push('PROJECT_NOT_ACTIVE');
    const ext = autonomy.externalActionScope;
    if (!ext.enabled) deny.push('EXTERNAL_ACTIONS_NOT_ENABLED');
    else if (!ext.targets.some((t) => resourceWithin(req.resourceId, t))) {
      deny.push('RESOURCE_OUTSIDE_EXTERNAL_SCOPE');
    }
  }
  if (spec.requiresTask && req.taskId === null) deny.push('TASK_REQUIRED');

  const cell = autonomy.matrix[spec.category];
  switch (cell) {
    case 'deny':
      deny.push('PRESET_DENIES');
      break;
    case 'approval':
      approval.push('PRESET_REQUIRES_APPROVAL');
      break;
    case 'external_approval':
      approval.push('PRESET_REQUIRES_EXTERNAL_APPROVAL');
      obligations.push('EXTERNAL_APPROVAL');
      break;
    case 'allow':
    case 'policy':
      break;
    default:
      deny.push('PRESET_CELL_UNKNOWN');
  }

  const facts = { risk, principalKind: ctx.principal.kind };
  for (const b of bindings) {
    if (!bindingApplies(b, req)) continue;
    for (const rule of b.document.rules as PolicyRule[]) {
      if (!ruleMatches(rule, req, facts)) continue;
      if (rule.effect === 'DENY') deny.push(rule.reasonCode);
      else if (rule.effect === 'REQUIRE_APPROVAL') {
        approval.push(rule.reasonCode);
        obligations.push(...(rule.obligations ?? []));
      } else allowedByBinding = true;
    }
  }

  if (deny.length > 0) return { outcome: 'DENY', reasons: deny, obligations: [] };
  if (cell === 'policy' && !allowedByBinding && approval.length === 0) {
    // "policy-gesteuert" without an explicit policy grant: a human decides (never a silent ALLOW).
    approval.push('POLICY_CONTROLLED_DEFAULT_APPROVAL');
  }
  if (approval.length > 0) return { outcome: 'REQUIRE_APPROVAL', reasons: approval, obligations };
  return {
    outcome: 'PASS',
    reasons: [cell === 'policy' ? 'POLICY_ALLOW' : 'PRESET_ALLOW'],
    obligations,
  };
}

/**
 * Deterministic, side-effect-free evaluation along CHECK_PATH. DENY short-circuits (later stages are SKIPPED);
 * REQUIRE_APPROVAL accumulates. Result: DENY > REQUIRE_APPROVAL > ALLOW. Any exception → DENY (fail closed).
 */
export function evaluate(req: ActionRequest, ctx: PolicyContext): Evaluation {
  try {
    return evaluateUnsafe(req, ctx);
  } catch {
    return {
      decision: {
        effect: 'DENY',
        policyRevision: 'unavailable',
        reasonCodes: ['POLICY_ENGINE_ERROR'],
        obligations: [],
      },
      trace: [],
      effectiveRisk: null,
      category: null,
    };
  }
}

function evaluateUnsafe(req: ActionRequest, ctx: PolicyContext): Evaluation {
  const c = new Collector();
  const spec = lookupAction(req.action);
  const revision =
    ctx.autonomy && ctx.bindings ? policyRevision(ctx.autonomy, ctx.bindings) : 'unavailable';
  const risk = maxRisk(
    req.riskClass,
    spec?.baseRisk ?? 'critical',
    ...(ctx.classifierHint ? [ctx.classifierHint] : []),
  );

  const stages: Record<CheckStage, () => void> = {
    AUTHN: () => {
      if (!ctx.principal.authenticated || !ctx.principal.id)
        c.add('AUTHN', 'DENY', ['UNAUTHENTICATED']);
      else if (req.principalId !== ctx.principal.id) c.add('AUTHN', 'DENY', ['PRINCIPAL_MISMATCH']);
      else c.add('AUTHN', 'PASS', []);
    },
    SCOPE_MEMBERSHIP: () => {
      if (
        req.organizationId !== ctx.scope.organizationId ||
        req.projectId !== ctx.scope.projectId
      ) {
        c.add('SCOPE_MEMBERSHIP', 'DENY', ['SCOPE_MISMATCH']);
      } else if (!isCanonicalResourceId(req.resourceId)) {
        // `a/../b`, `a//b`, `%2e`, `\\` … would evade segment-wise DENY bindings → fail closed.
        c.add('SCOPE_MEMBERSHIP', 'DENY', ['RESOURCE_ID_NOT_CANONICAL']);
      } else if (ctx.principal.kind === 'human' && ctx.principal.projectRoles.length === 0) {
        c.add('SCOPE_MEMBERSHIP', 'DENY', ['NOT_A_MEMBER']);
      } else c.add('SCOPE_MEMBERSHIP', 'PASS', []);
    },
    HARD_DENY: () => {
      const hits = HARD_DENIES.filter((h) => h.applies(req, ctx)).map((h) => h.code);
      if (ctx.killSwitch === null) hits.push('KILL_SWITCH_STATE_UNAVAILABLE');
      else if (ctx.killSwitch.engaged && spec?.category !== 'read')
        hits.push('KILL_SWITCH_ENGAGED');
      c.add('HARD_DENY', hits.length ? 'DENY' : 'PASS', hits);
    },
    RULES: () => {
      if (!spec) return c.add('RULES', 'DENY', ['UNKNOWN_ACTION']);
      if (!ctx.autonomy || !ctx.bindings) return c.add('RULES', 'DENY', ['POLICY_UNAVAILABLE']);
      // A repo binding or an external scope target that is not canonical cannot be matched reliably → fail closed.
      if (
        ctx.bindings.some((b) => b.level === 'repo' && !isCanonicalResourceId(b.target)) ||
        ctx.autonomy.externalActionScope.targets.some((t) => !isCanonicalResourceId(t))
      ) {
        return c.add('RULES', 'DENY', ['POLICY_TARGET_NOT_CANONICAL']);
      }
      const r = evaluateRules(req, ctx, spec, ctx.autonomy, ctx.bindings, risk);
      c.add('RULES', r.outcome, r.reasons, r.obligations);
    },
    ROLE_CAPABILITY: () => {
      const p = ctx.principal;
      if (p.kind === 'human') {
        c.add(
          'ROLE_CAPABILITY',
          roleOk(spec!, p.projectRoles) ? 'PASS' : 'DENY',
          roleOk(spec!, p.projectRoles) ? [] : ['ROLE_REQUIRED'],
        );
      } else if (p.kind === 'agent') {
        const ok = p.capabilities.includes(req.action);
        c.add('ROLE_CAPABILITY', ok ? 'PASS' : 'DENY', ok ? [] : ['CAPABILITY_MISSING']);
      } else c.add('ROLE_CAPABILITY', 'DENY', ['PRINCIPAL_KIND_NOT_ALLOWED']);
    },
    CLASSIFICATION_REGION: () => {
      const cls = req.classification as Classification;
      if (!Object.hasOwn(CLASSIFICATION_RANK, cls)) {
        return c.add('CLASSIFICATION_REGION', 'DENY', ['UNKNOWN_CLASSIFICATION']);
      }
      const res = ctx.residency;
      if (
        res &&
        res.allowedRegions.length > 0 &&
        !res.allowedRegions.includes(res.executionRegion ?? '')
      ) {
        return c.add('CLASSIFICATION_REGION', 'DENY', ['REGION_NOT_ALLOWED']);
      }
      const over = CLASSIFICATION_RANK[cls] - CLASSIFICATION_RANK[spec!.maxClassification];
      if (over <= 0) return c.add('CLASSIFICATION_REGION', 'PASS', []);
      if (spec!.external && cls === 'restricted') {
        return c.add('CLASSIFICATION_REGION', 'DENY', ['CLASSIFICATION_EXCEEDS_ACTION']);
      }
      c.add('CLASSIFICATION_REGION', 'REQUIRE_APPROVAL', ['CLASSIFICATION_REQUIRES_APPROVAL']);
    },
    BUDGET_LEASE: () => {
      const reasons: string[] = [];
      if (spec!.budgeted && ctx.budget !== 'within') {
        reasons.push(ctx.budget === 'exceeded' ? 'BUDGET_EXCEEDED' : 'BUDGET_UNAVAILABLE');
      }
      if (req.taskId !== null && ctx.lease !== 'valid') {
        reasons.push(ctx.lease === 'unavailable' ? 'LEASE_UNAVAILABLE' : 'LEASE_INVALID');
      }
      c.add('BUDGET_LEASE', reasons.length ? 'DENY' : 'PASS', reasons);
    },
    RISK: () => {
      if (RISK_RANK[risk] >= RISK_RANK.critical) {
        c.add('RISK', 'REQUIRE_APPROVAL', ['RISK_CRITICAL'], ['EXTERNAL_APPROVAL']);
      } else if (RISK_RANK[risk] >= RISK_RANK.high) {
        c.add('RISK', 'REQUIRE_APPROVAL', ['RISK_HIGH']);
      } else c.add('RISK', 'PASS', []);
    },
    OBLIGATIONS: () => {
      const obligations: string[] = [];
      const reasons: string[] = [];
      if (spec!.protected) {
        reasons.push('PROTECTED_OPERATION');
        obligations.push('EXTERNAL_APPROVAL');
      }
      if (
        spec!.category === 'merge' ||
        spec!.category === 'security_patch' ||
        spec!.category === 'release'
      ) {
        obligations.push('VERIFICATION_GATES');
      }
      c.add('OBLIGATIONS', reasons.length ? 'REQUIRE_APPROVAL' : 'PASS', reasons, obligations);
    },
  };

  for (const stage of CHECK_PATH) {
    if (c.denied) c.add(stage, 'SKIPPED', []);
    else stages[stage]();
  }

  const effective: PolicyEffect = c.denied
    ? 'DENY'
    : c.trace.some((t) => t.outcome === 'REQUIRE_APPROVAL')
      ? 'REQUIRE_APPROVAL'
      : 'ALLOW';
  const relevant = c.trace.filter((t) =>
    effective === 'DENY'
      ? t.outcome === 'DENY'
      : effective === 'REQUIRE_APPROVAL'
        ? t.outcome === 'REQUIRE_APPROVAL'
        : t.outcome === 'PASS',
  );
  const reasonCodes = [...new Set(relevant.flatMap((t) => t.reasonCodes))];
  const obligations =
    effective === 'DENY' ? [] : [...new Set(c.trace.flatMap((t) => t.obligations))].sort();
  return {
    decision: {
      effect: effective,
      policyRevision: revision,
      reasonCodes: reasonCodes.length
        ? reasonCodes
        : [effective === 'ALLOW' ? 'ALLOWED' : 'DENIED'],
      obligations,
      expiresAt: new Date(ctx.now.getTime() + DECISION_TTL_MS).toISOString(),
    },
    trace: c.trace,
    effectiveRisk: spec ? risk : null,
    category: spec?.category ?? null,
  };
}

/** True when `a` is at least as restrictive as `b` (DENY > REQUIRE_APPROVAL > ALLOW). */
export const atLeastAsRestrictive = (a: PolicyEffect, b: PolicyEffect) =>
  EFFECT_RANK[a] >= EFFECT_RANK[b];
