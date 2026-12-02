import { Type, type Static } from '@sinclair/typebox';
import { RiskClass, Sha256Hex, Uuid, Identifier, IsoDateTime } from './common';

/** Deterministic policy contract (spec §8.3). Unknown action/context → DENY. */
export const ActionRequest = Type.Object(
  {
    principalId: Identifier,
    organizationId: Uuid,
    projectId: Uuid,
    /** Nullable deviation from §8.3: project-level actions (e.g. activate, kill switch) have no task; ADR-0012. */
    taskId: Type.Union([Uuid, Type.Null()]),
    attemptId: Type.Union([Uuid, Type.Null()]),
    action: Type.String({ pattern: '^[a-z][a-z0-9_]*(\\.[a-z][a-z0-9_]*)+$', maxLength: 100 }),
    resourceId: Type.String({ minLength: 1, maxLength: 300 }),
    resourceVersion: Type.Optional(Type.String({ maxLength: 200 })),
    payloadHash: Sha256Hex,
    riskClass: RiskClass,
    classification: Type.String({ maxLength: 40 }),
    idempotencyKey: Type.String({ minLength: 8, maxLength: 200 }),
  },
  { $id: 'ActionRequest', additionalProperties: false },
);
export type ActionRequest = Static<typeof ActionRequest>;

export const POLICY_EFFECTS = ['ALLOW', 'DENY', 'REQUIRE_APPROVAL'] as const;
export type PolicyEffect = (typeof POLICY_EFFECTS)[number];

export const PolicyDecision = Type.Object(
  {
    effect: Type.Union(POLICY_EFFECTS.map((e) => Type.Literal(e))),
    policyRevision: Type.String({ minLength: 1 }),
    reasonCodes: Type.Array(Type.String({ pattern: '^[A-Z][A-Z0-9_]*$' })),
    obligations: Type.Array(Type.String()),
    expiresAt: Type.Optional(IsoDateTime),
  },
  { $id: 'PolicyDecision', additionalProperties: false },
);
export type PolicyDecision = Static<typeof PolicyDecision>;

/** Restrictiveness order: DENY > REQUIRE_APPROVAL > ALLOW (spec §8.3). */
export const EFFECT_RANK: Record<PolicyEffect, number> = { ALLOW: 0, REQUIRE_APPROVAL: 1, DENY: 2 };

export const AUTONOMY_PRESETS = ['observe', 'assist', 'supervised', 'autonomous', 'yolo'] as const;
export type AutonomyPreset = (typeof AUTONOMY_PRESETS)[number];
