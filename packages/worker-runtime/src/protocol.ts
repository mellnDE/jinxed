import { Type, type Static } from '@sinclair/typebox';

/**
 * Worker protocol v1 (WP-05, ADR-0020): HTTP between the execution plane (apps/worker) and the authenticated worker
 * gateway (apps/api, `/api/v1/worker/*`). Workers hold NO database, broker or storage credentials: the enrollment
 * token (one-time, admin-issued) is exchanged for a short-lived session secret, sent as `Authorization: Bearer`.
 * Identity, organization, project scope, attempt and zone are derived server-side from the session and the lease —
 * never from these payloads.
 */
const Uuid = Type.String({
  pattern: '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$',
});

export const ENROLLMENT_TOKEN_PREFIX = 'jxe_';
export const SESSION_TOKEN_PREFIX = 'jxw_';
/** 32 random bytes, base64url (43 chars), behind the prefix. */
export const ENROLLMENT_TOKEN_RE = /^jxe_[A-Za-z0-9_-]{43}$/; // secret-scan:allow regex source (token format), no value
export const SESSION_TOKEN_RE = /^jxw_[A-Za-z0-9_-]{43}$/; // secret-scan:allow regex source (token format), no value

export const SANDBOX_TIERS = ['fake', 'process', 'container', 'vm'] as const;
export type SandboxTier = (typeof SANDBOX_TIERS)[number];

export const WORKER_FAILURE_KINDS = [
  'TRANSIENT',
  'TIMEOUT',
  'PERMISSION_DENIED',
  'POLICY_DENIED',
  'BUSINESS_ERROR',
  'INTERNAL',
] as const;
export type WorkerFailureKind = (typeof WORKER_FAILURE_KINDS)[number];

export const EnrollRequest = Type.Object(
  {
    token: Type.String({ pattern: ENROLLMENT_TOKEN_RE.source }),
    name: Type.String({ pattern: '^[a-z0-9][a-z0-9._-]{0,62}$' }),
    capabilities: Type.Record(Type.String({ pattern: '^[a-z][a-z0-9_.]{0,40}$' }), Type.Unknown(), {
      maxProperties: 32,
    }),
  },
  { additionalProperties: false },
);
export type EnrollRequest = Static<typeof EnrollRequest>;

export const WorkerSession = Type.Object(
  { token: Type.String(), expiresAt: Type.String() },
  { additionalProperties: false },
);

export const EnrollResponse = Type.Object(
  {
    workerId: Uuid,
    organizationId: Uuid,
    projectIds: Type.Array(Uuid),
    sandboxTier: Type.Union(SANDBOX_TIERS.map((t) => Type.Literal(t))),
    session: WorkerSession,
  },
  { additionalProperties: false },
);
export type EnrollResponse = Static<typeof EnrollResponse>;

export const HeartbeatResponse = Type.Object(
  {
    status: Type.Union([Type.Literal('ACTIVE'), Type.Literal('DRAINING')]),
    projectIds: Type.Array(Uuid),
  },
  { additionalProperties: false },
);
export type HeartbeatResponse = Static<typeof HeartbeatResponse>;

export const AcquireRequest = Type.Object(
  {
    projectId: Type.Optional(Uuid),
    ttlSeconds: Type.Integer({ minimum: 5, maximum: 3600 }),
  },
  { additionalProperties: false },
);
export type AcquireRequest = Static<typeof AcquireRequest>;

export const LeaseRefBody = Type.Object(
  {
    projectId: Uuid,
    taskId: Uuid,
    attemptId: Uuid,
    fencingToken: Type.String({ pattern: '^[1-9][0-9]{0,17}$' }),
  },
  { additionalProperties: false },
);
export type LeaseRefBody = Static<typeof LeaseRefBody>;

