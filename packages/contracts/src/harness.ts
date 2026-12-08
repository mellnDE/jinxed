import { Type, type Static } from '@sinclair/typebox';
import { ArtifactRef, ClaimRef, Uuid, IsoDateTime } from './common';
import type { AgentMessage } from './agent-message';

/** Native harness adapter contract (spec §6.1). Optional ops must fail with UNSUPPORTED, not no-op. */
export const HarnessCapabilities = Type.Object(
  {
    streaming: Type.Boolean(),
    resume: Type.Boolean(),
    interrupt: Type.Boolean(),
    mediatedTools: Type.Boolean(),
    nativeApprovals: Type.Boolean(),
    usage: Type.Boolean(),
    artifactExport: Type.Boolean(),
    nativeSubagents: Type.Boolean(),
    isolationMode: Type.Union([
      Type.Literal('external-sandbox'),
      Type.Literal('provider-boundary'),
      Type.Literal('unverified'),
    ]),
  },
  { $id: 'HarnessCapabilities', additionalProperties: false },
);
export type HarnessCapabilities = Static<typeof HarnessCapabilities>;

/** How credentials/sessions are supplied for an agent or provider connection (ADR-0026). */
export const AUTH_MODES = [
  'fake',
  'api_key',
  'local_no_auth',
  'operator_cli_session',
  'mcp_bridge',
] as const;
export type AuthMode = (typeof AUTH_MODES)[number];

/** How an agent harness executes inference/tool loops (ADR-0026). */
export const EXECUTION_MODES = [
  'in_process',
  'proxy_api',
  'headless_cli',
  'interactive_bridge',
] as const;
export type ExecutionMode = (typeof EXECUTION_MODES)[number];

/** Evidence level backing a provider/harness capability claim (ADR-0022, ADR-0026). */
export const CAPABILITY_STATUSES = [
  'fake',
  'unverified',
  'operator_attested',
  'validated',
] as const;
export type CapabilityStatus = (typeof CAPABILITY_STATUSES)[number];

/** Structured rejection feedback forwarded to the next attempt after CHANGES_REQUESTED. */
export interface ReworkFeedbackData {
  reviewRound: number;
  previousAttemptId: string;
  summary: string;
  blockerClaims: string[];
  suggestedFixes: string[];
  reviewerNotes: string[];
}

/** How a capability claim is known (docs/integrations/capabilities.md). */
export type CapabilityEvidence = 'documented' | 'tested' | 'unsupported' | 'unverified';

export interface HealthStatus {
  status: 'healthy' | 'degraded' | 'unavailable';
  detail?: string;
  checkedAt: string;
}

export interface AgentConfig {
  organizationId: string;
  projectId: string;
  taskId: string;
  attemptId: string;
  sessionId: string;
  role: string;
  /** Opaque sandbox handle from the worker runtime; never a host path chosen by the agent. */
  sandboxHandle: string;
  allowedModels: string[];
  allowedTools: string[];
  inputArtifactRefs: string[];
  budget: { maxTokens: number | null; maxCostMicros: number | null };
  deadline: string;
  /** Scoped, short-lived credential references only. Never global secrets. */
  credentialRefs: string[];
  /** Auth mode granted for this run (defaults to api_key / fake depending on harness). */
  authMode?: AuthMode;
  /** Execution mode granted for this run. */
  executionMode?: ExecutionMode;
  /** Capability evidence level backing this run (`unverified`, `operator_attested`, `validated`, `fake`). */
  capabilityStatus?: CapabilityStatus;
  /** Whether the project explicitly permits operator_attested providers on sensitive work. */
  allowOperatorAttested?: boolean;
  /** Operator acknowledgement for non-production operator_cli_session execution. */
  operatorTermsAck?: boolean;
  /** Operator home directory for operator_cli_session CLI runs (dev/test only; never production). */
  operatorHomeDir?: string | null;
  /** Central provider connection ID backing proxy inference, if any. */
  providerConnectionId?: string | null;
  /** Control-plane gateway proxy token & base URL for API-mediated or CLI-proxied runs. */
  proxyBaseUrl?: string | null;
  proxyToken?: string | null;
  /** Structured feedback from a prior rejected verification round. */
  reworkFeedback?: ReworkFeedbackData | null;
  /** Acceptance criteria and input payload passed via TaskBrief for real LLM reasoning. */
  taskTitle?: string;
  taskKind?: 'general' | 'software';
  taskInput?: Record<string, unknown>;
  acceptanceCriteria?: Array<{ id?: string; description: string; checkType?: string }>;
  /** Zone and review context so prompts enforce Zone B blindness and role-appropriate output schemas. */
  zone?: string;
  verificationRole?: string | null;
  verificationSubjectId?: string | null;
  reviewRound?: number | null;
  /** Optional explicit JSON schema override for structured output. */
  outputJsonSchema?: Record<string, unknown> | null;
}

