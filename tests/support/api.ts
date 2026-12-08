import type { FastifyInstance, LightMyRequestResponse } from 'fastify';
import { createDevAuthenticator, DEV_USER_HEADER } from '@jinxed/identity';
import { createLogger } from '@jinxed/observability';
import { createPrincipalDirectory, SEED } from '@jinxed/persistence';
import { FakeSecretBroker } from '@jinxed/secret-broker';
import type { S3Client } from '@aws-sdk/client-s3';
import { FakeScanner, createS3ObjectStore, type ObjectStore } from '@jinxed/artifact-gateway';
import { createAuditS3Client } from '@jinxed/audit';
import { testConfig } from './env';
import { buildApp } from '../../apps/api/src/app';
import type { ApiDeps, SseOptions } from '../../apps/api/src/v1/context';
import { createTestDatabase, type TestDatabase } from './db';

export type SeedUser = keyof typeof SEED.users;
type Headers = Record<string, string>;

export interface Client {
  get(url: string, headers?: Headers): Promise<LightMyRequestResponse>;
  post(url: string, body?: unknown, headers?: Headers): Promise<LightMyRequestResponse>;
  patch(url: string, body: unknown, headers?: Headers): Promise<LightMyRequestResponse>;
  put(url: string, body: unknown, headers?: Headers): Promise<LightMyRequestResponse>;
  delete(url: string, headers?: Headers): Promise<LightMyRequestResponse>;
}

export interface TestApi {
  db: TestDatabase;
  app: FastifyInstance;
  logs: Record<string, unknown>[];
  /** Raw log lines exactly as written to the sink (for leak scans). */
  rawLogs: string[];
  /** The fake Secret Broker wired into this API (register refs; read canaries for leak tests). */
  secrets: FakeSecretBroker;
  /** Real S3 (compose SeaweedFS) behind the artifact gateway; `s3`/`bucket` for direct tamper checks. */
  objects: { store: ObjectStore; s3: S3Client; bucket: string; auditBucket: string };
  /** Client authenticated as a seeded fictional dev user (or any raw subject string). */
  as(user: SeedUser | { subject: string }): Client;
  anonymous: Client;
  close(): Promise<void>;
}

let keyCounter = 0;
/** Unique Idempotency-Key per call unless the test passes one explicitly. */
export const newKey = () => `test-key-${process.pid}-${Date.now()}-${++keyCounter}`;

/** Real API (app.inject) over a fresh, migrated and seeded database on the compose Postgres. */
export async function createTestApi(
  opts: {
    sse?: Partial<SseOptions>;
    rateLimit?: { max: number; timeWindowMs: number };
    profile?: ApiDeps['profile'];
    /** WP-05 worker gateway options. */
    worker?: NonNullable<ApiDeps['worker']>;
    /** M2.5 credential-injecting worker LLM proxy options. */
    llmProxy?: NonNullable<ApiDeps['llmProxy']>;
    /** WP-10 Git providers (FakeGitProvider in tests; never a real provider). */
    git?: NonNullable<ApiDeps['git']>;
  } = {},
): Promise<TestApi> {
  const db = await createTestDatabase({ seed: true });
  const logs: Record<string, unknown>[] = [];
  const rawLogs: string[] = [];
  const secrets = new FakeSecretBroker();
  const { cfg } = await testConfig();
  const s3 = createAuditS3Client(cfg);
  const objects = {
    store: createS3ObjectStore(s3, cfg.s3.artifactBucket),
    s3,
    bucket: cfg.s3.artifactBucket,
    auditBucket: cfg.s3.auditBucket,
  };
  const up = async () => true;
  const app = buildApp({
    logger: createLogger({
      level: 'debug',
      sink: (l) => {
        rawLogs.push(l);
        logs.push(JSON.parse(l));
      },
    }),
    checks: { postgres: up, nats: up, objectStorage: up },
    api: {
      pool: db.appPool,
      authenticator: createDevAuthenticator('test', true),
      directory: createPrincipalDirectory(db.appPool),
      sse: { pollIntervalMs: 100, maxStreamMs: 1500, ...opts.sse },
      rateLimit: opts.rateLimit ?? { max: 100_000, timeWindowMs: 60_000 },
      secrets,
      artifacts: { store: objects.store, scanner: new FakeScanner() },
      ...(opts.profile ? { profile: opts.profile } : {}),
      ...(opts.llmProxy ? { llmProxy: opts.llmProxy } : {}),
      ...(opts.git ? { git: opts.git } : {}),
      // Tests send many unauthenticated requests from one IP: the per-IP unauthenticated-failure guard is relaxed
      // unless a test configures it (tests/security/worker-review-r1.test.ts › MINOR 10 exercises the defaults' logic).
      worker: {
        ...opts.worker,
        unauthenticated: opts.worker?.unauthenticated ?? {
          auditPerWindow: 100_000,
          maxFailuresPerWindow: 100_000,
        },
      },
    },
  });
  await app.ready();
  const client = (subject: string | null): Client => {
    const h = (extra?: Headers): Headers => ({
      ...(subject ? { [DEV_USER_HEADER]: subject } : {}),
      ...extra,
    });
    return {
      get: (url, headers) => app.inject({ method: 'GET', url, headers: h(headers) }),
      post: (url, body, headers) =>
        app.inject({
          method: 'POST',
          url,
          headers: h({ 'idempotency-key': newKey(), ...headers }),
          ...(body === undefined ? {} : { payload: body as object }),
        }),
      patch: (url, body, headers) =>
        app.inject({ method: 'PATCH', url, headers: h(headers), payload: body as object }),
      put: (url, body, headers) =>
        app.inject({ method: 'PUT', url, headers: h(headers), payload: body as object }),
      delete: (url, headers) => app.inject({ method: 'DELETE', url, headers: h(headers) }),
    };
  };
  return {
    db,
    app,
    logs,
    rawLogs,
    secrets,
    objects,
    as: (u) => client(typeof u === 'string' ? SEED.users[u].subject : u.subject),
    anonymous: client(null),
    async close() {
      await app.close();
      await db.drop();
    },
  };
}

export interface SseFrame {
  id?: string;
  event?: string;
  data?: string;
}
export function parseSse(body: string): SseFrame[] {
  return body
    .split('\n\n')
    .map((block) => block.trim())
    .filter((b) => b && !b.startsWith(':') && !b.startsWith('retry:'))
    .map((block) => {
      const f: SseFrame = {};
      for (const line of block.split('\n')) {
        const i = line.indexOf(':');
        const k = line.slice(0, i);
        const v = line.slice(i + 1).trimStart();
        if (k === 'id' || k === 'event' || k === 'data') f[k] = v;
      }
      return f;
    });
}

export { SEED };
