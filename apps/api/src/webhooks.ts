import type { FastifyInstance } from 'fastify';
import { Type } from '@sinclair/typebox';
import { MAX_WEBHOOK_BYTES } from '@jinxed/git-provider';
import type { GitLifecycleService } from '@jinxed/software-lifecycle';
import type { Logger } from '@jinxed/observability';

export interface WebhookPluginOptions {
  logger: Logger;
  git: GitLifecycleService | null;
}

const WebhookResponse = Type.Object({
  status: Type.Union(['accepted', 'duplicate', 'ignored', 'rejected'].map((s) => Type.Literal(s))),
  reason: Type.Optional(Type.String()),
});

/**
 * POST /api/v1/webhooks/:provider (ADR-0024). No user or worker credentials: the request is authenticated ONLY by the
 * provider signature, verified with the per-installation webhook secret (secret broker, purpose `git.webhook.verify`)
 * over the RAW body. Unknown routes and bad signatures answer the same 401 (no enumeration of installations). A
 * verified delivery is deduplicated by its delivery id and never trusted for state: the service re-reads the named
 * objects from the provider. The payload is untrusted data.
 */
export function webhookPlugin(opts: WebhookPluginOptions) {
  return async (app: FastifyInstance) => {
    // Raw body (the signature covers the exact bytes); JSON is parsed by the service after verification only.
    app.removeAllContentTypeParsers();
    app.addContentTypeParser(
      '*',
      { parseAs: 'buffer', bodyLimit: MAX_WEBHOOK_BYTES },
      (_req, body, done) => done(null, body),
    );
    // Own error shape inside this plugin (oversized/malformed bodies never reach the service; no input echo).
    app.setErrorHandler((err, req, reply) => {
      const status = (err as { statusCode?: number }).statusCode;
      if (status === 413)
        return reply.status(413).send({ status: 'rejected', reason: 'WEBHOOK_TOO_LARGE' });
      if (status && status >= 400 && status < 500) {
        return reply.status(400).send({ status: 'rejected', reason: 'WEBHOOK_INVALID' });
      }
      opts.logger.error('git.webhook.error', { requestId: req.id, err });
      return reply.status(503).send({ status: 'rejected', reason: 'WEBHOOK_UNAVAILABLE' });
    });
    app.post<{ Params: { provider: string } }>(
      '/:provider',
      {
        bodyLimit: MAX_WEBHOOK_BYTES,
        schema: {
          tags: ['webhooks'],
          summary:
            'Provider webhook (signature over the raw body; delivery id dedup; replay window for the fake provider). 202 = accepted/duplicate/ignored; 401 = signature or route rejected (identical); the payload is never trusted for state — the named objects are re-read from the provider.',
          security: [],
          params: Type.Object({ provider: Type.String() }),
          response: {
            200: WebhookResponse,
            202: WebhookResponse,
            400: WebhookResponse,
            401: WebhookResponse,
            404: WebhookResponse,
            413: WebhookResponse,
            503: WebhookResponse,
          },
        },
      },
      async (req, reply) => {
        if (!opts.git) {
          return reply.status(503).send({ status: 'rejected', reason: 'GIT_NOT_CONFIGURED' });
        }
        const raw = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
        const res = await opts.git.ingestWebhook(req.params.provider, req.headers, raw);
        opts.logger.info('git.webhook', {
          requestId: req.id,
          provider: req.params.provider,
          status: res.status,
          outcome: res.body.status,
          reason: res.body.reason ?? null,
        });
        return reply.status(res.status).send(res.body);
      },
    );
  };
}
