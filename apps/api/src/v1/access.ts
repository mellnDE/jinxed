import type { FastifyReply, FastifyRequest } from 'fastify';
import { JinxedError } from '@jinxed/contracts';
import {
  authorize,
  buildPrincipal,
  resolveScope,
  type Action,
  type AuthzPrincipal,
  type AuthzResource,
  type ResolvedScope,
} from '@jinxed/authz';
import { resolveUser } from '@jinxed/identity';
import { appendAuditEvent } from '@jinxed/audit';
import { loadMemberships, withScope, type DbScope, type Queryable } from '@jinxed/persistence';
import type { ProjectLifecycle } from '@jinxed/domain';
import type { ApiContext, DenialRecord } from './context';
import { denyToError, notFound } from './errors';
import { requestHash, requireIdempotencyKey, requirePrincipal } from './http';

/** AuthN → users row → active memberships. Any failure is UNAUTHENTICATED (no detail). */
export async function authenticateRequest(ctx: ApiContext, req: FastifyRequest): Promise<void> {
  const authed = await ctx.authenticator.authenticate(req.headers);
  const user = await resolveUser(ctx.directory, authed);
  req.principal = await loadPrincipal(ctx, user.id, user.kind);
}

export async function loadPrincipal(
  ctx: ApiContext,
  id: string,
  kind: AuthzPrincipal['kind'],
): Promise<AuthzPrincipal> {
  const rows = await loadMemberships(ctx.pool, id);
  return buildPrincipal({ id, kind, ...rows });
}

/** Authorizes or throws the mapped typed error; denials are logged (no resource names, ids only). */
export function check(
  ctx: ApiContext,
  req: FastifyRequest,
  action: Action,
  resource: AuthzResource,
): void {
  const principal = requirePrincipal(req);
  const d = authorize(principal, action, resource);
  if (!d.allow) {
    ctx.logger.warn('authz.denied', {
      requestId: req.id,
      principalId: principal.id,
      action,
      reason: d.reason,
      organizationId: resource.organizationId,
      projectId: resource.projectId,
    });
    recordDenial(req, {
      action,
      reasonCode: `AUTHZ_${d.reason}`,
      organizationId: resource.organizationId,
      projectId: resource.projectId,
      resourceId: resource.projectId ? `project:${resource.projectId}` : `action:${action}`,
    });
    throw denyToError(d.reason);
  }
}

export function recordDenial(req: FastifyRequest, d: DenialRecord): void {
  if (Array.isArray(req.denials) && req.denials.length < 20) req.denials.push(d);
}

/**
 * Writes collected denials (onSend hook). A denial is recorded in the project stream only when the principal is a
 * member of that project; otherwise in the principal's own stream (no information about foreign projects is
 * attached beyond the id the caller itself supplied — as a digest if it is not a safe identifier).
 */
export async function flushDenials(ctx: ApiContext, req: FastifyRequest): Promise<boolean> {
  const principal = req.principal;
  const denials = req.denials;
  if (!principal || !Array.isArray(denials) || denials.length === 0) return true;
  req.denials = [];
  let ok = true;
  for (const d of denials) {
    const m = d.projectId ? principal.projects.get(d.projectId) : undefined;
    const member = !!m && m.organizationId === d.organizationId && !!d.projectId;
    try {
      if (member) {
        const scope = resolveScope(principal, m.organizationId);
        if (!scope) throw new Error('scope unavailable');
        await withScope(ctx.pool, scope, (q) =>
          appendAuditEvent(q, {
            stream: { kind: 'project', organizationId: m.organizationId, projectId: d.projectId! },
            actorId: principal.id,
            action: d.action,
            resourceId: d.resourceId,
            decision: 'DENY',
            reasonCodes: [d.reasonCode],
            correlationId: req.id,
            policyRevision: d.policyRevision ?? null,
          }),
        );
      } else {
        await withScope(ctx.pool, { principalId: principal.id }, (q) =>
          appendAuditEvent(q, {
            stream: { kind: 'principal' },
            actorId: principal.id,
            action: d.action,
            resourceId: d.resourceId,
            decision: 'DENY',
            reasonCodes: [d.reasonCode],
            correlationId: req.id,
            policyRevision: d.policyRevision ?? null,
          }),
        );
      }
    } catch (err) {
      ok = false;
      ctx.logger.error('audit.denial_write_failed', { requestId: req.id, err });
    }
  }
  return ok;
}

