import type { FastifyInstance, FastifyRequest } from 'fastify';
import { Type, type Static } from '@sinclair/typebox';
import { JinxedError } from '@jinxed/contracts';
import {
  PROVENANCE_SOURCES,
  appendMemory,
  createContext,
  grantContextPermission,
  listContexts,
  readMemory,
  revokeContextPermission,
} from '@jinxed/context-service';
import { SESSION_ZONES, type Queryable, type SessionZone } from '@jinxed/persistence';
import type { ApiContext } from '../context';
import { inProject, recordDenial } from '../access';
import { requireIdempotencyKey, requirePrincipal } from '../http';
import {
  DateTime,
  idempotencyHeader,
  pageOfSchema,
  ProjectIdParams,
  Uuid,
  withErrors,
} from '../schemas';

const Zone = Type.Unsafe<SessionZone>(Type.Union(SESSION_ZONES.map((z) => Type.Literal(z))));
const Context = Type.Object({
  id: Uuid,
  agentInstanceId: Type.String(),
  sessionId: Uuid,
  zone: Zone,
  name: Type.String(),
  createdAt: DateTime,
});
const CreateContext = Type.Object(
  {
    agentInstanceId: Type.String({ pattern: '^[a-z0-9][a-z0-9._:-]{0,99}$' }),
    sessionId: Uuid,
    zone: Zone,
    name: Type.String({ pattern: '^[a-z0-9][a-z0-9-]{1,62}$' }),
  },
  { additionalProperties: false },
);
type CreateContext = Static<typeof CreateContext>;
const ContextParams = Type.Object({ projectId: Uuid, contextId: Uuid });
const PermissionParams = Type.Object({ projectId: Uuid, contextId: Uuid, permissionId: Uuid });
const CreatePermission = Type.Object(
  {
    principalId: Uuid,
    access: Type.Union([Type.Literal('read'), Type.Literal('read_write')]),
    expiresAt: Type.Optional(DateTime),
  },
  { additionalProperties: false },
);
type CreatePermission = Static<typeof CreatePermission>;
const SessionQuery = Type.Object({ sessionId: Uuid, zone: Zone }, { additionalProperties: false });
const AppendEntry = Type.Object(
  {
    sessionId: Uuid,
    zone: Zone,
    content: Type.String({ minLength: 1, maxLength: 16384 }),
    provenance: Type.Object(
      {
        source: Type.Unsafe<(typeof PROVENANCE_SOURCES)[number]>(
          Type.Union(PROVENANCE_SOURCES.map((s) => Type.Literal(s))),
        ),
        sourceRef: Type.Optional(Type.String({ pattern: '^[A-Za-z0-9._:/@#-]{1,300}$' })),
      },
      { additionalProperties: false },
    ),
  },
  { additionalProperties: false },
);
type AppendEntry = Static<typeof AppendEntry>;
const MemoryEntry = Type.Object({
  id: Uuid,
  contextId: Uuid,
  sessionId: Uuid,
  zone: Zone,
  content: Type.String(),
  contentDigest: Type.String(),
  provenance: Type.Record(Type.String(), Type.Unknown()),
  verified: Type.Boolean(),
  trust: Type.Literal('untrusted'),
  createdBy: Uuid,
  createdAt: DateTime,
});

const call = (req: FastifyRequest, q: Queryable, organizationId: string, projectId: string) => ({
  q,
  organizationId,
  projectId,
  principalId: requirePrincipal(req).id,
  correlationId: req.id,
});

/** Records a context denial for the audit chain (written in onSend, the request transaction is rolled back). */
async function audited<T>(
  req: FastifyRequest,
  projectId: string,
  contextId: string,
  action: string,
  fn: () => Promise<T>,
): Promise<T> {
  try {
    return await fn();
  } catch (err) {
    if (err instanceof JinxedError && (err.code === 'FORBIDDEN' || err.code === 'NOT_FOUND')) {
      recordDenial(req, {
        action,
        reasonCode:
          typeof err.details?.['reason'] === 'string'
            ? err.details['reason']
            : 'CONTEXT_NOT_VISIBLE',
        organizationId: requirePrincipal(req).projects.get(projectId)?.organizationId,
        projectId,
        resourceId: `context:${contextId}`,
      });
    }
    throw err;
  }
}

/**
 * Context Service endpoints (spec §9.1). Memory access requires an explicit permission AND that the request declares
 * exactly the context's session and zone; the database re-checks both on every read and write (RLS, 0009). Agent
 * sessions (WP-05) will derive session/zone from their credentials instead of the request.
 */
