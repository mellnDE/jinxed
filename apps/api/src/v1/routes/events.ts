import { PassThrough } from 'node:stream';
import { setTimeout as sleep } from 'node:timers/promises';
import type { FastifyInstance } from 'fastify';
import { Type } from '@sinclair/typebox';
import { JinxedError } from '@jinxed/contracts';
import { authorize, resolveScope } from '@jinxed/authz';
import { withScope } from '@jinxed/persistence';
import type { ApiContext } from '../context';
import { inProject, loadPrincipal } from '../access';
import { iso, requirePrincipal } from '../http';
import { ProjectIdParams, withErrors } from '../schemas';

interface EventRow {
  seq: string;
  id: string;
  type: string;
  schema_version: number;
  actor_id: string;
  aggregate_id: string;
  aggregate_version: number;
  correlation_id: string;
  payload: Record<string, unknown>;
  occurred_at: Date;
}

const BATCH = 200;
const CURSOR_RE = /^\d{1,18}$/;

/**
 * GET /projects/{id}/events — Server-Sent Events from the project event feed (spec §15).
 * - authorized on subscribe (non-members get the normal 404 JSON error, no stream);
 * - membership is re-loaded from the DB on EVERY poll; if it is gone the stream sends `end` and closes;
 * - the cursor (Last-Event-ID) is a per-project sequence, and every query is filtered by project AND runs under the
 *   caller's RLS scope, so a cursor from another project can never replay that project's events.
 */
export function eventRoutes(app: FastifyInstance, ctx: ApiContext): void {
  const open = new Map<string, number>();

  app.get<{ Params: { projectId: string } }>(
    '/projects/:projectId/events',
    {
      schema: {
        tags: ['events'],
        summary: 'Project event stream (text/event-stream). Send Last-Event-ID to resume.',
        params: ProjectIdParams,
        response: withErrors({
          200: Type.String({ description: 'text/event-stream frames' }),
        }),
      },
    },
    async (req, reply) => {
      const principal = requirePrincipal(req);
      const projectId = req.params.projectId;
      const rawCursor = req.headers['last-event-id'];
      if (
        rawCursor !== undefined &&
        (typeof rawCursor !== 'string' || !CURSOR_RE.test(rawCursor))
      ) {
        throw new JinxedError('VALIDATION_ERROR', 'invalid Last-Event-ID');
      }
      const { organizationId, cursor: start } = await inProject(
        ctx,
        req,
        projectId,
        'project.events.subscribe',
        { lock: false },
        async ({ q, organizationId }) => {
          if (typeof rawCursor === 'string') return { organizationId, cursor: BigInt(rawCursor) };
          const r = await q.query<{ s: string }>(
            `SELECT COALESCE(MAX(seq), 0)::text AS s FROM jinxed.project_events
             WHERE organization_id = $1 AND project_id = $2`,
            [organizationId, projectId],
          );
          return { organizationId, cursor: BigInt(r.rows[0]!.s) };
        },
      );
      const count = open.get(principal.id) ?? 0;
      if (count >= ctx.sse.maxStreamsPerPrincipal) {
        throw new JinxedError('RATE_LIMITED', 'too many open event streams');
      }
      open.set(principal.id, count + 1);

      const stream = new PassThrough();
      const abort = new AbortController();
      reply.raw.on('close', () => abort.abort());
      const write = (s: string) => {
        if (!stream.writableEnded) stream.write(s);
      };

      const loop = async () => {
        let cursor = start;
        const deadline = Date.now() + ctx.sse.maxStreamMs;
        write(`retry: ${ctx.sse.retryMs}\n\n`);
        try {
          while (!abort.signal.aborted) {
            // Re-check membership against the DB (not the subscribe-time snapshot).
            const now = await loadPrincipal(ctx, principal.id, principal.kind);
            const allowed = authorize(now, 'project.events.subscribe', {
              organizationId,
              projectId,
            });
            const scope = resolveScope(now, organizationId);
            if (!allowed.allow || !scope) {
              ctx.logger.info('sse.closed', { requestId: req.id, reason: 'scope_revoked' });
              write(`event: end\ndata: {"reason":"scope_revoked"}\n\n`);
              return;
            }
            const rows = await withScope(
              ctx.pool,
              scope,
              async (q) =>
                (
                  await q.query<EventRow>(
                    `SELECT seq::text AS seq, id, type, schema_version, actor_id, aggregate_id, aggregate_version,
                          correlation_id, payload, occurred_at
                   FROM jinxed.project_events
                   WHERE organization_id = $1 AND project_id = $2 AND seq > $3
                     -- same-snapshot membership re-check: events committed together with a revocation never leak
                     AND EXISTS (SELECT 1 FROM jinxed.project_memberships m
                                 WHERE m.organization_id = $1 AND m.project_id = $2 AND m.user_id = $4
                                   AND m.revoked_at IS NULL)
                   -- the table column, NOT the text alias above: ordering by the alias was lexicographic ("10" < "9"),
                   -- which regressed the cursor and re-sent events (found by the G09 SSE reconnect gate)
                   ORDER BY project_events.seq LIMIT ${BATCH}`,
                    [organizationId, projectId, cursor.toString(), principal.id],
                  )
                ).rows,
            );
            for (const e of rows) {
              const data = {
                eventId: e.id,
                seq: Number(e.seq),
                type: e.type,
                schemaVersion: e.schema_version,
                organizationId,
                projectId,
                actorId: e.actor_id,
                aggregateId: e.aggregate_id,
                aggregateVersion: e.aggregate_version,
                correlationId: e.correlation_id,
                occurredAt: iso(e.occurred_at),
                payload: e.payload,
              };
              write(`id: ${e.seq}\nevent: ${e.type}\ndata: ${JSON.stringify(data)}\n\n`);
              cursor = BigInt(e.seq);
            }
            if (rows.length === BATCH) continue;
            if (Date.now() >= deadline) {
              write(`event: end\ndata: {"reason":"max_duration"}\n\n`);
              return;
            }
            await sleep(ctx.sse.pollIntervalMs, undefined, { signal: abort.signal }).catch(
              () => {},
            );
          }
        } catch (err) {
          ctx.logger.error('sse.failed', { requestId: req.id, err });
          write(`event: end\ndata: {"reason":"error"}\n\n`);
        } finally {
          open.set(principal.id, (open.get(principal.id) ?? 1) - 1);
          stream.end();
        }
      };

      reply
        .header('content-type', 'text/event-stream; charset=utf-8')
        .header('cache-control', 'no-store')
        .header('x-accel-buffering', 'no');
      void loop();
      return reply.send(stream);
    },
  );
}
