import { Type, type Static } from '@sinclair/typebox';
import type { Classification, RiskClass } from '@jinxed/contracts';
import { DateTime, Uuid } from './schemas';

/** WP-03 route schemas: policy, autonomy, kill switch, actions and approvals (API-level, not frozen contracts). */
const ActionName = Type.String({
  pattern: '^[a-z][a-z0-9_]*(\\.[a-z][a-z0-9_]*)+$',
  maxLength: 100,
});
/**
 * Canonical resource id (review WP-03 #2): `/`-separated non-empty segments, no `.`/`..` segments, no `%` or `\\`.
 * The policy engine enforces the same rule (isCanonicalResourceId) and DENIES anything else.
 */
const CANONICAL_RESOURCE = '^(?!(?:.*/)?\\.{1,2}(?:/|$))[A-Za-z0-9._:@-]+(?:/[A-Za-z0-9._:@-]+)*$';
const ResourceId = Type.String({ pattern: CANONICAL_RESOURCE, minLength: 1, maxLength: 300 });
const ReasonCode = Type.String({ pattern: '^[A-Z][A-Z0-9_]*$' });
export const RiskClassSchema = Type.Unsafe<RiskClass>(
  Type.Union(['low', 'medium', 'high', 'critical'].map((r) => Type.Literal(r))),
);
export const ClassificationSchema = Type.Unsafe<Classification>(
  Type.Union(['public', 'internal', 'confidential', 'restricted'].map((r) => Type.Literal(r))),
);
const Payload = Type.Record(Type.String({ maxLength: 100 }), Type.Unknown(), {
  maxProperties: 50,
});

export const PolicyDecisionSchema = Type.Object({
  effect: Type.Union([
    Type.Literal('ALLOW'),
    Type.Literal('DENY'),
    Type.Literal('REQUIRE_APPROVAL'),
  ]),
  policyRevision: Type.String(),
  reasonCodes: Type.Array(ReasonCode),
  obligations: Type.Array(Type.String()),
  expiresAt: Type.Optional(DateTime),
});

const actionFields = {
  action: ActionName,
  resourceId: ResourceId,
  resourceVersion: Type.Optional(Type.String({ minLength: 1, maxLength: 200 })),
  payload: Payload,
  riskClass: Type.Optional(RiskClassSchema),
  classification: Type.Optional(ClassificationSchema),
  taskId: Type.Optional(Type.Union([Uuid, Type.Null()])),
};

export const SimulateBody = Type.Object(actionFields, { additionalProperties: false });
export type SimulateBody = Static<typeof SimulateBody>;

export const SimulationResult = Type.Object({
  decision: PolicyDecisionSchema,
  effectiveRisk: Type.Union([RiskClassSchema, Type.Null()]),
  category: Type.Union([Type.String(), Type.Null()]),
  trace: Type.Array(
    Type.Object({
      stage: Type.String(),
      outcome: Type.String(),
      reasonCodes: Type.Array(Type.String()),
      obligations: Type.Array(Type.String()),
    }),
  ),
});

export const ActionSubmitBody = Type.Object(
  {
    ...actionFields,
    approvalId: Type.Optional(Uuid),
    approvalTtlSeconds: Type.Optional(Type.Integer({ minimum: 1, maximum: 86_400 })),
  },
  { additionalProperties: false },
);
export type ActionSubmitBody = Static<typeof ActionSubmitBody>;

export const ApprovalRequestBody = Type.Object(
  {
    ...actionFields,
    approvalTtlSeconds: Type.Optional(Type.Integer({ minimum: 1, maximum: 86_400 })),
  },
  { additionalProperties: false },
);
export type ApprovalRequestBody = Static<typeof ApprovalRequestBody>;

export const ApprovalStatus = Type.Union(
  ['requested', 'approved', 'denied', 'expired', 'revoked', 'consumed'].map((s) => Type.Literal(s)),
);
export const Approval = Type.Object({
  id: Uuid,
  action: Type.String(),
  resourceId: Type.String(),
  resourceVersion: Type.Union([Type.String(), Type.Null()]),
  payloadHash: Type.String(),
  policyRevision: Type.String(),
  riskClass: Type.String(),
  obligations: Type.Array(Type.String()),
  reasonCodes: Type.Array(Type.String()),
  requestedBy: Uuid,
  status: ApprovalStatus,
  expiresAt: DateTime,
  decidedBy: Type.Union([Uuid, Type.Null()]),
  decidedAt: Type.Union([DateTime, Type.Null()]),
  version: Type.Integer(),
  createdAt: DateTime,
  payloadPreview: Type.Union([Type.Record(Type.String(), Type.Unknown()), Type.Null()], {
    description:
      'The exact payload this approval is bound to (canonical JSON re-hashes to payloadHash), for governance changes ' +
      'whose payloads carry no secrets; null for every other action (decide by the bound hash only).',
  }),
});
export const ApprovalParams = Type.Object({ projectId: Uuid, approvalId: Uuid });
export const ApprovalListQuery = Type.Object(
  { status: Type.Optional(ApprovalStatus) },
  { additionalProperties: false },
);
export const DecideBody = Type.Object(
  { note: Type.Optional(Type.String({ maxLength: 500 })) },
  { additionalProperties: false },
);
export type DecideBody = Static<typeof DecideBody>;

