import { randomUUID } from 'node:crypto';
import type { EventEnvelope, EventType } from '@jinxed/contracts';
import { appendAuditEvent } from '@jinxed/audit';
import type { Queryable } from '@jinxed/persistence';

/** Fixed id of the system scheduler principal (migration 0011, `jinxed.system_principal_id()`). */
export const SYSTEM_PRINCIPAL_ID = '00000000-0000-4000-8000-00000000f001';

export const OUTBOX_STREAMS = ['task', 'message', 'budget', 'delegation'] as const;
export type OutboxStream = (typeof OUTBOX_STREAMS)[number];

/**
 * The caller of every engine operation: an already-open transaction with a TRUSTED, server-derived scope (RLS) and
 * the acting principal (never taken from a payload).
 */
export interface EngineScope {
  q: Queryable;
  organizationId: string;
  projectId: string;
  actorId: string;
  correlationId?: string | null | undefined;
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const correlationOf = (s: EngineScope) =>
  s.correlationId && UUID_RE.test(s.correlationId) ? s.correlationId : null;

export interface EmitInput {
  stream: OutboxStream;
  type: EventType;
  aggregateId: string;
  aggregateVersion: number;
  /** Redacted payload: ids, states and reason codes only — never task input, prompts or message bodies. */
  payload: Record<string, unknown>;
  causationId?: string | null;
}

/**
 * Writes one domain event in the caller's transaction (ADR-0004):
 *  - `jinxed.outbox` → relayed to NATS JetStream with Nats-Msg-Id = event id (at-least-once, idempotent consumers);
 *  - `jinxed.project_events` → the project-scoped SSE feed (cursor per project, no cross-project replay).
 * Both rows commit or roll back together with the state change that caused them.
 */
export async function emitEvent(s: EngineScope, e: EmitInput): Promise<EventEnvelope> {
  const eventId = randomUUID();
  const envelope: EventEnvelope = {
    eventId,
    type: e.type,
    schemaVersion: 1,
    organizationId: s.organizationId,
    projectId: s.projectId,
    actor: s.actorId,
    correlationId: correlationOf(s) ?? eventId,
    causationId: e.causationId ?? null,
    occurredAt: new Date().toISOString(),
    aggregateId: e.aggregateId,
    aggregateVersion: e.aggregateVersion,
    payload: e.payload,
  };
  await s.q.query(
    `INSERT INTO jinxed.outbox (id, organization_id, project_id, stream, subject, event_type, envelope)
     VALUES ($1, $2, $3, $4, $5, $6, $7)`,
    [
      eventId,
      s.organizationId,
      s.projectId,
      e.stream,
      subjectFor(s.organizationId, s.projectId, e.stream),
      e.type,
      JSON.stringify(envelope),
    ],
  );
  await s.q.query(
    `INSERT INTO jinxed.project_events
       (organization_id, project_id, type, actor_id, aggregate_id, aggregate_version, correlation_id, payload)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
    [
      s.organizationId,
      s.projectId,
      e.type,
      s.actorId,
      e.aggregateId,
      e.aggregateVersion,
      envelope.correlationId,
      JSON.stringify(e.payload),
    ],
  );
  return envelope;
}

/** Canonical subject `jinxed.<orgId>.<projectId>.<stream>` (ADR-0004); ids are validated, never free text. */
export function subjectFor(
  organizationId: string,
  projectId: string,
  stream: OutboxStream,
): string {
  if (!UUID_RE.test(organizationId) || !UUID_RE.test(projectId))
    throw new Error('invalid scope id');
  if (!(OUTBOX_STREAMS as readonly string[]).includes(stream)) throw new Error('invalid stream');
  return `jinxed.${organizationId.toLowerCase()}.${projectId.toLowerCase()}.${stream}`;
}

export async function audit(
  s: EngineScope,
  a: {
    action: string;
    resourceId: string;
    resourceVersion?: number | null;
    decision: 'SUCCEEDED' | 'DENY' | 'FAILED' | 'RECORDED';
    reasonCodes?: readonly string[];
    payload?: unknown;
  },
): Promise<void> {
  await appendAuditEvent(s.q, {
    stream: { kind: 'project', organizationId: s.organizationId, projectId: s.projectId },
    actorId: s.actorId,
    action: a.action,
    resourceId: a.resourceId,
    resourceVersion: a.resourceVersion ?? null,
    decision: a.decision,
    reasonCodes: a.reasonCodes ?? [],
    correlationId: correlationOf(s),
    ...(a.payload !== undefined ? { payload: a.payload } : {}),
  });
}