export function contextRoutes(app: FastifyInstance, ctx: ApiContext): void {
  app.post<{ Params: { projectId: string }; Body: CreateContext }>(
    '/projects/:projectId/contexts',
    {
      schema: {
        tags: ['contexts'],
        summary:
          'Create a context namespace (agent instance + session + zone) — project owner/admin',
        params: ProjectIdParams,
        headers: idempotencyHeader,
        body: CreateContext,
        response: withErrors({ 201: Context }),
      },
    },
    async (req, reply) => {
      requireIdempotencyKey(req);
      const { projectId } = req.params;
      const c = await inProject(
        ctx,
        req,
        projectId,
        'project.contexts.manage',
        { lock: false },
        ({ q, organizationId }) => createContext(call(req, q, organizationId, projectId), req.body),
      );
      return reply.status(201).send(c);
    },
  );

  app.get<{ Params: { projectId: string } }>(
    '/projects/:projectId/contexts',
    {
      schema: {
        tags: ['contexts'],
        summary:
          'Contexts visible to the caller (owner/admin: all; others: those they hold a permission for)',
        params: ProjectIdParams,
        response: withErrors({ 200: pageOfSchema(Context) }),
      },
    },
    async (req) => {
      const { projectId } = req.params;
      const items = await inProject(
        ctx,
        req,
        projectId,
        'project.contexts.read',
        { lock: false },
        ({ q, organizationId }) => listContexts(call(req, q, organizationId, projectId)),
      );
      return { items, nextCursor: null };
    },
  );

  app.post<{ Params: { projectId: string; contextId: string }; Body: CreatePermission }>(
    '/projects/:projectId/contexts/:contextId/permissions',
    {
      schema: {
        tags: ['contexts'],
        summary: 'Grant an explicit context permission to a project member — project owner/admin',
        params: ContextParams,
        headers: idempotencyHeader,
        body: CreatePermission,
        response: withErrors({ 201: Type.Object({ id: Uuid }) }),
      },
    },
    async (req, reply) => {
      requireIdempotencyKey(req);
      const { projectId, contextId } = req.params;
      const p = await inProject(
        ctx,
        req,
        projectId,
        'project.contexts.manage',
        { lock: false },
        ({ q, organizationId }) =>
          grantContextPermission(call(req, q, organizationId, projectId), contextId, req.body),
      );
      return reply.status(201).send(p);
    },
  );

  app.post<{ Params: { projectId: string; contextId: string; permissionId: string } }>(
    '/projects/:projectId/contexts/:contextId/permissions/:permissionId/revoke',
    {
      schema: {
        tags: ['contexts'],
        summary: 'Revoke a context permission (effective for the next read) — project owner/admin',
        params: PermissionParams,
        headers: idempotencyHeader,
        response: withErrors({ 200: Type.Object({ id: Uuid, revoked: Type.Boolean() }) }),
      },
    },
    async (req) => {
      requireIdempotencyKey(req);
      const { projectId, contextId, permissionId } = req.params;
      await inProject(
        ctx,
        req,
        projectId,
        'project.contexts.manage',
        { lock: false },
        ({ q, organizationId }) =>
          revokeContextPermission(call(req, q, organizationId, projectId), contextId, permissionId),
      );
      return { id: permissionId, revoked: true };
    },
  );

  app.post<{ Params: { projectId: string; contextId: string }; Body: AppendEntry }>(
    '/projects/:projectId/contexts/:contextId/entries',
    {
      schema: {
        tags: ['contexts'],
        summary:
          'Append an (untrusted, unverified) memory entry; requires read_write permission and the context’s exact session + zone',
        params: ContextParams,
        headers: idempotencyHeader,
        body: AppendEntry,
        response: withErrors({ 201: MemoryEntry }),
      },
    },
    async (req, reply) => {
      requireIdempotencyKey(req);
      const { projectId, contextId } = req.params;
      const session = { sessionId: req.body.sessionId, zone: req.body.zone };
      const e = await audited(req, projectId, contextId, 'project.contexts.write', () =>
        inProject(
          ctx,
          req,
          projectId,
          'project.contexts.write',
          { lock: false, session },
          ({ q, organizationId }) =>
            appendMemory(call(req, q, organizationId, projectId), contextId, session, {
              content: req.body.content,
              provenance: req.body.provenance,
            }),
        ),
      );
      return reply.status(201).send(e);
    },
  );

  app.get<{
    Params: { projectId: string; contextId: string };
    Querystring: { sessionId: string; zone: SessionZone };
  }>(
    '/projects/:projectId/contexts/:contextId/entries',
    {
      schema: {
        tags: ['contexts'],
        summary:
          'Read memory entries — explicit permission checked on every read, only within the context’s session + zone',
        params: ContextParams,
        querystring: SessionQuery,
        response: withErrors({ 200: pageOfSchema(MemoryEntry) }),
      },
    },
    async (req) => {
      const { projectId, contextId } = req.params;
      const session = { sessionId: req.query.sessionId, zone: req.query.zone };
      const items = await audited(req, projectId, contextId, 'project.contexts.read', () =>
        inProject(
          ctx,
          req,
          projectId,
          'project.contexts.read',
          { lock: false, session },
          ({ q, organizationId }) =>
            readMemory(call(req, q, organizationId, projectId), contextId, session),
        ),
      );
      return { items, nextCursor: null };
    },
  );
}