export interface AgentSession {
  sessionId: string;
  attemptId: string;
  providerSessionId: string | null;
  startedAt: string;
}

export type AgentRunState =
  'starting' | 'running' | 'waiting' | 'completed' | 'failed' | 'cancelled' | 'timed_out';
export interface AgentStatus {
  sessionId: string;
  state: AgentRunState;
  updatedAt: string;
}

export const ERROR_CLASSES = [
  'transient',
  'timeout',
  'permission',
  'policy_denied',
  'functional',
  'malformed_output',
  'crashed',
  'cancelled',
  'unsupported',
] as const;
export type ErrorClass = (typeof ERROR_CLASSES)[number];

export const Usage = Type.Object(
  {
    inputTokens: Type.Union([Type.Integer({ minimum: 0 }), Type.Null()]),
    outputTokens: Type.Union([Type.Integer({ minimum: 0 }), Type.Null()]),
    costMicros: Type.Union([Type.Integer({ minimum: 0 }), Type.Null()]),
    currency: Type.Union([Type.String({ minLength: 3, maxLength: 3 }), Type.Null()]),
    priceRevision: Type.Union([Type.String(), Type.Null()]),
    source: Type.Union([
      Type.Literal('actual'),
      Type.Literal('estimated'),
      Type.Literal('unknown'),
      Type.Literal('fake'),
    ]),
  },
  { $id: 'Usage', additionalProperties: false },
);
export type Usage = Static<typeof Usage>;

export const AgentResult = Type.Object(
  {
    status: Type.Union([
      Type.Literal('succeeded'),
      Type.Literal('failed'),
      Type.Literal('cancelled'),
      Type.Literal('timed_out'),
    ]),
    attemptId: Uuid,
    sessionId: Uuid,
    providerSessionId: Type.Union([Type.String({ maxLength: 200 }), Type.Null()]),
    outputArtifactRefs: Type.Array(ArtifactRef, { maxItems: 256 }),
    claimRefs: Type.Array(ClaimRef, { maxItems: 256 }),
    errorClass: Type.Union([Type.Union(ERROR_CLASSES.map((e) => Type.Literal(e))), Type.Null()]),
    usage: Type.Union([Usage, Type.Null()]),
    provenance: Type.Object(
      {
        harness: Type.String(),
        harnessVersion: Type.String(),
        modelFamily: Type.Union([Type.String(), Type.Null()]),
        model: Type.Union([Type.String(), Type.Null()]),
        fake: Type.Boolean(),
        completedAt: IsoDateTime,
        authMode: Type.Optional(Type.Union(AUTH_MODES.map((m) => Type.Literal(m)))),
        executionMode: Type.Optional(Type.Union(EXECUTION_MODES.map((m) => Type.Literal(m)))),
        providerId: Type.Optional(Type.Union([Uuid, Type.Null()])),
        billingSource: Type.Optional(
          Type.Union([
            Type.Literal('fake'),
            Type.Literal('api_key'),
            Type.Literal('local_no_auth'),
            Type.Literal('operator_subscription'),
            Type.Literal('interactive_bridge'),
            Type.Null(),
          ]),
        ),
      },
      { additionalProperties: false },
    ),
  },
  { $id: 'AgentResult', additionalProperties: false },
);
export type AgentResult = Static<typeof AgentResult>;

export type AgentEventKind =
  'status' | 'output' | 'tool_call' | 'tool_result' | 'question' | 'checkpoint' | 'usage' | 'error';
export interface AgentEvent {
  cursor: string;
  sessionId: string;
  kind: AgentEventKind;
  at: string;
  /** Redacted, untrusted data. Never interpreted as instructions or permissions. */
  data: Record<string, unknown>;
}

export interface AgentHarness {
  describe(): Promise<HarnessCapabilities>;
  healthCheck(): Promise<HealthStatus>;
  start(config: AgentConfig): Promise<AgentSession>;
  send(sessionId: string, message: AgentMessage): Promise<void>;
  getStatus(sessionId: string): Promise<AgentStatus>;
  getResult(sessionId: string): Promise<AgentResult>;
  interrupt(sessionId: string): Promise<void>;
  terminate(sessionId: string): Promise<void>;
  stream?(sessionId: string, cursor?: string): AsyncIterable<AgentEvent>;
  resume?(sessionId: string, checkpoint: string): Promise<AgentSession>;
}
