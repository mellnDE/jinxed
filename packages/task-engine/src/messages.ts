import { randomUUID } from 'node:crypto';
import {
  AgentMessageDraft,
  assertPayloadWithinLimit,
  CLASSIFICATION_RANK,
  JinxedError,
  parseContract,
  type AgentMessage,
  type Classification,
} from '@jinxed/contracts';
import { payloadDigest } from '@jinxed/audit';
import { emitEvent, type EngineScope } from './events';
import { checkLease, type LeaseRef } from './lease';

/**
 * Agent message gateway (spec §6.3, WP-04). The sender submits an `AgentMessageDraft` (no identity, tenancy or
 * session fields); the gateway derives organization, project, task, attempt, sender and sender session from the
 * VALID lease of the authenticated principal. Messages are addressed to a task of the SAME project
 * (`recipientId = task:<uuid>`) and delivered to that task's lease holder. Delivery states:
 *   QUEUED (persisted + outbox, same tx) → DELIVERED (consumer, idempotent) → ACKNOWLEDGED (recipient) | EXPIRED (TTL)
 * Payloads are untrusted data; the broker event carries ids/state only (no payload).
 * In WP-04 the "session" of a lease holder is its task attempt; WP-05 maps it to agent_sessions.
 */
export const DEFAULT_MESSAGE_TTL_SECONDS = 3600;
export const MAX_MESSAGE_TTL_SECONDS = 86_400;
const RECIPIENT_RE = /^task:([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/;

interface MessageRow {
  id: string;
  organization_id: string;
  project_id: string;
  task_id: string;
  attempt_id: string;
  sender_id: string;
  sender_session_id: string;
  recipient_id: string;
  recipient_task_id: string;
  type: AgentMessage['type'];
  correlation_id: string;
  causation_id: string | null;
  idempotency_key: string;
  classification: Classification;
  payload: unknown;
  artifact_refs: string[];
  delivery_status: string;
  delivered_session_id: string | null;
  expires_at: Date;
  created_at: Date;
  version: number;
}

const COLUMNS = `id, organization_id, project_id, task_id, attempt_id, sender_id, sender_session_id, recipient_id,
  recipient_task_id, type, correlation_id, causation_id, idempotency_key, classification, payload, artifact_refs,
  delivery_status, delivered_session_id, expires_at, created_at, version`;

async function requireValidLease(s: EngineScope, lease: LeaseRef) {
  const check = await checkLease(s.q, s.organizationId, s.projectId, s.actorId, lease, {
    lock: true,
  });
  if (check.status !== 'valid') {
    throw new JinxedError('CONFLICT', 'lease is stale', {
      reason: 'LEASE_STALE',
      leaseReason: check.reason ?? 'LEASE_INVALID',
    });
  }
}

export async function sendMessage(
  s: EngineScope,
  lease: LeaseRef,
  rawDraft: unknown,
): Promise<{ messageId: string; status: string; replayed: boolean }> {
  const draft = parseContract(AgentMessageDraft, rawDraft);
  assertPayloadWithinLimit(draft.payload);
  await requireValidLease(s, lease);
  const m = RECIPIENT_RE.exec(draft.recipientId);
  if (!m) {
    throw new JinxedError('VALIDATION_ERROR', 'recipientId must be task:<uuid> of this project');
  }
  const recipientTaskId = m[1]!;
  const recipient = await s.q.query<{ classification: Classification }>(
    `SELECT classification FROM jinxed.tasks WHERE organization_id = $1 AND project_id = $2 AND id = $3`,
    [s.organizationId, s.projectId, recipientTaskId],
  );
  // Another project's task is indistinguishable from a missing one (RLS + same-project FK).
  if (!recipient.rows[0]) throw new JinxedError('NOT_FOUND', 'not found');
  if (
    CLASSIFICATION_RANK[draft.classification] >
    CLASSIFICATION_RANK[recipient.rows[0].classification]
  ) {
    throw new JinxedError('FORBIDDEN', 'message classification exceeds the recipient task', {
      reason: 'CLASSIFICATION_EXCEEDS_RECIPIENT',
    });
  }
  const now = Date.now();
  const expiresAt = draft.expiresAt
    ? new Date(draft.expiresAt)
    : new Date(now + DEFAULT_MESSAGE_TTL_SECONDS * 1000);
  if (expiresAt.getTime() <= now || expiresAt.getTime() > now + MAX_MESSAGE_TTL_SECONDS * 1000) {
    throw new JinxedError('VALIDATION_ERROR', 'expiresAt out of range');
  }
  const senderId = `principal:${s.actorId}`;
  const prev = await s.q.query<MessageRow>(
    `SELECT ${COLUMNS} FROM jinxed.agent_messages WHERE organization_id = $1 AND project_id = $2 AND task_id = $3
       AND sender_id = $4 AND idempotency_key = $5`,
    [s.organizationId, s.projectId, lease.taskId, senderId, draft.idempotencyKey],
  );
  const p = prev.rows[0];
  if (p) {
    if (
      payloadDigest(p.payload) !== payloadDigest(draft.payload) ||
      p.recipient_id !== draft.recipientId ||
      p.type !== draft.type
    ) {
      throw new JinxedError('CONFLICT', 'idempotency key reused for a different message');
    }
    return { messageId: p.id, status: p.delivery_status, replayed: true };
  }
  const id = randomUUID();
  await s.q.query(
    `INSERT INTO jinxed.agent_messages (id, organization_id, project_id, task_id, attempt_id, sender_id,
       sender_session_id, recipient_id, recipient_task_id, type, correlation_id, causation_id, idempotency_key,
       classification, payload, artifact_refs, expires_at)
     VALUES ($1, $2, $3, $4, $5, $6, $5, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16)`,
    [
      id,
      s.organizationId,
      s.projectId,
      lease.taskId,
      lease.attemptId,
      senderId,
      draft.recipientId,
      recipientTaskId,
      draft.type,
      draft.correlationId ?? id,
      draft.causationId ?? null,
      draft.idempotencyKey,
      draft.classification,
      JSON.stringify(draft.payload ?? null),
      draft.artifactRefs,
      expiresAt,
    ],
  );
  for (const st of ['PERSISTED', 'QUEUED']) await receipt(s, id, st);
  await emitEvent(s, {
    stream: 'message',
    type: 'message.delivery_changed',
    aggregateId: id,
    aggregateVersion: 1,
    payload: { messageId: id, status: 'QUEUED', recipientTaskId, senderTaskId: lease.taskId },
  });
  return { messageId: id, status: 'QUEUED', replayed: false };
}

async function receipt(s: EngineScope, messageId: string, status: string): Promise<void> {
  await s.q.query(
    `INSERT INTO jinxed.message_receipts (organization_id, project_id, message_id, status, actor_id)
     VALUES ($1, $2, $3, $4, $5) ON CONFLICT (message_id, status) DO NOTHING`,
    [s.organizationId, s.projectId, messageId, status, s.actorId],
  );
}

/** Consumer effect: QUEUED → DELIVERED (idempotent: a second call is a no-op). */
export async function markDelivered(s: EngineScope, messageId: string): Promise<boolean> {
  const r = await s.q.query<{ version: number }>(
    `UPDATE jinxed.agent_messages SET delivery_status = 'DELIVERED', version = version + 1
     WHERE organization_id = $1 AND project_id = $2 AND id = $3 AND delivery_status = 'QUEUED' AND expires_at > now()
     RETURNING version`,
    [s.organizationId, s.projectId, messageId],
  );
  if (!r.rows[0]) return false;
  await receipt(s, messageId, 'DELIVERED');
  return true;
}

/** Messages DELIVERED to the task the caller holds a valid lease for (never another task's inbox). */
export async function receiveMessages(s: EngineScope, lease: LeaseRef): Promise<AgentMessage[]> {
  await requireValidLease(s, lease);
  const r = await s.q.query<MessageRow>(
    `SELECT ${COLUMNS} FROM jinxed.agent_messages WHERE organization_id = $1 AND project_id = $2
       AND recipient_task_id = $3 AND delivery_status = 'DELIVERED' AND expires_at > now()
     ORDER BY created_at, id LIMIT 100`,
    [s.organizationId, s.projectId, lease.taskId],
  );
  return r.rows.map((m) => ({
    schemaVersion: 1,
    messageId: m.id,
    organizationId: m.organization_id,
    projectId: m.project_id,
    taskId: m.task_id,
    attemptId: m.attempt_id,
    senderId: m.sender_id,
    recipientId: m.recipient_id,
    senderSessionId: m.sender_session_id,
    recipientSessionId: lease.attemptId,
    type: m.type,
    correlationId: m.correlation_id,
    ...(m.causation_id ? { causationId: m.causation_id } : {}),
    idempotencyKey: m.idempotency_key,
    createdAt: m.created_at.toISOString(),
    expiresAt: m.expires_at.toISOString(),
    classification: m.classification,
    payload: m.payload,
    artifactRefs: m.artifact_refs,
  }));
}

export async function acknowledgeMessage(
  s: EngineScope,
  lease: LeaseRef,
  messageId: string,
): Promise<void> {
  await requireValidLease(s, lease);
  const r = await s.q.query(
    `UPDATE jinxed.agent_messages SET delivery_status = 'ACKNOWLEDGED', delivered_session_id = $5,
       version = version + 1
     WHERE organization_id = $1 AND project_id = $2 AND id = $3 AND recipient_task_id = $4
       AND delivery_status = 'DELIVERED' AND expires_at > now()`,
    [s.organizationId, s.projectId, messageId, lease.taskId, lease.attemptId],
  );
  if (r.rowCount !== 1) throw new JinxedError('NOT_FOUND', 'not found');
  await receipt(s, messageId, 'ACKNOWLEDGED');
  await emitEvent(s, {
    stream: 'message',
    type: 'message.delivery_changed',
    aggregateId: messageId,
    aggregateVersion: 3,
    payload: { messageId, status: 'ACKNOWLEDGED' },
  });
}

export async function getDeliveryStatus(s: EngineScope, messageId: string): Promise<string> {
  const r = await s.q.query<{ delivery_status: string }>(
    `SELECT delivery_status FROM jinxed.agent_messages WHERE organization_id = $1 AND project_id = $2 AND id = $3`,
    [s.organizationId, s.projectId, messageId],
  );
  if (!r.rows[0]) throw new JinxedError('NOT_FOUND', 'not found');
  return r.rows[0].delivery_status;
}

/** Scheduler: undelivered/unacknowledged messages past their TTL become EXPIRED. */
export async function expireMessages(s: EngineScope, limit: number): Promise<number> {
  const r = await s.q.query<{ id: string }>(
    `UPDATE jinxed.agent_messages SET delivery_status = 'EXPIRED', version = version + 1
     WHERE id IN (SELECT id FROM jinxed.agent_messages WHERE organization_id = $1 AND project_id = $2
                    AND delivery_status IN ('QUEUED', 'DELIVERED', 'NATIVE_ACCEPTED') AND expires_at <= now()
                  ORDER BY expires_at LIMIT $3 FOR UPDATE SKIP LOCKED)
     RETURNING id`,
    [s.organizationId, s.projectId, limit],
  );
  for (const m of r.rows) {
    await receipt(s, m.id, 'EXPIRED');
    await emitEvent(s, {
      stream: 'message',
      type: 'message.delivery_changed',
      aggregateId: m.id,
      aggregateVersion: 0,
      payload: { messageId: m.id, status: 'EXPIRED' },
    });
  }
  return r.rows.length;
}
