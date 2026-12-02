import type { FastifyInstance } from 'fastify';
import type { ApiContext } from './context';
import { authenticateRequest } from './access';
import { ErrorBody } from './schemas';
import { assignmentRoutes } from './routes/assignments';
import { eventRoutes } from './routes/events';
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
    app.addHook('onRequest', async (req) => {
      await authenticateRequest(ctx, req);
    });
    orgRoutes(app, ctx);
    projectRoutes(app, ctx);
    memberRoutes(app, ctx);
    orchestrationRoutes(app, ctx);
    assignmentRoutes(app, ctx);
    eventRoutes(app, ctx);
  };
}
