import { describe, expect, it } from 'vitest';
import { createLogger } from '@jinxed/observability';
import { buildApp } from './app';

const logger = createLogger({ sink: () => {} });
const up = async () => true;
const down = async () => false;
const hang = () => new Promise<boolean>(() => {});

describe('health endpoints', () => {
  it('live is always 200 and ready is 200 when all dependencies are up', async () => {
    const app = buildApp({ logger, checks: { postgres: up, nats: up, objectStorage: up } });
    expect((await app.inject('/health/live')).statusCode).toBe(200);
    const r = await app.inject('/health/ready');
    expect(r.statusCode).toBe(200);
    expect(r.json()).toEqual({
      status: 'ready',
      dependencies: { postgres: 'up', nats: 'up', objectStorage: 'up' },
    });
  });
  it('ready is 503 when any dependency is down, throws or hangs', async () => {
    const app = buildApp({
      logger,
      checks: {
        postgres: down,
        nats: async () => {
          throw new Error('x');
        },
        objectStorage: hang,
      },
    });
    const r = await app.inject('/health/ready');
    expect(r.statusCode).toBe(503);
    expect(r.json().status).toBe('not_ready');
  }, 10_000);
  it('unknown routes return typed NOT_FOUND without echoing input', async () => {
    const app = buildApp({ logger, checks: { postgres: up, nats: up, objectStorage: up } });
    const r = await app.inject('/api/v1/projects/<script>');
    expect(r.statusCode).toBe(404);
    expect(r.json().error.code).toBe('NOT_FOUND');
    expect(r.body).not.toContain('<script>');
  });
});
