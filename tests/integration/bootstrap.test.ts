import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import pg from 'pg';
import { createLogger } from '@jinxed/observability';
import { SEED, migrate, withScope, listMigrations } from '@jinxed/persistence';
import { buildApp } from '../../apps/api/src/app';
import { createS3Client, dependencyChecks } from '../../apps/api/src/dependencies';
import { createTestDatabase, type TestDatabase } from '../support/db';
import { testConfig } from '../support/env';

let db: TestDatabase;
beforeAll(async () => {
  db = await createTestDatabase({ seed: true });
});
afterAll(async () => {
  await db?.drop();
});

describe('G00 bootstrap (real Postgres/NATS/S3)', () => {
  it('migrations apply on an empty database and are idempotent', async () => {
    const again = await migrate(db.adminUrl);
    expect(again.applied).toEqual([]);
    expect(again.skipped.length).toBe((await listMigrations()).length);
  });

  it('runtime role is neither superuser, owner nor BYPASSRLS', async () => {
    const r = await db.appPool.query(
      `SELECT rolsuper, rolbypassrls FROM pg_roles WHERE rolname = current_user`,
    );
    expect(r.rows[0]).toEqual({ rolsuper: false, rolbypassrls: false });
    const owners = await db.appPool.query(
      `SELECT count(*)::int AS n FROM pg_tables WHERE schemaname = 'jinxed' AND tableowner = current_user`,
    );
    expect(owners.rows[0].n).toBe(0);
    const forced = await db.appPool.query(
      `SELECT relname FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
       WHERE n.nspname = 'jinxed' AND c.relkind = 'r' AND NOT (c.relrowsecurity AND c.relforcerowsecurity)`,
    );
    expect(forced.rows).toEqual([]);
  });

  it('without scope the runtime role sees no project rows (fail closed)', async () => {
    const r = await db.appPool.query('SELECT count(*)::int AS n FROM jinxed.projects');
    expect(r.rows[0].n).toBe(0);
  });

  it('transaction scope exposes only in-scope projects and does not leak across pooled connections', async () => {
    const acme = await withScope(
      db.appPool,
      {
        principalId: SEED.users.alice.id,
        organizationId: SEED.orgs.acme.id,
        projectIds: [SEED.projects.acmeApp.id],
      },
      async (q) => (await q.query('SELECT id FROM jinxed.projects')).rows.map((r) => r.id),
    );
    expect(acme).toEqual([SEED.projects.acmeApp.id]);
    // Cross-org project id injected into scope with the wrong org id is still invisible.
    const cross = await withScope(
      db.appPool,
      {
        principalId: SEED.users.alice.id,
        organizationId: SEED.orgs.acme.id,
        projectIds: [SEED.projects.globexOps.id],
      },
      async (q) => (await q.query('SELECT id FROM jinxed.projects')).rows,
    );
    expect(cross).toEqual([]);
    const after = await db.appPool.query("SELECT current_setting('jinxed.project_ids', true) AS v");
    expect(after.rows[0].v ?? '').toBe('');
  });

  it('readiness is ready with real dependencies and not_ready when they are absent', async () => {
    const { cfg } = await testConfig();
    const logger = createLogger({ sink: () => {} });
    const real = buildApp({
      logger,
      checks: dependencyChecks({ ...cfg }, db.appPool, createS3Client(cfg)),
    });
    const ok = await real.inject('/health/ready');
    expect(ok.json()).toEqual({
      status: 'ready',
      dependencies: { postgres: 'up', nats: 'up', objectStorage: 'up' },
    });
    expect(ok.statusCode).toBe(200);
    expect(ok.body).not.toMatch(/postgres:\/\/|password|secret/i);

    const deadCfg = {
      ...cfg,
      nats: { ...cfg.nats, url: 'nats://127.0.0.1:1' },
      s3: { ...cfg.s3, endpoint: 'http://127.0.0.1:1' },
    };
    const deadPool = new pg.Pool({
      connectionString: 'postgres://x:y@127.0.0.1:1/none',
      connectionTimeoutMillis: 500,
    });
    const dead = buildApp({
      logger,
      checks: dependencyChecks(deadCfg, deadPool, createS3Client(deadCfg)),
    });
    const nok = await dead.inject('/health/ready');
    expect(nok.statusCode).toBe(503);
    expect(nok.json()).toEqual({
      status: 'not_ready',
      dependencies: { postgres: 'down', nats: 'down', objectStorage: 'down' },
    });
    await deadPool.end();
  }, 20_000);
});
