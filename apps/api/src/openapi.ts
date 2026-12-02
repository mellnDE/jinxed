import { createDevAuthenticator } from '@jinxed/identity';
import { createLogger } from '@jinxed/observability';
import { createPool } from '@jinxed/persistence';
import { FakeSecretBroker } from '@jinxed/secret-broker';
import { FakeScanner, createMemoryObjectStore } from '@jinxed/artifact-gateway';
import { buildApp } from './app';

/** Generates the OpenAPI document from the route schemas without touching any database. */
export async function generateOpenApi(): Promise<unknown> {
  const pool = createPool('postgres://openapi-generator@127.0.0.1:1/unused', 1);
  const down = async () => false;
  const app = buildApp({
    logger: createLogger({ sink: () => {} }),
    checks: { postgres: down, nats: down, objectStorage: down },
    api: {
      pool,
      authenticator: createDevAuthenticator('test', true),
      directory: { findByIssuerSubject: async () => null },
      secrets: new FakeSecretBroker(),
      artifacts: { store: createMemoryObjectStore(), scanner: new FakeScanner() },
    },
  });
  try {
    await app.ready();
    return app.swagger();
  } finally {
    await app.close();
    await pool.end();
  }
}

export function serializeOpenApi(doc: unknown): string {
  return JSON.stringify(doc, null, 2) + '\n';
}
