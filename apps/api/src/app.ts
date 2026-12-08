import Fastify, { type FastifyInstance, type FastifyReply } from 'fastify';
import rateLimit from '@fastify/rate-limit';
import swagger from '@fastify/swagger';
import { randomUUID } from 'node:crypto';
import { JinxedError, type ErrorBody, type ErrorCode } from '@jinxed/contracts';
import { ActionBroker } from '@jinxed/action-broker';
import { ArtifactGateway } from '@jinxed/artifact-gateway';
import { GitLifecycleService, gitExecutors } from '@jinxed/software-lifecycle';
import type { Logger } from '@jinxed/observability';
import { checkReadiness, type DependencyCheck, type DependencyName } from './health';
import { DEFAULT_SSE, type ApiDeps } from './v1/context';
import { fromDbError } from './v1/errors';
import { v1Plugin } from './v1/plugin';
import { workerGatewayPlugin } from './worker/gateway';
import { webhookPlugin } from './webhooks';

export interface AppDeps {
  logger: Logger;
  checks: Record<DependencyName, DependencyCheck>;
  /** When present, the authenticated REST API /api/v1 is mounted. */
  api?: ApiDeps;
  /** Fastify trust-proxy (client IP for rate limits / the worker gateway guard); default false. */
  trustProxy?: false | number | string[];
}

export const OPENAPI_INFO = {
  title: 'jinxed API',
  version: '1.0.0',
  description:
    'REST /api/v1 (spec §15). All endpoints authenticate and authorize server-side. Out-of-scope ids return the same 404 as missing ids. POST requires Idempotency-Key; PATCH/DELETE and lifecycle actions require If-Match.',
};

