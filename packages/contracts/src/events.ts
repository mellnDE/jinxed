import { Type, type Static } from '@sinclair/typebox';
import { IsoDateTime, Uuid } from './common';

/** Domain event catalogue (spec §15). Versioning is additive only. */
export const EVENT_TYPES = [
  'project.created',
  'project.paused',
  'agent.assigned',
  'session.started',
  'task.state_changed',
  'delegation.created',
  'message.delivery_changed',
  'artifact.created',
  'artifact.grant_revoked',
  'review.locked',
  'verification.completed',
  'policy.denied',
  'approval.requested',
  'action.executed',
  'issue.synced',
  'pr.created',
  'pr.merged',
  'finding.detected',
  'maintenance.triggered',
  'worker.offline',
  'budget.exceeded',
  'audit.checkpoint_created',
] as const;
export type EventType = (typeof EVENT_TYPES)[number];

/** Max serialized size of a (redacted) event payload. */
export const MAX_EVENT_PAYLOAD_BYTES = 32 * 1024;

export const EventEnvelope = Type.Object(
  {
    eventId: Uuid,
    type: Type.Union(EVENT_TYPES.map((t) => Type.Literal(t))),
    schemaVersion: Type.Integer({ minimum: 1 }),
    organizationId: Uuid,
    projectId: Type.Union([Uuid, Type.Null()]),
    actor: Type.String({ maxLength: 200 }),
    correlationId: Uuid,
    causationId: Type.Union([Uuid, Type.Null()]),
    occurredAt: IsoDateTime,
    aggregateId: Type.String({ maxLength: 200 }),
    aggregateVersion: Type.Integer({ minimum: 0 }),
    /** Redacted payload; never raw secrets or unredacted prompts. */
    payload: Type.Record(Type.String(), Type.Unknown()),
  },
  { $id: 'EventEnvelope', additionalProperties: false },
);
export type EventEnvelope = Static<typeof EventEnvelope>;