/** Logs a NOT_VISIBLE denial and returns the NOT_FOUND error to throw. */
export function notVisible(
  ctx: ApiContext,
  req: FastifyRequest,
  action: Action,
  resourceId: string,
): JinxedError {
  ctx.logger.warn('authz.denied', {
    requestId: req.id,
    principalId: requirePrincipal(req).id,
    action,
    reason: 'NOT_VISIBLE',
    resourceId,
  });
  recordDenial(req, {
    action,
    reasonCode: 'AUTHZ_NOT_VISIBLE',
    resourceId: `resource:${resourceId}`,
  });
  return notFound();
}

export function orgScope(req: FastifyRequest, organizationId: string): ResolvedScope {
  const s = resolveScope(requirePrincipal(req), organizationId);
  if (!s) throw notFound();
  return s;
}

export interface ProjectRow {
  id: string;
  organization_id: string;
  workspace_id: string;
  slug: string;
  name: string;
  goal: string;
  lifecycle: ProjectLifecycle;
  allow_operator_attested: boolean;
  version: number;
  created_at: Date;
  updated_at: Date;
}

export interface ProjectCtx {
  q: Queryable;
  project: ProjectRow;
  scope: ResolvedScope;
  organizationId: string;
}

/**
 * Runs fn in ONE scoped transaction for a project the principal is a member of. Visibility is decided from the
 * server-loaded membership before any query (no membership → NOT_FOUND without touching the DB). Mutations lock
 * the project row so that authorization (lifecycle ABAC) and the write see the same state.
 */
export async function inProject<T>(
  ctx: ApiContext,
  req: FastifyRequest,
  projectId: string,
  action: Action,
  opts: {
    lock: boolean;
    resource?: Omit<AuthzResource, 'organizationId' | 'projectId' | 'lifecycle'>;
    /** Session namespace + zone for context memory access (RLS requires an exact match; WP-03). */
    session?: DbScope['session'];
  },
  fn: (p: ProjectCtx) => Promise<T>,
): Promise<T> {
  const principal = requirePrincipal(req);
  const membership = principal.projects.get(projectId);
  if (!membership) throw notVisible(ctx, req, action, projectId);
  const organizationId = membership.organizationId;
  // Role-level pre-check before touching (and possibly locking) the row; lifecycle ABAC is checked after loading.
  check(ctx, req, action, { ...opts.resource, organizationId, projectId, lifecycle: 'ACTIVE' });
  const scope = orgScope(req, organizationId);
  return withScope(ctx.pool, { ...scope, session: opts.session }, async (q) => {
    const r = await q.query<ProjectRow>(
      `SELECT id, organization_id, workspace_id, slug, name, goal, lifecycle, allow_operator_attested,
              version, created_at, updated_at
       FROM jinxed.projects WHERE organization_id = $1 AND id = $2 ${opts.lock ? 'FOR UPDATE' : ''}`,
      [organizationId, projectId],
    );
    const project = r.rows[0];
    if (!project) throw notVisible(ctx, req, action, projectId);
    check(ctx, req, action, {
      ...opts.resource,
      organizationId,
      projectId,
      lifecycle: project.lifecycle,
    });
    return fn({ q, project, scope, organizationId });
  });
}

export interface MutationResult {
  status: number;
  body: unknown;
  headers?: Record<string, string>;
}

/**
 * Idempotency-Key handling inside the caller's transaction. Keys are bound to principal + route + path params
 * (scope key) and, through RLS, to the active org/project scope. Same key + different body → CONFLICT.
 */
