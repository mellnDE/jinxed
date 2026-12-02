import type { FastifyInstance } from 'fastify';
import type { ApiContext } from './context';
import { authenticateRequest, flushDenials } from './access';
import { ErrorBody } from './schemas';
import { actionRoutes } from './routes/actions';
import { artifactRoutes } from './routes/artifacts';
import { assignmentRoutes } from './routes/assignments';
import { contextRoutes } from './routes/contexts';
import { eventRoutes } from './routes/events';
import { governanceRoutes } from './routes/governance';
import { memberRoutes } from './routes/members';
import { orchestrationRoutes } from './routes/orchestration';
import { orgRoutes } from './routes/orgs';
import { projectRoutes } from './routes/projects';

/**
 * /api/v1. Every route authenticates in onRequest (before validation, so unauthenticated callers cannot probe ids)
 * and authorizes per handler via @jinxed/authz; RLS enforces the same scope again in the DB.
 */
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
    app.addHook('onSend', async (req, _reply, payload) => {
      await flushDenials(ctx, req);
      return payload;
    });
    orgRoutes(app, ctx);
    projectRoutes(app, ctx);
    memberRoutes(app, ctx);
    orchestrationRoutes(app, ctx);
    assignmentRoutes(app, ctx);
    eventRoutes(app, ctx);
    governanceRoutes(app, ctx);
    actionRoutes(app, ctx);
    artifactRoutes(app, ctx);
    contextRoutes(app, ctx);
  };
}