export const TaskBrief = Type.Object(
  {
    title: Type.String(),
    kind: Type.String(),
    goal: Type.String(),
    details: Type.Union([Type.String(), Type.Null()]),
    acceptanceCriteria: Type.Array(Type.String()),
    timeoutSeconds: Type.Integer(),
    deadlineAt: Type.String(),
    /** WP-08 (additive): zones C (adversarial review) and D (arbitration) for verification attempts. */
    zone: Type.Union([
      Type.Literal('A_EXECUTION'),
      Type.Literal('B_BLIND'),
      Type.Literal('C_ADVERSARIAL'),
      Type.Literal('D_ARBITRATION'),
    ]),
    /**
     * WP-07 (additive, optional): the orchestration role the attempt runs in (`primary_orchestrator` plans,
     * `co_orchestrator` reviews a plan, plan steps carry their routed role) and the human answers to the Primary's
     * clarification questions. Server-derived from the task row / answered questions, never from worker input.
     * WP-08: verification attempts carry their verification role (`blind_reviewer`, `adversarial_reviewer`,
     * `arbiter`).
     */
    role: Type.Optional(Type.String({ maxLength: 40 })),
    answers: Type.Optional(
      Type.Array(
        Type.Object(
          { key: Type.String(), question: Type.String(), answer: Type.String() },
          { additionalProperties: false },
        ),
        { maxItems: 5 },
      ),
    ),
    /**
     * WP-06 (additive, optional): the task's sensitivity attributes, server-derived from the task row. The worker's
     * harness gate refuses a sensitive task for a harness whose capabilities are unverified (missing = sensitive).
     */
    classification: Type.Optional(Type.String({ maxLength: 40 })),
    riskClass: Type.Optional(Type.String({ maxLength: 20 })),
    requestedCapabilities: Type.Optional(
      Type.Array(Type.String({ maxLength: 100 }), { maxItems: 64 }),
    ),
    /** M2.5 (additive, optional): verification context, model/provider routing, and prior round rework feedback. */
    verificationRole: Type.Optional(Type.Union([Type.String({ maxLength: 40 }), Type.Null()])),
    verificationSubjectId: Type.Optional(Type.Union([Uuid, Type.Null()])),
    reviewRound: Type.Optional(
      Type.Union([Type.Integer({ minimum: 1, maximum: 20 }), Type.Null()]),
    ),
    allowedModels: Type.Optional(Type.Array(Type.String({ maxLength: 120 }), { maxItems: 100 })),
    inputArtifactRefs: Type.Optional(
      Type.Array(Type.String({ maxLength: 120 }), { maxItems: 256 }),
    ),
    providerConnectionId: Type.Optional(Type.Union([Uuid, Type.Null()])),
    authMode: Type.Optional(Type.String({ maxLength: 40 })),
    executionMode: Type.Optional(Type.String({ maxLength: 40 })),
    capabilityStatus: Type.Optional(Type.String({ maxLength: 40 })),
    allowOperatorAttested: Type.Optional(Type.Boolean()),
    reworkFeedback: Type.Optional(
      Type.Union([
        Type.Object(
          {
            reviewRound: Type.Integer({ minimum: 1, maximum: 20 }),
            previousAttemptId: Uuid,
            summary: Type.String({ maxLength: 2000 }),
            blockerClaims: Type.Array(Type.String({ maxLength: 1000 }), { maxItems: 50 }),
            suggestedFixes: Type.Array(Type.String({ maxLength: 1000 }), { maxItems: 50 }),
            reviewerNotes: Type.Array(Type.String({ maxLength: 1000 }), { maxItems: 50 }),
          },
          { additionalProperties: false },
        ),
        Type.Null(),
      ]),
    ),
  },
  { additionalProperties: false },
);
export type TaskBrief = Static<typeof TaskBrief>;

export const AcquireResponse = Type.Object(
  {
    lease: Type.Object(
      {
        ...LeaseRefBody.properties,
        attemptNo: Type.Integer(),
        expiresAt: Type.String(),
        grantedActions: Type.Array(Type.String()),
      },
      { additionalProperties: false },
    ),
    task: TaskBrief,
  },
  { additionalProperties: false },
);
export type AcquireResponse = Static<typeof AcquireResponse>;

export const LeaseHeartbeatRequest = Type.Object(
  { lease: LeaseRefBody, ttlSeconds: Type.Integer({ minimum: 5, maximum: 3600 }) },
  { additionalProperties: false },
);