export async function idempotent(
  req: FastifyRequest,
  q: Queryable,
  bind: { organizationId: string | null; projectId: string | null },
  run: () => Promise<MutationResult>,
): Promise<MutationResult & { replayed: boolean }> {
  const principal = requirePrincipal(req);
  const key = requireIdempotencyKey(req);
  const scopeKey = `${req.method} ${req.routeOptions.url ?? ''} ${JSON.stringify(req.params ?? {})}`;
  const hash = requestHash(req.body);
  // Serialize concurrent requests carrying the same key: the second waits for the first to commit and then replays.
  await q.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [
    `idem:${principal.id}:${scopeKey}:${key}`,
  ]);
  const prev = await q.query<{
    request_hash: string;
    response_status: number;
    response_body: unknown;
  }>(
    `SELECT request_hash, response_status, response_body FROM jinxed.idempotency_keys
     WHERE principal_id = $1 AND scope_key = $2 AND idem_key = $3`,
    [principal.id, scopeKey, key],
  );
  const row = prev.rows[0];
  if (row) {
    if (row.request_hash !== hash) {
      throw new JinxedError(
        'CONFLICT',
        'Idempotency-Key was already used with a different request',
      );
    }
    return { status: row.response_status, body: row.response_body, replayed: true };
  }
  const res = await run();
  await q.query(
    `INSERT INTO jinxed.idempotency_keys
       (principal_id, scope_key, idem_key, organization_id, project_id, request_hash, response_status, response_body)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
    [
      principal.id,
      scopeKey,
      key,
      bind.organizationId,
      bind.projectId,
      hash,
      res.status,
      JSON.stringify(res.body),
    ],
  );
  return { ...res, replayed: false };
}

/**
 * PATCH/DELETE: Idempotency-Key is optional (If-Match already prevents double application); when present it has the
 * same scoped replay semantics as on POST, so a retried request replays instead of failing on the bumped version.
 */
export async function idempotentIfKeyed(
  req: FastifyRequest,
  q: Queryable,
  bind: { organizationId: string | null; projectId: string | null },
  run: () => Promise<MutationResult>,
): Promise<MutationResult & { replayed: boolean }> {
  if (req.headers['idempotency-key'] === undefined) return { ...(await run()), replayed: false };
  return idempotent(req, q, bind, run);
}

/** Retries once when a concurrent request with the same Idempotency-Key committed first (then replays it). */
export async function withIdempotencyRetry(
  reply: FastifyReply,
  fn: () => Promise<MutationResult & { replayed: boolean }>,
): Promise<FastifyReply> {
  let res: MutationResult & { replayed: boolean };
  try {
    res = await fn();
  } catch (err) {
    const e = err as { code?: string; constraint?: string };
    if (e.code !== '23505' || e.constraint !== 'idempotency_keys_pkey') throw err;
    res = await fn();
  }
  if (res.replayed) reply.header('idempotent-replayed', 'true');
  for (const [k, v] of Object.entries(res.headers ?? {})) reply.header(k, v);
  return reply.status(res.status).send(res.body);
}

/** Audit hook: one row per project mutation, written in the mutation's transaction. */
export async function recordProjectMutation(
  q: Queryable,
  req: FastifyRequest,
  m: {
    organizationId: string;
    projectId: string;
    action: string;
    resourceType: string;
    resourceId: string;
    resourceVersion: number | null;
    eventType: string;
    payload: Record<string, unknown>;
  },
): Promise<void> {
  const actor = requirePrincipal(req).id;
  await q.query(
    `INSERT INTO jinxed.project_audit_events
       (organization_id, project_id, actor_id, action, resource_type, resource_id, resource_version, request_id, details)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
    [
      m.organizationId,
      m.projectId,
      actor,
      m.action,
      m.resourceType,
      m.resourceId,
      m.resourceVersion,
      req.id,
      JSON.stringify(m.payload),
    ],
  );
  await q.query(
    `INSERT INTO jinxed.project_events
       (organization_id, project_id, type, actor_id, aggregate_id, aggregate_version, correlation_id, payload)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
    [
      m.organizationId,
      m.projectId,
      m.eventType,
      actor,
      m.resourceId,
      m.resourceVersion ?? 0,
      req.id,
      JSON.stringify(m.payload),
    ],
  );
  await appendAuditEvent(q, {
    stream: { kind: 'project', organizationId: m.organizationId, projectId: m.projectId },
    actorId: actor,
    action: m.action,
    resourceId: `${m.resourceType}:${m.resourceId}`,
    resourceVersion: m.resourceVersion,
    decision: 'SUCCEEDED',
    correlationId: req.id,
    payload: m.payload,
  });
}

/** Audit hook for org-level mutations (organizations, workspaces). */
export async function recordOrgMutation(
  q: Queryable,
  req: FastifyRequest,
  m: {
    organizationId: string;
    action: string;
    resourceType: string;
    resourceId: string;
    resourceVersion: number | null;
    details: Record<string, unknown>;
  },
): Promise<void> {
  await q.query(
    `INSERT INTO jinxed.org_audit_events
       (organization_id, actor_id, action, resource_type, resource_id, resource_version, request_id, details)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
    [
      m.organizationId,
      requirePrincipal(req).id,
      m.action,
      m.resourceType,
      m.resourceId,
      m.resourceVersion,
      req.id,
      JSON.stringify(m.details),
    ],
  );
  await appendAuditEvent(q, {
    stream: { kind: 'org', organizationId: m.organizationId },
    actorId: requirePrincipal(req).id,
    action: m.action,
    resourceId: `${m.resourceType}:${m.resourceId}`,
    resourceVersion: m.resourceVersion,
    decision: 'SUCCEEDED',
    correlationId: req.id,
    payload: m.details,
  });
}
