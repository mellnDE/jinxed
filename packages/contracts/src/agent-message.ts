import { Type, type Static } from '@sinclair/typebox';
import { ArtifactRef, Classification, IsoDateTime, Identifier, Uuid } from './common';
import { JinxedError } from './errors';

/** Jinxed Agent Message Contract v1 (spec §6.3). Identity fields are set by the gateway, never by agents. */
export const AGENT_MESSAGE_TYPES = [
  'task',
  'result',
  'review',
  'question',
  'approval',
  'notification',
  'status',
  'cancel',
] as const;
export const MAX_MESSAGE_PAYLOAD_BYTES = 64 * 1024;

export const AgentMessage = Type.Object(
  {
    schemaVersion: Type.Literal(1),
    messageId: Uuid,
    organizationId: Uuid,
    projectId: Uuid,
    taskId: Uuid,
    attemptId: Uuid,
    senderId: Identifier,
    recipientId: Identifier,
    senderSessionId: Uuid,
    recipientSessionId: Uuid,
    type: Type.Union(AGENT_MESSAGE_TYPES.map((t) => Type.Literal(t))),
    correlationId: Uuid,
    causationId: Type.Optional(Uuid),
    idempotencyKey: Type.String({ minLength: 8, maxLength: 200 }),
    sequence: Type.Optional(Type.Integer({ minimum: 0 })),
    createdAt: IsoDateTime,
    expiresAt: Type.Optional(IsoDateTime),
    classification: Classification,
    payload: Type.Unknown(),
    artifactRefs: Type.Array(Type.String({ pattern: '^artifact:[0-9a-fA-F-]{36}(@[0-9]+)?$' }), {
      maxItems: 64,
    }),
  },
  { $id: 'AgentMessage', additionalProperties: false },
);
export type AgentMessage<T = unknown> = Omit<Static<typeof AgentMessage>, 'payload'> & {
  payload: T;
};

/**
 * What an agent may SUBMIT to the message gateway. It deliberately contains no identity, tenancy or session
 * fields: the gateway derives organizationId, projectId, taskId, attemptId, senderId and senderSessionId from the
 * authenticated session and builds the full AgentMessage (review finding N2, spec §6.3).
 */
export const AgentMessageDraft = Type.Object(
  {
    recipientId: Identifier,
    type: Type.Union(AGENT_MESSAGE_TYPES.map((t) => Type.Literal(t))),
    correlationId: Type.Optional(Uuid),
    causationId: Type.Optional(Uuid),
    idempotencyKey: Type.String({ minLength: 8, maxLength: 200 }),
    expiresAt: Type.Optional(IsoDateTime),
    classification: Classification,
    payload: Type.Unknown(),
    artifactRefs: Type.Array(ArtifactRef, { maxItems: 64 }),
  },
  { $id: 'AgentMessageDraft', additionalProperties: false },
);
export type AgentMessageDraft = Static<typeof AgentMessageDraft>;

/** Enforces the bounded payload of §6.3 (JSON byte length). */
export function assertPayloadWithinLimit(
  payload: unknown,
  limit = MAX_MESSAGE_PAYLOAD_BYTES,
): void {
  let size: number;
  try {
    size = Buffer.byteLength(JSON.stringify(payload ?? null), 'utf8');
  } catch {
    throw new JinxedError('VALIDATION_ERROR', 'payload is not serializable');
  }
  if (size > limit) throw new JinxedError('VALIDATION_ERROR', `payload exceeds ${limit} bytes`);
}

export const DELIVERY_STATES = [
  'PERSISTED',
  'QUEUED',
  'DELIVERED',
  'NATIVE_ACCEPTED',
  'ACKNOWLEDGED',
  'EXPIRED',
  'FAILED',
] as const;
export type DeliveryStatus = (typeof DELIVERY_STATES)[number];

export interface DeliveryReceipt {
  messageId: string;
  status: DeliveryStatus;
  sequence: number;
}

export interface AgentMessageBus {
  send(message: AgentMessage): Promise<DeliveryReceipt>;
  receive(sessionId: string, cursor?: string): AsyncIterable<AgentMessage>;
  acknowledge(messageId: string, sessionId: string): Promise<void>;
  getDeliveryStatus(messageId: string): Promise<DeliveryStatus>;
}