export const Execution = Type.Object({
  id: Uuid,
  action: Type.String(),
  resourceId: Type.String(),
  idempotencyKey: Type.String(),
  executor: Type.String(),
  status: Type.String(),
  result: Type.Record(Type.String(), Type.Unknown()),
  approvalId: Type.Union([Uuid, Type.Null()]),
  policyRevision: Type.String(),
  createdAt: DateTime,
});
export const ActionExecuted = Type.Object({
  status: Type.Literal('executed'),
  replayed: Type.Boolean(),
  decision: PolicyDecisionSchema,
  execution: Execution,
});
export const ActionPendingApproval = Type.Object({
  status: Type.Literal('approval_required'),
  decision: PolicyDecisionSchema,
  approval: Approval,
});

const ExternalScope = Type.Object(
  {
    enabled: Type.Boolean(),
    targets: Type.Array(
      Type.String({
        pattern: `^(?=[a-z][a-z0-9_-]{0,31}:)${CANONICAL_RESOURCE.slice(1)}`,
        maxLength: 200,
      }),
      {
        maxItems: 50,
      },
    ),
  },
  { additionalProperties: false },
);
export const AutonomyView = Type.Object({
  preset: Type.String(),
  presetVersion: Type.Integer(),
  revision: Type.Integer(),
  externalActionScope: ExternalScope,
  presets: Type.Array(
    Type.Object({
      id: Type.String(),
      version: Type.Integer(),
      status: Type.String(),
      unavailableReason: Type.Optional(Type.String()),
      matrix: Type.Record(Type.String(), Type.String()),
    }),
  ),
});
export const PatchAutonomy = Type.Object(
  {
    preset: Type.String({ maxLength: 40 }),
    externalActionScope: Type.Optional(ExternalScope),
    approvalId: Type.Optional(Uuid),
  },
  { additionalProperties: false },
);
export type PatchAutonomy = Static<typeof PatchAutonomy>;

export const KillSwitchBody = Type.Object(
  { engaged: Type.Boolean(), reason: Type.String({ minLength: 1, maxLength: 500 }) },
  { additionalProperties: false },
);
export type KillSwitchBody = Static<typeof KillSwitchBody>;
export const KillSwitchView = Type.Object({ engaged: Type.Boolean(), revision: Type.Integer() });

export const PolicyBindingView = Type.Object({
  level: Type.String(),
  target: Type.Union([Type.String(), Type.Null()]),
  policyId: Uuid,
  revision: Type.Integer(),
});
export const EffectivePolicy = Type.Object({
  engineVersion: Type.String(),
  policyRevision: Type.String(),
  checkPath: Type.Array(Type.String()),
  hardDenies: Type.Array(Type.String()),
  autonomy: Type.Object({
    preset: Type.String(),
    presetVersion: Type.Integer(),
    revision: Type.Integer(),
    externalActionScope: ExternalScope,
  }),
  killSwitch: Type.Union([KillSwitchView, Type.Null()]),
  bindings: Type.Union([Type.Array(PolicyBindingView), Type.Null()]),
});

export const CreateBinding = Type.Object(
  {
    level: Type.Union(['project', 'repo', 'task', 'action'].map((l) => Type.Literal(l))),
    target: Type.Optional(Type.String({ pattern: '^[A-Za-z0-9._:/@*-]{1,300}$' })),
    name: Type.String({ pattern: '^[a-z0-9][a-z0-9-]{1,62}$' }),
    /** Rule language v1 document (ADR-0016); null unbinds the slot. */
    document: Type.Union([Type.Record(Type.String(), Type.Unknown()), Type.Null()]),
    approvalId: Type.Optional(Uuid),
  },
  { additionalProperties: false },
);
export type CreateBinding = Static<typeof CreateBinding>;
export const BindingCreated = Type.Object({
  bindingId: Uuid,
  bindingRevision: Type.Integer(),
  policyId: Type.Union([Uuid, Type.Null()]),
  policyRevision: Type.String(),
  governance: Type.Union([Type.Literal('direct_tightening'), Type.Literal('approved_loosening')]),
});
