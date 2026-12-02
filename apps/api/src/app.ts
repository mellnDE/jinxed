import Fastify, { type FastifyInstance } from 'fastify';
import { randomUUID } from 'node:crypto';
import { JinxedError, type ErrorBody } from '@jinxed/contracts';
import type { Logger } from '@jinxed/observability';
import { checkReadiness, type DependencyCheck, type DependencyName } from './health';

export interface AppDeps {
  logger: Logger;
  checks: Record<DependencyName, DependencyCheck>;
}

export function buildApp(deps: AppDeps): FastifyInstance {
  const app = Fastify({
    logger: false,
    bodyLimit: 1_048_576,
    genReqId: () => randomUUID(),
    requestIdHeader: false,
  });

  app.addHook('onRequest', async (req, reply) => {
    reply.header('x-request-id', req.id);
    reply.header('x-content-type-options', 'nosniff');
    reply.header('cache-control', 'no-store');
  });
  app.addHook('onResponse', async (req, reply) => {
    deps.logger.info('request', {
      requestId: req.id,
      method: req.method,
      route: req.routeOptions.url ?? 'unmatched',
      status: reply.statusCode,
      ms: Math.round(reply.elapsedTime),
    });
  });

  app.setErrorHandler((err, req, reply) => {
    if (err instanceof JinxedError) {
      const body: ErrorBody = {
        error: { code: err.code, message: err.message, requestId: req.id },
      };
      return reply.status(err.httpStatus).send(body);
    }
    const e = err as { validation?: unknown; statusCode?: number; message?: string };
    if (e.validation) {
      const body: ErrorBody = {
        error: {
          code: 'VALIDATION_ERROR',
          message: e.message ?? 'invalid request',
          requestId: req.id,
        },
      };
      return reply.status(400).send(body);
    }
    deps.logger.error('unhandled error', { requestId: req.id, err });
    const body: ErrorBody = {
      error: { code: 'DEPENDENCY_UNAVAILABLE', message: 'internal error', requestId: req.id },
    };
    return reply.status(500).send(body);
  });
  app.setNotFoundHandler((req, reply) => {
    const body: ErrorBody = {
      error: { code: 'NOT_FOUND', message: 'not found', requestId: req.id },
    };
    return reply.status(404).send(body);
  });

  app.get('/health/live', async () => ({ status: 'live' }));
  app.get('/health/ready', async (_req, reply) => {
    const report = await checkReadiness(deps.checks);
    return reply.status(report.status === 'ready' ? 200 : 503).send(report);
  });

  return app;
}