export function buildApp(deps: AppDeps): FastifyInstance {
  const app = Fastify({
    logger: false,
    bodyLimit: 1_048_576,
    genReqId: () => randomUUID(),
    requestIdHeader: false,
    trustProxy: deps.trustProxy ?? false,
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

  const send = (
    reply: FastifyReply,
    reqId: string,
    code: ErrorCode,
    status: number,
    message: string,
    details?: Record<string, unknown>,
  ) => {
    const body: ErrorBody = {
      error: { code, message, requestId: reqId, ...(details ? { details } : {}) },
    };
    return reply.status(status).send(body);
  };

  app.setErrorHandler((err, req, reply) => {
    const mapped = err instanceof JinxedError ? err : fromDbError(err);
    if (mapped) {
      if (mapped.code === 'FORBIDDEN' && !(err instanceof JinxedError)) {
        const sqlstate = (err as { code?: string }).code;
        deps.logger.warn('db.denied', { requestId: req.id, sqlstate });
        const denials = (req as { denials?: unknown }).denials;
        if (Array.isArray(denials)) {
          denials.push({
            action: 'db.write',
            reasonCode: sqlstate === '42501' ? 'DB_RLS_OR_PRIVILEGE' : 'DB_RIGHTS_CHECK',
            resourceId: `route:${(req.routeOptions.url ?? 'unmatched').replace(/[^A-Za-z0-9._:/@-]/g, '_')}`,
          });
        }
      }
      if (mapped.details?.reason === 'TRANSIENT_DB_CONFLICT') {
        deps.logger.warn('db.transient_conflict', {
          requestId: req.id,
          sqlstate: (err as { code?: string }).code,
          route: req.routeOptions.url ?? 'unmatched',
        });
      }
      return send(reply, req.id, mapped.code, mapped.httpStatus, mapped.message, mapped.details);
    }
    const e = err as {
      validation?: unknown;
      validationContext?: string;
      statusCode?: number;
      message?: string;
    };
    if (e.validation) {
      // Malformed path ids are indistinguishable from unknown ones (no enumeration, no input echo).
      if (e.validationContext === 'params')
        return send(reply, req.id, 'NOT_FOUND', 404, 'not found');
      return send(reply, req.id, 'VALIDATION_ERROR', 400, e.message ?? 'invalid request');
    }
    if (e.statusCode && e.statusCode >= 400 && e.statusCode < 500) {
      return send(reply, req.id, 'VALIDATION_ERROR', 400, 'invalid request');
    }
    deps.logger.error('unhandled error', { requestId: req.id, err });
    return send(reply, req.id, 'DEPENDENCY_UNAVAILABLE', 500, 'internal error');
  });
  app.setNotFoundHandler((req, reply) => send(reply, req.id, 'NOT_FOUND', 404, 'not found'));

  app.get('/health/live', async () => ({ status: 'live' }));
  app.get('/health/ready', async (_req, reply) => {
    const report = await checkReadiness(deps.checks);
    return reply.status(report.status === 'ready' ? 200 : 503).send(report);
  });

  if (deps.api) {
    const api = deps.api;
    void app.register(rateLimit, {
      global: true,
      max: api.rateLimit?.max ?? 600,
      timeWindow: api.rateLimit?.timeWindowMs ?? 60_000,
      allowList: (req) => !req.url.startsWith('/api/'),
      errorResponseBuilder: () => new JinxedError('RATE_LIMITED', 'rate limit exceeded'),
    });
    void app.register(swagger, {
      hideUntagged: true,
      refResolver: {
        buildLocalReference: (json, _baseUri, _fragment, i) =>
          typeof json.$id === 'string' ? json.$id : `def-${i}`,
      },
      openapi: {
        openapi: '3.0.3',
        info: OPENAPI_INFO,
        components: {
          securitySchemes: {
            workerSession: {
              type: 'http',
              scheme: 'bearer',
              description:
                'Worker protocol only (/api/v1/worker/*): short-lived worker session secret from enrollment (ADR-0020).',
            },
            devUser: {
              type: 'apiKey',
              in: 'header',
              name: 'x-jinxed-dev-user',
              description: 'DEV/TEST ONLY fictional identities; refused in production (ADR-0005).',
            },
            oidc: { type: 'http', scheme: 'bearer', bearerFormat: 'JWT' },
          },
        },
        security: [{ devUser: [] }, { oidc: [] }],
      },
    });
    // ONE broker for the user API and the worker gateway; WP-10 provider executors are injected when a Git provider
    // registry is configured (they can never override a built-in executor).
    const gitRuntime = api.git
      ? {
          providers: api.git.providers,
          secrets: api.secrets,
          ...(api.git.timeoutMs ? { timeoutMs: api.git.timeoutMs } : {}),
        }
      : null;
    const broker = new ActionBroker({
      secrets: api.secrets,
      ...(gitRuntime ? { executors: gitExecutors(gitRuntime) } : {}),
    });
    const git = gitRuntime
      ? new GitLifecycleService({ pool: api.pool, runtime: gitRuntime })
      : null;
    const artifactGateway = api.artifacts
      ? new ArtifactGateway(api.artifacts.store, api.artifacts.scanner)
      : null;
    const llmProxyResolved = {
      allowLocalProviders: api.llmProxy?.allowLocalProviders ?? api.profile !== 'production',
      localProviderAllowlist: api.llmProxy?.localProviderAllowlist ?? [
        '127.0.0.1:11434',
        'localhost:11434',
        '127.0.0.1:8000',
        'localhost:8000',
      ],
      signingSecret:
        api.llmProxy?.signingSecret ??
        (api.profile === 'production' ? '' : 'jinxed-dev-only-not-a-secret'),
      ...(api.llmProxy?.fetchImpl ? { fetchImpl: api.llmProxy.fetchImpl } : {}),
      ...(api.llmProxy?.lookupFn ? { lookupFn: api.llmProxy.lookupFn } : {}),
    };
    void app.register(
      v1Plugin({
        pool: api.pool,
        logger: deps.logger,
        authenticator: api.authenticator,
        directory: api.directory,
        profile: api.profile ?? 'development',
        secrets: api.secrets,
        llmProxy: llmProxyResolved,
        sse: { ...DEFAULT_SSE, ...api.sse },
        broker,
        artifacts: artifactGateway,
        git,
      }),
      { prefix: '/api/v1' },
    );
    // Sibling of /api/v1 (own auth; user credentials are not accepted there and worker sessions not on user routes).
    void app.register(
      workerGatewayPlugin({
        pool: api.pool,
        logger: deps.logger,
        artifacts: artifactGateway,
        broker,
        git,
        llmProxy: {
          ...llmProxyResolved,
          secrets: api.secrets,
          profile: api.profile ?? 'development',
        },
        ...(api.worker?.sessionTtlSeconds
          ? { sessionTtlSeconds: api.worker.sessionTtlSeconds }
          : {}),
        ...(api.worker?.fetchAllowlist ? { fetchAllowlist: api.worker.fetchAllowlist } : {}),
        ...(api.worker?.unauthenticated ? { unauthenticated: api.worker.unauthenticated } : {}),
      }),
      { prefix: '/api/v1/worker' },
    );
    // Provider webhooks: no user/worker auth — authenticity is the per-installation signature (ADR-0024).
    void app.register(webhookPlugin({ logger: deps.logger, git }), { prefix: '/api/v1/webhooks' });
  }

  return app;
}
