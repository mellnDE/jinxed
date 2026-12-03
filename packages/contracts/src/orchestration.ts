import { Type, type Static } from '@sinclair/typebox';
import { Classification, RiskClass, Sha256Hex, Uuid } from './common';

/**
 * Orchestration contracts v1 (WP-07, spec §5.1/§5.3/§7.1/§18 WP-07). ADDITIVE to the v1 freeze (ADR-0010/0012):
 * new schemas only, no existing schema changes.
 *
 * The Project Primary Orchestrator never issues system commands. Its ONLY output is a `PlanProposal`: a bounded DAG
 * of task steps (role, goal, acceptance criteria, budget, capabilities) with optional `toolActions` (the actions a
 * step intends to request through the Action Broker later), or a set of clarification questions. The proposal is
 * UNTRUSTED data: the orchestration service validates it against this contract, checks DAG/depth/budget/capability/
 * policy rules deterministically, lets the Co-Orchestrator review it, and only then materialises tasks through the
 * task engine. Identity, project, task and approval fields are deliberately absent (additionalProperties: false):
 * a proposal can neither target another project nor carry an approval.
 */
export const PLAN_STEP_ROLES = [
  'executor',
  'researcher',
  'qa',
  'security_analyst',
  'blind_reviewer',
  'adversarial_reviewer',
  'release_agent',
] as const;
export type PlanStepRole = (typeof PLAN_STEP_ROLES)[number];

const StepKey = Type.String({ pattern: '^[a-z][a-z0-9-]{0,39}$' });
const ActionName = Type.String({
  pattern: '^[a-z][a-z0-9_]*(\\.[a-z][a-z0-9_]*)+$',
  maxLength: 100,
});

export const PlanToolAction = Type.Object(
  {
    action: ActionName,
    resourceId: Type.String({ minLength: 1, maxLength: 300 }),
    riskClass: Type.Optional(RiskClass),
    classification: Type.Optional(Classification),
  },
  { additionalProperties: false },
);
export type PlanToolAction = Static<typeof PlanToolAction>;

export const PlanStep = Type.Object(
  {
    key: StepKey,
    /** Delegation parent (another step key); absent = direct child of the request task. */
    parent: Type.Optional(StepKey),
    role: Type.Union(PLAN_STEP_ROLES.map((r) => Type.Literal(r))),
    title: Type.String({ minLength: 1, maxLength: 300 }),
    kind: Type.Union([Type.Literal('general'), Type.Literal('software')]),
    goal: Type.String({ minLength: 1, maxLength: 20_000 }),
    details: Type.Optional(Type.String({ maxLength: 20_000 })),
    acceptanceCriteria: Type.Array(Type.String({ minLength: 1, maxLength: 2000 }), {
      minItems: 1,
      maxItems: 20,
    }),
    /** Dependency edges of the task DAG (step keys of the same plan). */
    dependsOn: Type.Optional(Type.Array(StepKey, { maxItems: 20, uniqueItems: true })),
    requestedCapabilities: Type.Optional(
      Type.Array(ActionName, { maxItems: 20, uniqueItems: true }),
    ),
    toolActions: Type.Optional(Type.Array(PlanToolAction, { maxItems: 10 })),
    budget: Type.Object(
      {
        tokens: Type.Integer({ minimum: 1, maximum: 1_000_000_000 }),
        costMicros: Type.Integer({ minimum: 0, maximum: 1_000_000_000_000 }),
      },
      { additionalProperties: false },
    ),
    required: Type.Optional(Type.Boolean()),
    priority: Type.Optional(Type.Integer({ minimum: 0, maximum: 100 })),
    riskClass: Type.Optional(RiskClass),
    classification: Type.Optional(Classification),
    timeoutSeconds: Type.Optional(Type.Integer({ minimum: 1, maximum: 86_400 })),
  },
  { additionalProperties: false },
);
export type PlanStep = Static<typeof PlanStep>;

export const PlanQuestion = Type.Object(
  { key: StepKey, text: Type.String({ minLength: 1, maxLength: 2000 }) },
  { additionalProperties: false },
);

export const PlanProposal = Type.Union(
  [
    Type.Object(
      {
        schemaVersion: Type.Literal(1),
        kind: Type.Literal('plan'),
        summary: Type.String({ maxLength: 2000 }),
        steps: Type.Array(PlanStep, { minItems: 1, maxItems: 50 }),
      },
      { additionalProperties: false },
    ),
    Type.Object(
      {
        schemaVersion: Type.Literal(1),
        kind: Type.Literal('questions'),
        questions: Type.Array(PlanQuestion, { minItems: 1, maxItems: 5 }),
      },
      { additionalProperties: false },
    ),
  ],
  { $id: 'PlanProposal' },
);
export type PlanProposal = Static<typeof PlanProposal>;
export type PlanProposalPlan = Extract<PlanProposal, { kind: 'plan' }>;

export const CO_REVIEW_DECISIONS = ['APPROVE', 'VETO', 'ESCALATE'] as const;
export type CoReviewDecision = (typeof CO_REVIEW_DECISIONS)[number];

/**
 * The Co-Orchestrator's verdict on exactly one plan revision, bound to the plan id AND the server-computed plan hash.
 * Untrusted output as well: it only counts when it comes from the co-review task the orchestration service created
 * for that plan (DB-bound, migration 0016) and the hash matches.
 */
export const CoReviewVerdict = Type.Object(
  {
    schemaVersion: Type.Literal(1),
    kind: Type.Literal('co_review'),
    planId: Uuid,
    planHash: Sha256Hex,
    decision: Type.Union(CO_REVIEW_DECISIONS.map((d) => Type.Literal(d))),
    reasonCodes: Type.Array(Type.String({ pattern: '^[A-Z][A-Z0-9_]{1,63}$' }), { maxItems: 10 }),
    comment: Type.Optional(Type.String({ maxLength: 2000 })),
  },
  { $id: 'CoReviewVerdict', additionalProperties: false },
);
export type CoReviewVerdict = Static<typeof CoReviewVerdict>;
