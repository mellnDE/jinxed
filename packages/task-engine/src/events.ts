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

/**
 * Domain events are NOT written by application code (review round 1, MAJOR 2c/e): migration 0012 derives the
 * transition history, the `jinxed.outbox` row (relayed to JetStream, Nats-Msg-Id = event id) and the
 * `jinxed.project_events` SSE row from the ACTUAL row change in SECURITY DEFINER triggers, in the same transaction
 * as the state change. The runtime role has no INSERT on the outbox, the history or the receipts.
 *
 * This only binds the request's correlation id (transaction-local, informational — never a trust signal) so the
 * trigger-written envelopes carry it.
 */
export async function bindCorrelation(s: EngineScope): Promise<void> {
  await s.q.query("SELECT set_config('jinxed.correlation_id', $1, true)", [correlationOf(s) ?? '']);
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
