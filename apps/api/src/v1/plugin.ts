import type { FastifyInstance } from 'fastify';
import type { ApiContext } from './context';
import { authenticateRequest, flushDenials } from './access';
import { ErrorBody } from './schemas';
import { actionRoutes } from './routes/actions';
import { artifactRoutes } from './routes/artifacts';
import { assignmentRoutes } from './routes/assignments';
import { contextRoutes } from './routes/contexts';
import { eventRoutes } from './routes/events';
import { gitRoutes } from './routes/git';
import { governanceRoutes } from './routes/governance';
import { memberRoutes } from './routes/members';
import { orchestrationRoutes } from './routes/orchestration';
import { orchestrationRuntimeRoutes } from './routes/orchestration-runtime';
import { verificationRoutes } from './routes/verification';
import { orgRoutes } from './routes/orgs';
import { projectRoutes } from './routes/projects';
import { providerRoutes } from './routes/providers';
import { readModelRoutes } from './routes/read-models';
import { taskRoutes } from './routes/tasks';
import { workerRoutes } from './routes/workers';

/**
 * /api/v1. Every route authenticates in onRequest (before validation, so unauthenticated callers cannot probe ids)
 * and authorizes per handler via @jinxed/authz; RLS enforces the same scope again in the DB.
 */
const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

export function v1Plugin(ctx: ApiContext) {
  return async (app: FastifyInstance) => {
    app.addSchema(ErrorBody);
    app.decorateRequest('principal', null);
    app.decorateRequest('denials', null);
    app.addHook('onRequest', async (req) => {
      req.denials = [];
      await authenticateRequest(ctx, req);
    });
    // Denials are written to the hash-chained audit store before the response leaves (own transaction, because the
    // request's own transaction has been rolled back).
    // Fail closed for mutations (review WP-03 #9): if a denial of a state-changing request cannot be audited, the
    // request fails with 503 instead of returning its denial. Read-only requests keep their (already denying)
    // response and log the failed write — a read denial never changes state, and turning every read into 503 while
    // the audit store is down would not add protection (documented in docs/threat-model.md).
    app.addHook('onSend', async (req, reply, payload) => {
      const ok = await flushDenials(ctx, req);
      if (ok || SAFE_METHODS.has(req.method)) return payload;
      reply.code(503).header('content-type', 'application/json; charset=utf-8');
      return JSON.stringify({
        error: {
          code: 'DEPENDENCY_UNAVAILABLE',
          message: 'audit store unavailable; the request was not processed',
          requestId: req.id,
        },
      });
    });
    orgRoutes(app, ctx);
    projectRoutes(app, ctx);
    providerRoutes(app, ctx);
    memberRoutes(app, ctx);
    orchestrationRoutes(app, ctx);
    assignmentRoutes(app, ctx);
    eventRoutes(app, ctx);
    governanceRoutes(app, ctx);
    actionRoutes(app, ctx);
    artifactRoutes(app, ctx);
    contextRoutes(app, ctx);
    taskRoutes(app, ctx);
    workerRoutes(app, ctx);
    orchestrationRuntimeRoutes(app, ctx);
    verificationRoutes(app, ctx);
    gitRoutes(app, ctx);
    readModelRoutes(app, ctx);
  };
}
