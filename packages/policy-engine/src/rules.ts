import { Type, type Static } from '@sinclair/typebox';
import { TypeCompiler } from '@sinclair/typebox/compiler';
import {
  CLASSIFICATION_RANK,
  type ActionRequest,
  type Classification,
  type RiskClass,
} from '@jinxed/contracts';

/**
 * Policy rule language v1 (ADR-0016). A policy document is DATA (JSON), never code: an ordered-insensitive list of
 * rules, each with an effect, an action matcher and optional conditions. Documents are validated strictly
 * (unknown fields → invalid → the whole binding fails closed).
 */
export const POLICY_LEVELS = ['org', 'workspace', 'project', 'repo', 'task', 'action'] as const;
export type PolicyLevel = (typeof POLICY_LEVELS)[number];

const RiskLit = Type.Union(['low', 'medium', 'high', 'critical'].map((r) => Type.Literal(r)));
const ClassLit = Type.Union(
  ['public', 'internal', 'confidential', 'restricted'].map((r) => Type.Literal(r)),
);
const Code = Type.String({ pattern: '^[A-Z][A-Z0-9_]{2,63}$' });
/** Exact action, prefix pattern `git.*`, or `*`. */
const ActionPattern = Type.String({
  pattern: '^(\\*|[a-z][a-z0-9_]*(\\.[a-z0-9_]+)*(\\.\\*)?)$',
  maxLength: 100,
});

export const PolicyRule = Type.Object(
  {
    id: Type.String({ pattern: '^[a-z0-9][a-z0-9-]{0,62}$' }),
    effect: Type.Union([
      Type.Literal('ALLOW'),
      Type.Literal('DENY'),
      Type.Literal('REQUIRE_APPROVAL'),
    ]),
    actions: Type.Array(ActionPattern, { minItems: 1, maxItems: 50, uniqueItems: true }),
    reasonCode: Code,
    obligations: Type.Optional(Type.Array(Code, { maxItems: 10, uniqueItems: true })),
    when: Type.Optional(
      Type.Object(
        {
          riskAtLeast: Type.Optional(RiskLit),
          classificationAtLeast: Type.Optional(ClassLit),
          principalKinds: Type.Optional(
            Type.Array(
              Type.Union(['human', 'agent', 'service', 'worker'].map((k) => Type.Literal(k))),
              { minItems: 1, uniqueItems: true },
            ),
          ),
          resourcePrefix: Type.Optional(Type.String({ minLength: 1, maxLength: 300 })),
        },
        { additionalProperties: false },
      ),
    ),
  },
  { additionalProperties: false },
);
export type PolicyRule = Static<typeof PolicyRule>;

export const PolicyDocument = Type.Object(
  {
    schemaVersion: Type.Literal(1),
    rules: Type.Array(PolicyRule, { maxItems: 200 }),
  },
  { additionalProperties: false, $id: 'PolicyDocument' },
);
export type PolicyDocument = Static<typeof PolicyDocument>;

const checker = TypeCompiler.Compile(PolicyDocument);

/** Segment characters of a resource id. `%` (percent-encoding) and `\\` are never allowed. */
const RESOURCE_SEGMENT = /^[A-Za-z0-9._:@-]+$/;

/**
 * Canonical resource id (review WP-03 #2): `/`-separated segments, none empty (no `//`, no leading/trailing `/`),
 * none `.` or `..`, only RESOURCE_SEGMENT characters (so no percent-encoded forms or backslashes), length 1..300.
 * Prefix matching is only defined on canonical ids; the engine DENIES non-canonical requests (fail closed).
 */
export function isCanonicalResourceId(id: unknown): id is string {
  if (typeof id !== 'string' || id.length < 1 || id.length > 300) return false;
  return id.split('/').every((seg) => seg !== '.' && seg !== '..' && RESOURCE_SEGMENT.test(seg));
}

/** Segment-aware containment: `fake:sink` contains `fake:sink` and `fake:sink/x`, never `fake:sinkX`. */
export function resourceWithin(resourceId: string, prefix: string): boolean {
  return resourceId === prefix || resourceId.startsWith(`${prefix}/`);
}

function documentProblem(doc: PolicyDocument): string | null {
  const ids = doc.rules.map((r) => r.id);
  if (new Set(ids).size !== ids.length) return 'duplicate rule id';
  for (const r of doc.rules) {
    if (r.when?.resourcePrefix !== undefined && !isCanonicalResourceId(r.when.resourcePrefix)) {
      return `rule ${r.id}: resourcePrefix is not a canonical resource id`;
    }
  }
  return null;
}

export function parsePolicyDocument(raw: unknown): PolicyDocument | null {
  if (!checker.Check(raw)) return null;
  return documentProblem(raw) === null ? raw : null;
}

export function policyDocumentErrors(raw: unknown): string[] {
  if (checker.Check(raw)) {
    const problem = documentProblem(raw);
    return problem === null ? [] : [problem];
  }
  return [...checker.Errors(raw)].slice(0, 5).map((e) => `${e.path || '/'}: ${e.message}`);
}

/** A policy revision bound at a level (target: repo resource prefix, task id or action name for lower levels). */
export interface BoundPolicy {
  level: PolicyLevel;
  target: string | null;
  policyId: string;
  revision: number;
  document: PolicyDocument;
}

export const RISK_RANK: Record<RiskClass, number> = { low: 0, medium: 1, high: 2, critical: 3 };
export const maxRisk = (...r: RiskClass[]): RiskClass =>
  r.reduce((a, b) => (RISK_RANK[b] > RISK_RANK[a] ? b : a), 'low' as RiskClass);

export function actionMatches(pattern: string, action: string): boolean {
  if (pattern === '*') return true;
  if (pattern.endsWith('.*')) return action.startsWith(pattern.slice(0, -1));
  return pattern === action;
}

export function bindingApplies(b: BoundPolicy, req: ActionRequest): boolean {
  switch (b.level) {
    case 'org':
    case 'workspace':
    case 'project':
      return true;
    case 'repo':
      return b.target !== null && resourceWithin(req.resourceId, b.target);
    case 'task':
      return b.target !== null && req.taskId === b.target;
    case 'action':
      return b.target !== null && actionMatches(b.target, req.action);
  }
}

export function ruleMatches(
  rule: PolicyRule,
  req: ActionRequest,
  facts: { risk: RiskClass; principalKind: string },
): boolean {
  if (!rule.actions.some((p) => actionMatches(p, req.action))) return false;
  const w = rule.when;
  if (!w) return true;
  if (w.riskAtLeast && RISK_RANK[facts.risk] < RISK_RANK[w.riskAtLeast as RiskClass]) return false;
  if (w.classificationAtLeast) {
    const c = req.classification as Classification;
    const rank = Object.hasOwn(CLASSIFICATION_RANK, c) ? CLASSIFICATION_RANK[c] : 99;
    if (rank < CLASSIFICATION_RANK[w.classificationAtLeast as Classification]) return false;
  }
  if (w.principalKinds && !(w.principalKinds as string[]).includes(facts.principalKind))
    return false;
  if (w.resourcePrefix && !resourceWithin(req.resourceId, w.resourcePrefix)) return false;
  return true;
}
