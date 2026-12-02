import { randomUUID } from 'node:crypto';
import { GENESIS_HASH } from '@jinxed/contracts';
import { redactString } from '@jinxed/observability';
import type { Queryable } from '@jinxed/persistence';
import { canonicalJson, payloadDigest, sha256Hex } from './canonical';

/**
 * Hash-chained audit events (spec §8.4, ADR-0009). The hashed body has exactly the shape of the frozen v1
 * `AuditEvent` contract without `eventHash`, so an exported event can be verified with the contract alone.
 */
export const AUDIT_DECISIONS = [
  'ALLOW',
  'DENY',
  'REQUIRE_APPROVAL',
  'SUCCEEDED',
  'FAILED',
  'RECORDED',
] as const;
export type AuditDecision = (typeof AUDIT_DECISIONS)[number];

export type AuditStream =
  | { kind: 'project'; organizationId: string; projectId: string }
  | { kind: 'org'; organizationId: string }
  /** Denials that cannot be attributed to a visible project/org of the principal. */
  | { kind: 'principal' };

export interface AuditInput {
  stream: AuditStream;
  actorId: string;
  action: string;
  /** `<type>:<id>`; values that are not a safe identifier are replaced by their digest (redaction). */
  resourceId: string;
  resourceVersion?: string | number | null;
  decision: AuditDecision;
  reasonCodes?: readonly string[];
  correlationId?: string | null;
  causationId?: string | null;
  policyRevision?: string | null;
  /** Payload is reduced to a digest before writing; it is never stored. */
  payload?: unknown;
  payloadDigest?: string | null;
}

