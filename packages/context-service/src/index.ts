import { createHash } from 'node:crypto';
import { JinxedError } from '@jinxed/contracts';
import { appendAuditEvent } from '@jinxed/audit';
import type { Queryable, SessionZone } from '@jinxed/persistence';

/**
 * Context Service (spec §9.1, ADR-0018): project-scoped context namespaces (agent instance + session + zone) with
 * explicit permissions checked on EVERY read and write by the database (RLS, migration 0009). There is no global
 * memory. Memory entries are untrusted data: stored as text, `verified = false`, provenance mandatory, never
 * interpreted as instructions by this service.
 */
export interface ContextCall {
  q: Queryable;
  organizationId: string;
  projectId: string;
  principalId: string;
  correlationId?: string | null;
}

export interface ContextView {
  id: string;
  agentInstanceId: string;
  sessionId: string;
  zone: SessionZone;
  name: string;
  createdAt: string;
}

export interface MemoryEntryView {
  id: string;
  contextId: string;
  sessionId: string;
  zone: SessionZone;
  content: string;
  contentDigest: string;
  provenance: Record<string, unknown>;
  verified: boolean;
  trust: 'untrusted';
  createdBy: string;
  createdAt: string;
}

export const PROVENANCE_SOURCES = [
  'human',
  'agent_output',
  'tool_output',
  'repository',
  'issue',
  'external',
] as const;
export type ProvenanceSource = (typeof PROVENANCE_SOURCES)[number];

interface ContextRow {
  id: string;
  agent_instance_id: string;
  session_id: string;
  zone: SessionZone;
  name: string;
  created_at: Date;
}
const toContext = (r: ContextRow): ContextView => ({
  id: r.id,
  agentInstanceId: r.agent_instance_id,
  sessionId: r.session_id,
  zone: r.zone,
  name: r.name,
  createdAt: r.created_at.toISOString(),
});

interface EntryRow {
  id: string;
  context_id: string;
  session_id: string;
  zone: SessionZone;
  content: string;
  content_digest: string;
  provenance: Record<string, unknown>;
  verified: boolean;
  created_by: string;
  created_at: Date;
}
const toEntry = (r: EntryRow): MemoryEntryView => ({
  id: r.id,
  contextId: r.context_id,
  sessionId: r.session_id,
  zone: r.zone,
  content: r.content,
  contentDigest: r.content_digest,
  provenance: r.provenance,
  verified: r.verified,
  trust: 'untrusted',
  createdBy: r.created_by,
  createdAt: r.created_at.toISOString(),
});

const audit = (
  c: ContextCall,
  action: string,
  resourceId: string,
  payloadDigest: string | null = null,
) =>
  appendAuditEvent(c.q, {
    stream: { kind: 'project', organizationId: c.organizationId, projectId: c.projectId },
    actorId: c.principalId,
    action,
    resourceId,
    decision: 'SUCCEEDED',
    correlationId: c.correlationId ?? null,
    payloadDigest,
  });

export async function createContext(
  c: ContextCall,
  input: { agentInstanceId: string; sessionId: string; zone: SessionZone; name: string },
): Promise<ContextView> {
  const r = await c.q.query<ContextRow>(
    `INSERT INTO jinxed.contexts (organization_id, project_id, agent_instance_id, session_id, zone, name, created_by)
     VALUES ($1, $2, $3, $4, $5, $6, $7)
     RETURNING id, agent_instance_id, session_id, zone, name, created_at`,
    [
      c.organizationId,
      c.projectId,
      input.agentInstanceId,
      input.sessionId,
      input.zone,
      input.name,
      c.principalId,
    ],
  );
  const ctx = toContext(r.rows[0]!);
  await audit(c, 'context.create', `context:${ctx.id}`);
  return ctx;
}

export async function listContexts(c: ContextCall): Promise<ContextView[]> {
  const r = await c.q.query<ContextRow>(
    `SELECT id, agent_instance_id, session_id, zone, name, created_at FROM jinxed.contexts
     WHERE organization_id = $1 AND project_id = $2 ORDER BY created_at LIMIT 200`,
    [c.organizationId, c.projectId],
  );
  return r.rows.map(toContext);
}

export async function grantContextPermission(
  c: ContextCall,
  contextId: string,
  input: { principalId: string; access: 'read' | 'read_write'; expiresAt?: string | undefined },
): Promise<{ id: string }> {
  const r = await c.q.query<{ id: string }>(
    `INSERT INTO jinxed.context_permissions
       (organization_id, project_id, context_id, principal_id, access, granted_by, expires_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING id`,
    [
      c.organizationId,
      c.projectId,
      contextId,
      input.principalId,
      input.access,
      c.principalId,
      input.expiresAt ?? null,
    ],
  );
  const id = r.rows[0]!.id;
  await audit(c, 'context.permission.grant', `context_permission:${id}`);
  return { id };
}