export const LeaseOnlyRequest = Type.Object(
  { lease: LeaseRefBody },
  { additionalProperties: false },
);

export const ArtifactSubmitRequest = Type.Object(
  {
    lease: LeaseRefBody,
    name: Type.String({ pattern: '^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$' }),
    mimeType: Type.String({ maxLength: 100 }),
    contentBase64: Type.String({ maxLength: 1_400_000 }),
  },
  { additionalProperties: false },
);
export type ArtifactSubmitRequest = Static<typeof ArtifactSubmitRequest>;

export const ToolInvokeRequest = Type.Object(
  { lease: LeaseRefBody, tool: Type.String({ maxLength: 100 }), input: Type.Unknown() },
  { additionalProperties: false },
);
export type ToolInvokeRequest = Static<typeof ToolInvokeRequest>;

const UsageAmount = Type.Object(
  {
    tokens: Type.Integer({ minimum: 0, maximum: 1_000_000_000 }),
    costMicros: Type.Integer({ minimum: 0, maximum: 1_000_000_000_000 }),
  },
  { additionalProperties: false },
);

export const ARTIFACT_REF_RE =
  /^artifact:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export const ReportOutput = Type.Object(
  {
    summary: Type.String({ maxLength: 4000 }),
    artifacts: Type.Array(Type.String({ pattern: ARTIFACT_REF_RE.source }), { maxItems: 16 }),
    rejectedOutputs: Type.Array(
      Type.Object(
        {
          name: Type.String({ maxLength: 200 }),
          reason: Type.String({ pattern: '^[A-Z][A-Z0-9_]{0,63}$' }),
        },
        { additionalProperties: false },
      ),
      { maxItems: 16 },
    ),
    /**
     * WP-07 (additive, optional): the structured output of an orchestration attempt — a PlanProposal (Primary) or a
     * CoReviewVerdict (Co). UNTRUSTED data: accepted only on orchestration tasks, bounded by the report size limit and
     * validated against the v1 contracts by the orchestration service, never executed.
     */
    proposal: Type.Optional(Type.Unknown()),
  },
  { additionalProperties: false },
);
export type ReportOutput = Static<typeof ReportOutput>;

export const ReportRequest = Type.Object(
  {
    lease: LeaseRefBody,
    outcome: Type.Union([Type.Literal('succeeded'), Type.Literal('failed')]),
    /**
     * The worker's claims about its output — untrusted data, never instructions. Strict: reserved keys (`trust`,
     * `provenance`, …) are rejected; the gateway builds the stored result itself (review round 1, MAJOR 2).
     */
    output: Type.Optional(ReportOutput),
    criteria: Type.Optional(Type.Array(Type.Boolean(), { maxItems: 50 })),
    failureKind: Type.Optional(Type.Union(WORKER_FAILURE_KINDS.map((k) => Type.Literal(k)))),
    detail: Type.Optional(Type.String({ maxLength: 500 })),
    /** Actual usage of the attempt (null = unknown → the reservation is charged in full). */
    usage: Type.Union([UsageAmount, Type.Null()]),
  },
  { additionalProperties: false },
);
export type ReportRequest = Static<typeof ReportRequest>;

export const ReportResponse = Type.Object(
  {
    status: Type.Union([Type.Literal('applied'), Type.Literal('quarantined')]),
    taskState: Type.Union([Type.String(), Type.Null()]),
    reason: Type.Union([Type.String(), Type.Null()]),
  },
  { additionalProperties: false },
);
export type ReportResponse = Static<typeof ReportResponse>;

/** WP-08: zone C/D read of one candidate artifact of the attempt's verification run (after the blind lock). */
export const ArtifactReadRequest = Type.Object(
  { lease: LeaseRefBody, ref: Type.String({ pattern: ARTIFACT_REF_RE.source }) },
  { additionalProperties: false },
);
export type ArtifactReadRequest = Static<typeof ArtifactReadRequest>;
export const ArtifactReadResponse = Type.Object(
  {
    ref: Type.String(),
    name: Type.String(),
    mimeType: Type.String(),
    sha256: Type.String(),
    contentBase64: Type.String(),
  },
  { additionalProperties: false },
);
export type ArtifactReadResponse = Static<typeof ArtifactReadResponse>;