/** Hashed body (= AuditEvent contract fields without eventHash). */
export interface AuditEventBody {
  eventId: string;
  organizationId: string | null;
  projectId: string | null;
  stream: string;
  sequence: number;
  occurredAt: string;
  actor: string;
  action: string;
  resourceId: string;
  resourceVersion: string | null;
  decision: string;
  reason: string[];
  correlationId: string | null;
  causationId: string | null;
  policyRevision: string | null;
  payloadDigest: string | null;
  prevHash: string;
  keyId: string | null;
}
export interface AuditEventRecord extends AuditEventBody {
  eventHash: string;
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const ACTION_RE = /^[a-z][a-z0-9_]*(\.[a-z0-9_]+)+$/;
const SAFE_ID_RE = /^[A-Za-z0-9._:/@-]{1,300}$/;
const SAFE_VERSION_RE = /^[A-Za-z0-9._:/@-]{1,200}$/;
const REASON_RE = /^[A-Z][A-Z0-9_]{0,99}$/;
const HEX64_RE = /^[0-9a-f]{64}$/;

export const computeEventHash = (body: AuditEventBody): string => sha256Hex(canonicalJson(body));

export function streamName(s: AuditStream, actorId: string): string {
  switch (s.kind) {
    case 'project':
      return `project:${s.projectId}`;
    case 'org':
      return `org:${s.organizationId}`;
    case 'principal':
      return `principal:${actorId}`;
  }
}

/** Redaction before write: identifiers must be safe tokens, otherwise only their digest is recorded. */
export function safeIdentifier(raw: string, re = SAFE_ID_RE): string {
  const cleaned = redactString(raw);
  if (cleaned === raw && re.test(raw)) return raw;
  return `digest:${sha256Hex(raw)}`;
}

function uuidOrNull(v: string | null | undefined): string | null {
  if (v === null || v === undefined) return null;
  return UUID_RE.test(v) ? v : null;
}

/** Validates and redacts an input into the hashed body (without chain position). */
export function prepareBody(
  input: AuditInput,
  eventId: string,
  occurredAt: Date,
): Omit<AuditEventBody, 'sequence' | 'prevHash'> {
  if (!UUID_RE.test(input.actorId)) throw new TypeError('audit: actorId must be a uuid');
  if (!ACTION_RE.test(input.action) || input.action.length > 100) {
    throw new TypeError(`audit: invalid action ${JSON.stringify(input.action.slice(0, 50))}`);
  }
  const reasons = [...(input.reasonCodes ?? [])];
  if (reasons.length > 32 || reasons.some((r) => !REASON_RE.test(r))) {
    throw new TypeError('audit: reason codes must be UPPER_SNAKE identifiers');
  }
  let digest: string | null = input.payloadDigest ?? null;
  if (digest !== null && !HEX64_RE.test(digest))
    throw new TypeError('audit: invalid payload digest');
  if (input.payload !== undefined) digest = payloadDigest(input.payload);
  const version =
    input.resourceVersion === null || input.resourceVersion === undefined
      ? null
      : safeIdentifier(String(input.resourceVersion), SAFE_VERSION_RE);
  const s = input.stream;
  return {
    eventId,
    organizationId: s.kind === 'principal' ? null : s.organizationId,
    projectId: s.kind === 'project' ? s.projectId : null,
    stream: streamName(s, input.actorId),
    occurredAt: occurredAt.toISOString(),
    actor: input.actorId,
    action: input.action,
    resourceId: safeIdentifier(input.resourceId),
    resourceVersion: version,
    decision: input.decision,
    reason: reasons,
    correlationId: uuidOrNull(input.correlationId),
    causationId: uuidOrNull(input.causationId),
    policyRevision:
      input.policyRevision === null || input.policyRevision === undefined
        ? null
        : safeIdentifier(input.policyRevision, SAFE_VERSION_RE),
    payloadDigest: digest,
    keyId: null,
  };
}

/**
 * Appends one event to its stream inside the caller's (scoped) transaction. The DB function `audit_stream_head`
 * checks that the principal may write to the stream and locks it; the insert trigger re-checks the linkage. If the
 * caller's transaction rolls back, the event is rolled back with the mutation it describes.
 */
export async function appendAuditEvent(
  q: Queryable,
  input: AuditInput,
  now: () => Date = () => new Date(),
): Promise<AuditEventRecord> {
  const pre = prepareBody(input, randomUUID(), now());
  const head = await q.query<{ head_sequence: string; head_hash: string }>(
    'SELECT head_sequence, head_hash FROM jinxed.audit_stream_head($1)',
    [pre.stream],
  );
  const row = head.rows[0];
  const body: AuditEventBody = {
    ...pre,
    sequence: row ? Number(row.head_sequence) + 1 : 1,
    prevHash: row ? row.head_hash : GENESIS_HASH,
  };
  const eventHash = computeEventHash(body);
  await q.query(
    `INSERT INTO jinxed.audit_events
       (id, stream, sequence, organization_id, project_id, occurred_at, actor_id, action, resource_id,
        resource_version, decision, reason_codes, correlation_id, causation_id, policy_revision, payload_digest,
        prev_hash, event_hash, key_id)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19)`,
    [
      body.eventId,
      body.stream,
      body.sequence,
      body.organizationId,
      body.projectId,
      body.occurredAt,
      body.actor,
      body.action,
      body.resourceId,
      body.resourceVersion,
      body.decision,
      body.reason,
      body.correlationId,
      body.causationId,
      body.policyRevision,
      body.payloadDigest,
      body.prevHash,
      eventHash,
      body.keyId,
    ],
  );
  return { ...body, eventHash };
}

/** Raw DB row (as read by the audit role) → hashed body + stored hash. */
export interface AuditRow {
  id: string;
  stream: string;
  sequence: string | number;
  organization_id: string | null;
  project_id: string | null;
  occurred_at: Date;
  actor_id: string;
  action: string;
  resource_id: string;
  resource_version: string | null;
  decision: string;
  reason_codes: string[];
  correlation_id: string | null;
  causation_id: string | null;
  policy_revision: string | null;
  payload_digest: string | null;
  prev_hash: string;
  event_hash: string;
  key_id: string | null;
}

export const AUDIT_ROW_COLUMNS = `id, stream, sequence, organization_id, project_id, occurred_at, actor_id, action,
  resource_id, resource_version, decision, reason_codes, correlation_id, causation_id, policy_revision,
  payload_digest, prev_hash, event_hash, key_id`;

export function rowToRecord(r: AuditRow): AuditEventRecord {
  return {
    eventId: r.id,
    organizationId: r.organization_id,
    projectId: r.project_id,
    stream: r.stream,
    sequence: Number(r.sequence),
    occurredAt: r.occurred_at.toISOString(),
    actor: r.actor_id,
    action: r.action,
    resourceId: r.resource_id,
    resourceVersion: r.resource_version,
    decision: r.decision,
    reason: [...r.reason_codes],
    correlationId: r.correlation_id,
    causationId: r.causation_id,
    policyRevision: r.policy_revision,
    payloadDigest: r.payload_digest,
    prevHash: r.prev_hash,
    keyId: r.key_id,
    eventHash: r.event_hash,
  };
}