/** Revokes a permission of THIS context (the permission id alone is not enough: review WP-03 #8). */
export async function revokeContextPermission(
  c: ContextCall,
  contextId: string,
  permissionId: string,
): Promise<void> {
  const r = await c.q.query(
    `UPDATE jinxed.context_permissions SET revoked_at = now(), revoked_by = $4
     WHERE organization_id = $1 AND project_id = $2 AND id = $3 AND context_id = $5 AND revoked_at IS NULL`,
    [c.organizationId, c.projectId, permissionId, c.principalId, contextId],
  );
  if (r.rowCount !== 1) throw new JinxedError('NOT_FOUND', 'not found');
  await audit(c, 'context.permission.revoke', `context_permission:${permissionId}`);
}

/**
 * Explicit application-level check before every memory read/write (the RLS policies enforce the same rules again):
 * the context must be visible, the caller's session/zone must equal the context's, and the caller must hold an
 * active permission (read_write for writes). Denials throw FORBIDDEN with a reason code (audited by the caller).
 */
export async function requireContextAccess(
  c: ContextCall,
  contextId: string,
  session: { sessionId: string; zone: SessionZone },
  mode: 'read' | 'write',
): Promise<void> {
  const r = await c.q.query<{ session_id: string; zone: string }>(
    `SELECT session_id, zone FROM jinxed.contexts WHERE organization_id = $1 AND project_id = $2 AND id = $3`,
    [c.organizationId, c.projectId, contextId],
  );
  const ctx = r.rows[0];
  if (!ctx) throw new JinxedError('NOT_FOUND', 'not found');
  if (ctx.zone !== session.zone) {
    throw new JinxedError('FORBIDDEN', 'not permitted', { reason: 'CONTEXT_ZONE_MISMATCH' });
  }
  if (ctx.session_id !== session.sessionId) {
    throw new JinxedError('FORBIDDEN', 'not permitted', { reason: 'CONTEXT_SESSION_MISMATCH' });
  }
  const p = await c.q.query(
    `SELECT 1 FROM jinxed.context_permissions
     WHERE organization_id = $1 AND project_id = $2 AND context_id = $3 AND principal_id = $4
       AND revoked_at IS NULL AND (expires_at IS NULL OR expires_at > now())
       AND ($5::boolean IS FALSE OR access = 'read_write')`,
    [c.organizationId, c.projectId, contextId, c.principalId, mode === 'write'],
  );
  if (p.rowCount === 0) {
    throw new JinxedError('FORBIDDEN', 'not permitted', { reason: 'CONTEXT_PERMISSION_REQUIRED' });
  }
}

/** The transaction's session/zone (withScope) must equal the context's; RLS refuses anything else. */
export async function appendMemory(
  c: ContextCall,
  contextId: string,
  session: { sessionId: string; zone: SessionZone },
  input: {
    content: string;
    provenance: { source: ProvenanceSource; sourceRef?: string | undefined };
  },
): Promise<MemoryEntryView> {
  await requireContextAccess(c, contextId, session, 'write');
  const digest = createHash('sha256').update(input.content).digest('hex');
  const provenance = {
    source: input.provenance.source,
    ...(input.provenance.sourceRef ? { sourceRef: input.provenance.sourceRef } : {}),
    recordedBy: c.principalId,
  };
  const r = await c.q.query<EntryRow>(
    `INSERT INTO jinxed.memory_entries
       (organization_id, project_id, context_id, session_id, zone, content, content_digest, provenance, created_by)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
     RETURNING id, context_id, session_id, zone, content, content_digest, provenance, verified, created_by, created_at`,
    [
      c.organizationId,
      c.projectId,
      contextId,
      session.sessionId,
      session.zone,
      input.content,
      digest,
      JSON.stringify(provenance),
      c.principalId,
    ],
  );
  const e = toEntry(r.rows[0]!);
  await audit(c, 'context.memory.append', `memory_entry:${e.id}`, digest);
  return e;
}

/** Every read is permission-checked by RLS (explicit permission + exact session/zone). */
export async function readMemory(
  c: ContextCall,
  contextId: string,
  session: { sessionId: string; zone: SessionZone },
): Promise<MemoryEntryView[]> {
  await requireContextAccess(c, contextId, session, 'read');
  const r = await c.q.query<EntryRow>(
    `SELECT id, context_id, session_id, zone, content, content_digest, provenance, verified, created_by, created_at
     FROM jinxed.memory_entries WHERE organization_id = $1 AND project_id = $2 AND context_id = $3
     ORDER BY created_at, id LIMIT 500`,
    [c.organizationId, c.projectId, contextId],
  );
  return r.rows.map(toEntry);
}