/** Byte limit of the JSON output summary a worker may report (the rest goes into artifacts). */
export const MAX_REPORT_OUTPUT_BYTES = 16 * 1024;

export const LlmChatMessage = Type.Object({
  role: Type.Union([
    Type.Literal('system'),
    Type.Literal('user'),
    Type.Literal('assistant'),
    Type.Literal('tool'),
  ]),
  content: Type.String({ maxLength: 200_000 }),
  toolCallId: Type.Optional(Type.String({ maxLength: 120 })),
  name: Type.Optional(Type.String({ maxLength: 80 })),
});
export type LlmChatMessage = Static<typeof LlmChatMessage>;

export const LlmToolDef = Type.Object({
  name: Type.String({ minLength: 1, maxLength: 80 }),
  description: Type.String({ maxLength: 1000 }),
  inputSchema: Type.Record(Type.String(), Type.Unknown()),
});
export type LlmToolDef = Static<typeof LlmToolDef>;

export const LlmChatRequest = Type.Object(
  {
    lease: LeaseRefBody,
    providerConnectionId: Uuid,
    model: Type.Optional(Type.String({ minLength: 1, maxLength: 120 })),
    messages: Type.Array(LlmChatMessage, { minItems: 1, maxItems: 100 }),
    tools: Type.Optional(Type.Array(LlmToolDef, { maxItems: 32 })),
    maxTokens: Type.Optional(Type.Integer({ minimum: 1, maximum: 65_536 })),
    temperature: Type.Optional(Type.Number({ minimum: 0, maximum: 2 })),
    jsonSchema: Type.Optional(Type.Record(Type.String(), Type.Unknown())),
  },
  { additionalProperties: false },
);
export type LlmChatRequest = Static<typeof LlmChatRequest>;

export const LlmChatResponse = Type.Object({
  content: Type.String(),
  toolCalls: Type.Array(
    Type.Object({
      id: Type.String(),
      name: Type.String(),
      arguments: Type.Record(Type.String(), Type.Unknown()),
    }),
  ),
  usage: Type.Object({
    inputTokens: Type.Union([Type.Integer({ minimum: 0 }), Type.Null()]),
    outputTokens: Type.Union([Type.Integer({ minimum: 0 }), Type.Null()]),
    source: Type.Union([Type.Literal('actual'), Type.Literal('unknown')]),
  }),
  model: Type.String(),
  finishReason: Type.String(),
});
export type LlmChatResponse = Static<typeof LlmChatResponse>;

export const LlmProxyTokenResponse = Type.Object({
  token: Type.String(),
  expiresAt: Type.String(),
});
export type LlmProxyTokenResponse = Static<typeof LlmProxyTokenResponse>;

export const WorkerMessageSendRequest = Type.Object(
  {
    lease: LeaseRefBody,
    message: Type.Record(Type.String(), Type.Unknown()),
  },
  { additionalProperties: false },
);
export type WorkerMessageSendRequest = Static<typeof WorkerMessageSendRequest>;

export const WorkerMessageSendResponse = Type.Object(
  {
    messageId: Uuid,
    status: Type.String(),
    replayed: Type.Boolean(),
  },
  { additionalProperties: false },
);
export type WorkerMessageSendResponse = Static<typeof WorkerMessageSendResponse>;

export const WorkerMessagePollRequest = Type.Object(
  {
    lease: LeaseRefBody,
  },
  { additionalProperties: false },
);
export type WorkerMessagePollRequest = Static<typeof WorkerMessagePollRequest>;

export const WorkerMessagePollResponse = Type.Object(
  {
    messages: Type.Array(Type.Record(Type.String(), Type.Unknown())),
  },
  { additionalProperties: false },
);
export type WorkerMessagePollResponse = Static<typeof WorkerMessagePollResponse>;

export const WorkerMessageAckRequest = Type.Object(
  {
    lease: LeaseRefBody,
    messageId: Uuid,
  },
  { additionalProperties: false },
);
export type WorkerMessageAckRequest = Static<typeof WorkerMessageAckRequest>;
