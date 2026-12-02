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
