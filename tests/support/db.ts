import { randomBytes } from 'node:crypto';
import pg from 'pg';
import { migrate, seedTestData, createPool } from '@jinxed/persistence';
import { testConfig } from './env';

export interface TestDatabase {
  name: string;
  adminUrl: string;
  appUrl: string;
  appPool: pg.Pool;
  drop(): Promise<void>;
}

function withDb(url: string, db: string): string {
  const u = new URL(url);
  u.pathname = `/${db}`;
  return u.toString();
}

/** Creates an isolated, freshly migrated (and optionally seeded) database on the real Postgres. */
export async function createTestDatabase(opts: { seed?: boolean } = {}): Promise<TestDatabase> {
  const { cfg, env } = await testConfig();
  if (!cfg.db.adminUrl) throw new Error('JINXED_DB_ADMIN_URL required for integration tests');
  const name = `jinxed_test_${randomBytes(6).toString('hex')}`;
  const admin = new pg.Client({ connectionString: cfg.db.adminUrl });
  await admin.connect();
  await admin.query(`CREATE DATABASE ${name}`);
  await admin.end();
  const adminUrl = withDb(cfg.db.adminUrl, name);
  const appUrl = withDb(cfg.db.appUrl, name);
  await migrate(adminUrl, { appPassword: env.JINXED_DB_APP_PASSWORD });
  if (opts.seed) await seedTestData(adminUrl, 'test');
  // Runtime role needs CONNECT on the per-test database.
  const c = new pg.Client({ connectionString: adminUrl });
  await c.connect();
  await c.query(`GRANT CONNECT ON DATABASE ${name} TO jinxed_app`);
  await c.end();
  const appPool = createPool(appUrl, 5);
  return {
    name,
    adminUrl,
    appUrl,
    appPool,
    async drop() {
      // Teardown only: a pooled connection that is still closing when DROP … WITH (FORCE) terminates it emits
      // 57P01 on the pool; without a listener that surfaces as an uncaught error of whichever test file is running.
      appPool.on('error', () => undefined);
      await appPool.end();
      const a = new pg.Client({ connectionString: cfg.db.adminUrl });
      await a.connect();
      await a.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
      await a.end();
    },
  };
}
