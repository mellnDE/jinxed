import type { FastifyInstance, FastifyRequest } from 'fastify';
import { Type, type Static } from '@sinclair/typebox';
import { JinxedError } from '@jinxed/contracts';
import type { ArtifactGateway, ArtifactVersionView } from '@jinxed/artifact-gateway';
import { appendAuditEvent } from '@jinxed/audit';
import { SESSION_ZONES, type Queryable, type SessionZone } from '@jinxed/persistence';
import type { ApiContext } from '../context';
import { inProject, recordDenial } from '../access';
import { notFound } from '../errors';
import { requireIdempotencyKey, requirePrincipal } from '../http';
import {
  DateTime,
  idempotencyHeader,
  pageOfSchema,
  ProjectIdParams,
  Uuid,
  withErrors,
} from '../schemas';

const Classification = Type.Unsafe<'public' | 'internal' | 'confidential' | 'restricted'>(
  Type.Union(['public', 'internal', 'confidential', 'restricted'].map((c) => Type.Literal(c))),
);
const ArtifactVersion = Type.Object({
  artifactId: Uuid,
  versionId: Uuid,
  version: Type.Integer(),
  name: Type.String(),
  sha256: Type.String(),
  sizeBytes: Type.Integer(),
  mimeType: Type.String(),
  classification: Type.String(),
  state: Type.Union([Type.Literal('released'), Type.Literal('rejected')]),
  scanVerdict: Type.String(),
  ref: Type.String(),
  createdAt: DateTime,
});
/** Base64 of at most MAX_ARTIFACT_BYTES (5 MiB) → ≤ 6,990,508 characters. */
const Upload = Type.Object(
  {
    name: Type.String({ minLength: 1, maxLength: 128 }),
    mimeType: Type.String({ maxLength: 100 }),
    classification: Classification,
    contentBase64: Type.String({
      minLength: 4,
      maxLength: 6_990_508,
      pattern: '^[A-Za-z0-9+/]*={0,2}$',
    }),
  },
  { additionalProperties: false },
);
type Upload = Static<typeof Upload>;
const ArtifactParams = Type.Object({ projectId: Uuid, artifactId: Uuid });
const GrantParams = Type.Object({ projectId: Uuid, artifactId: Uuid, grantId: Uuid });
const CreateGrant = Type.Object(
  {
    principalId: Uuid,
    access: Type.Union([Type.Literal('read'), Type.Literal('write')]),
    sessionId: Type.Optional(Uuid),
    expiresAt: Type.Optional(DateTime),
  },
  { additionalProperties: false },
);
type CreateGrant = Static<typeof CreateGrant>;
const Grant = Type.Object({ id: Uuid, revoked: Type.Boolean() });
const Zone = Type.Unsafe<SessionZone>(Type.Union(SESSION_ZONES.map((z) => Type.Literal(z))));
/**
 * Session selector for reads (review WP-03 #6): a session-bound grant is usable only when the read runs in that
 * session. `sessionId` + `zone` are set on the scoped transaction (jinxed.session_id/zone) and the DB grant check
 * (artifact_access) compares them. Until WP-05 the human caller declares its session (ADR-0018).
 */
const SessionSelector = {
  sessionId: Type.Optional(Uuid),
  zone: Type.Optional(Zone),
};
const ReadQuery = Type.Object(SessionSelector, { additionalProperties: false });
const ContentQuery = Type.Object(
  { versionId: Type.Optional(Uuid), ...SessionSelector },
  { additionalProperties: false },
);
type SessionQuery = { sessionId?: string; zone?: SessionZone };

function sessionOf(q: SessionQuery): { sessionId: string; zone: SessionZone } | undefined {
  if (q.sessionId === undefined && q.zone === undefined) return undefined;
  if (q.sessionId === undefined || q.zone === undefined) {
    throw new JinxedError('VALIDATION_ERROR', 'sessionId and zone must be given together');
  }
  return { sessionId: q.sessionId, zone: q.zone };
}

function gateway(ctx: ApiContext): ArtifactGateway {
  if (!ctx.artifacts)
    throw new JinxedError('DEPENDENCY_UNAVAILABLE', 'artifact storage is not configured');
  return ctx.artifacts;
}

function decodeBase64(s: string): Uint8Array {
  const b = Buffer.from(s, 'base64');
  // Reject non-canonical base64 (Buffer silently ignores garbage).
  if (b.toString('base64').replace(/=+$/, '') !== s.replace(/=+$/, '')) {
    throw new JinxedError('VALIDATION_ERROR', 'contentBase64 is not canonical base64');
  }
  return new Uint8Array(b);
}

function quarantinedError(v: ArtifactVersionView) {
  return new JinxedError('CONFLICT', 'artifact content was quarantined by the malware scanner', {
    reason: 'ARTIFACT_QUARANTINED',
    versionId: v.versionId,
    scanVerdict: v.scanVerdict,
  });
}

