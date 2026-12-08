import { Type, type Static } from '@sinclair/typebox';
import { IsoDateTime, Uuid } from './common';
import { AUTH_MODES, CAPABILITY_STATUSES, EXECUTION_MODES } from './harness';

export const HARNESS_NAMES = [
  'fake',
  'anthropic-api',
  'openai-api',
  'gemini-api',
  'ollama',
  'vllm',
  'openai-compat',
  'pi',
  'codex',
  'claude-code',
  'antigravity',
  'gemini-cli',
  'opencode',
  'mcp-bridge',
] as const;
export type HarnessName = (typeof HARNESS_NAMES)[number];

export const VERIFICATION_PROFILES = ['standard', 'critical', 'peer_review', 'council'] as const;
export type VerificationProfileName = (typeof VERIFICATION_PROFILES)[number];

export const ReworkFeedback = Type.Object(
  {
    reviewRound: Type.Integer({ minimum: 1, maximum: 20 }),
    previousAttemptId: Uuid,
    summary: Type.String({ minLength: 1, maxLength: 2000 }),
    blockerClaims: Type.Array(Type.String({ maxLength: 1000 }), { maxItems: 50 }),
    suggestedFixes: Type.Array(Type.String({ maxLength: 1000 }), { maxItems: 50 }),
    reviewerNotes: Type.Array(Type.String({ maxLength: 1000 }), { maxItems: 50 }),
  },
  { $id: 'ReworkFeedback', additionalProperties: false },
);
export type ReworkFeedback = Static<typeof ReworkFeedback>;

export const ProviderConnectionSummary = Type.Object(
  {
    id: Uuid,
    organizationId: Uuid,
    name: Type.String({ minLength: 1, maxLength: 80 }),
    harness: Type.Union(HARNESS_NAMES.map((h) => Type.Literal(h))),
    authMode: Type.Union(AUTH_MODES.map((m) => Type.Literal(m))),
    executionMode: Type.Union(EXECUTION_MODES.map((m) => Type.Literal(m))),
    capabilityStatus: Type.Union(CAPABILITY_STATUSES.map((c) => Type.Literal(c))),
    baseUrl: Type.Union([Type.String({ maxLength: 500 }), Type.Null()]),
    defaultModel: Type.Union([Type.String({ maxLength: 120 }), Type.Null()]),
    allowedModels: Type.Array(Type.String({ maxLength: 120 }), { maxItems: 100 }),
    region: Type.Union([Type.String({ maxLength: 64 }), Type.Null()]),
    enabled: Type.Boolean(),
    hasSecret: Type.Boolean(),
    operatorTermsAck: Type.Boolean(),
    version: Type.Optional(Type.Integer({ minimum: 1 })),
    createdAt: IsoDateTime,
    updatedAt: IsoDateTime,
  },
  { $id: 'ProviderConnectionSummary', additionalProperties: false },
);
export type ProviderConnectionSummary = Static<typeof ProviderConnectionSummary>;