const call = (req: FastifyRequest, q: Queryable, organizationId: string, projectId: string) => ({
  q,
  organizationId,
  projectId,
  principalId: requirePrincipal(req).id,
  correlationId: req.id,
});

/**
 * Artifact Gateway endpoints (spec §8.2, §15). Every read is re-authorized against an explicit grant (a reference or
 * project membership is not a grant); content is served only through this proxy (no presigned URLs) after the hash
 * was verified.
 */
export function artifactRoutes(app: FastifyInstance, ctx: ApiContext): void {
  const upload = async (
    req: FastifyRequest<{ Params: { projectId: string; artifactId?: string }; Body: Upload }>,
  ) => {
    requireIdempotencyKey(req);
    const gw = gateway(ctx);
    const { projectId, artifactId } = req.params;
    const bytes = decodeBase64(req.body.contentBase64);
    const v = await inProject(
      ctx,
      req,
      projectId,
      'project.artifacts.write',
      { lock: false },
      ({ q, organizationId }) =>
        gw.upload(call(req, q, organizationId, projectId), {
          artifactId,
          name: req.body.name,
          mimeType: req.body.mimeType,
          classification: req.body.classification,
          bytes,
        }),
    );
    if (v.state !== 'released') throw quarantinedError(v);
    return v;
  };

  app.post<{ Params: { projectId: string }; Body: Upload }>(
    '/projects/:projectId/artifacts',
    {
      bodyLimit: 8 * 1024 * 1024,
      schema: {
        tags: ['artifacts'],
        summary:
          'Upload a new artifact (base64). Validated (name, size ≤ 5 MiB, MIME allowlist + sniffing), scanned; quarantined content answers 409 ARTIFACT_QUARANTINED. The uploader receives an explicit write grant.',
        params: ProjectIdParams,
        headers: idempotencyHeader,
        body: Upload,
        response: withErrors({ 201: ArtifactVersion }),
      },
    },
    async (req, reply) => reply.status(201).send(await upload(req)),
  );

  app.post<{ Params: { projectId: string; artifactId: string }; Body: Upload }>(
    '/projects/:projectId/artifacts/:artifactId/versions',
    {
      bodyLimit: 8 * 1024 * 1024,
      schema: {
        tags: ['artifacts'],
        summary: 'Upload a new version (requires a write grant on the artifact)',
        params: ArtifactParams,
        headers: idempotencyHeader,
        body: Upload,
        response: withErrors({ 201: ArtifactVersion }),
      },
    },
    async (req, reply) => reply.status(201).send(await upload(req)),
  );

  app.get<{ Params: { projectId: string }; Querystring: SessionQuery }>(
    '/projects/:projectId/artifacts',
    {
      schema: {
        tags: ['artifacts'],
        summary: 'Artifact versions the caller holds a grant for',
        params: ProjectIdParams,
        querystring: ReadQuery,
        response: withErrors({ 200: pageOfSchema(ArtifactVersion) }),
      },
    },
    async (req) => {
      const gw = gateway(ctx);
      const items = await inProject(
        ctx,
        req,
        req.params.projectId,
        'project.artifacts.read',
        { lock: false, session: sessionOf(req.query) },
        ({ q, organizationId, project }) => gw.list(q, organizationId, project.id),
      );
      return { items, nextCursor: null };
    },
  );

  app.get<{ Params: { projectId: string; artifactId: string }; Querystring: SessionQuery }>(
    '/projects/:projectId/artifacts/:artifactId',
    {
      schema: {
        tags: ['artifacts'],
        params: ArtifactParams,
        querystring: ReadQuery,
        response: withErrors({ 200: Type.Object({ versions: Type.Array(ArtifactVersion) }) }),
      },
    },
    async (req) => {
      const gw = gateway(ctx);
      const { projectId, artifactId } = req.params;
      const versions = await inProject(
        ctx,
        req,
        projectId,
        'project.artifacts.read',
        { lock: false, session: sessionOf(req.query) },
        ({ q, organizationId }) => gw.describe(call(req, q, organizationId, projectId), artifactId),
      );
      if (versions.length === 0) {
        recordDenial(req, {
          action: 'project.artifacts.read',
          reasonCode: 'ARTIFACT_GRANT_REQUIRED',
          organizationId: requirePrincipal(req).projects.get(projectId)?.organizationId,
          projectId,
          resourceId: `artifact:${artifactId}`,
        });
        throw notFound();
      }
      return { versions };
    },
  );

  app.get<{
    Params: { projectId: string; artifactId: string };
    Querystring: { versionId?: string } & SessionQuery;
  }>(
    '/projects/:projectId/artifacts/:artifactId/content',
    {
      schema: {
        tags: ['artifacts'],
        summary:
          'Download through the gateway (re-authorized per read, SHA-256 verified; attachment, nosniff, sandbox CSP). No presigned URLs exist.',
        params: ArtifactParams,
        querystring: ContentQuery,
        response: withErrors({ 200: Type.String({ format: 'binary' }) }),
      },
    },
    async (req, reply) => {
      const gw = gateway(ctx);
      const { projectId, artifactId } = req.params;
      const out = await inProject(
        ctx,
        req,
        projectId,
        'project.artifacts.read',
        { lock: false, session: sessionOf(req.query) },
        async ({ q, organizationId }) => {
          try {
            return await gw.read(
              call(req, q, organizationId, projectId),
              artifactId,
              req.query.versionId,
            );
          } catch (err) {
            if (err instanceof JinxedError && err.code === 'NOT_FOUND') {
              recordDenial(req, {
                action: 'project.artifacts.read',
                reasonCode: 'ARTIFACT_GRANT_REQUIRED',
                organizationId,
                projectId,
                resourceId: `artifact:${artifactId}`,
              });
            }
            throw err;
          }
        },
      );
      if (out.status === 'refused') {
        throw new JinxedError('CONFLICT', 'artifact content is not available', {
          reason: out.reason,
        });
      }
      return reply
        .status(200)
        .header('content-type', out.view.mimeType)
        .header('content-disposition', `attachment; filename="${out.view.name}"`)
        .header('content-security-policy', "default-src 'none'; sandbox")
        .header('x-artifact-sha256', out.view.sha256)
        .send(Buffer.from(out.bytes));
    },
  );

  app.post<{ Params: { projectId: string; artifactId: string }; Body: CreateGrant }>(
    '/projects/:projectId/artifacts/:artifactId/grants',
    {
      schema: {
        tags: ['artifacts'],
        summary:
          'Grant read (holders of a write grant, or project owner/admin) or write (owner/admin) access to a project member; optionally bound to one session and an expiry',
        params: ArtifactParams,
        headers: idempotencyHeader,
        body: CreateGrant,
        response: withErrors({ 201: Grant }),
      },
    },
    async (req, reply) => {
      requireIdempotencyKey(req);
      const { projectId, artifactId } = req.params;
      const g = await inProject(
        ctx,
        req,
        projectId,
        'project.artifacts.grant',
        { lock: false },
        async ({ q, organizationId }) => {
          const r = await q.query<{ id: string }>(
            `INSERT INTO jinxed.artifact_grants
             (organization_id, project_id, artifact_id, principal_id, session_id, access, granted_by, expires_at)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8) RETURNING id`,
            [
              organizationId,
              projectId,
              artifactId,
              req.body.principalId,
              req.body.sessionId ?? null,
              req.body.access,
              requirePrincipal(req).id,
              req.body.expiresAt ?? null,
            ],
          );
          const id = r.rows[0]!.id;
          await appendAuditEvent(q, {
            stream: { kind: 'project', organizationId, projectId },
            actorId: requirePrincipal(req).id,
            action: 'artifact.grant',
            resourceId: `artifact_grant:${id}`,
            decision: 'SUCCEEDED',
            correlationId: req.id,
            payload: { artifactId, principalId: req.body.principalId, access: req.body.access },
          });
          return { id, revoked: false };
        },
      );
      return reply.status(201).send(g);
    },
  );

  app.post<{ Params: { projectId: string; artifactId: string; grantId: string } }>(
    '/projects/:projectId/artifacts/:artifactId/grants/:grantId/revoke',
    {
      schema: {
        tags: ['artifacts'],
        summary:
          'Revoke a grant (its grantor or a project owner/admin); effective for the next read',
        params: GrantParams,
        headers: idempotencyHeader,
        response: withErrors({ 200: Grant }),
      },
    },
    async (req) => {
      requireIdempotencyKey(req);
      const { projectId, artifactId, grantId } = req.params;
      return inProject(
        ctx,
        req,
        projectId,
        'project.artifacts.grant',
        { lock: false },
        async ({ q, organizationId }) => {
          const r = await q.query(
            `UPDATE jinxed.artifact_grants SET revoked_at = now(), revoked_by = $5
           WHERE organization_id = $1 AND project_id = $2 AND artifact_id = $3 AND id = $4 AND revoked_at IS NULL`,
            [organizationId, projectId, artifactId, grantId, requirePrincipal(req).id],
          );
          if (r.rowCount !== 1) throw notFound();
          await appendAuditEvent(q, {
            stream: { kind: 'project', organizationId, projectId },
            actorId: requirePrincipal(req).id,
            action: 'artifact.grant.revoke',
            resourceId: `artifact_grant:${grantId}`,
            decision: 'SUCCEEDED',
            correlationId: req.id,
          });
          return { id: grantId, revoked: true };
        },
      );
    },
  );
}
