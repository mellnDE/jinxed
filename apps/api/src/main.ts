import { loadConfig, loadEnv } from '@jinxed/config';
import { createAuthenticator } from '@jinxed/identity';
import { createLogger } from '@jinxed/observability';
import { createPool, createPrincipalDirectory } from '@jinxed/persistence';
import { buildApp } from './app';
import { createS3Client, dependencyChecks } from './dependencies';

const cfg = loadConfig(await loadEnv());
const logger = createLogger({
  level: cfg.logLevel,
  base: { service: 'api', profile: cfg.profile },
});
// Fail closed at startup if no acceptable authenticator exists for this profile.
const auth = createAuthenticator({ profile: cfg.profile, devAuth: cfg.devAuth });
const pool = createPool(cfg.db.appUrl);
const s3 = createS3Client(cfg);
const app = buildApp({
  logger,
  checks: dependencyChecks(cfg, pool, s3),
  api: { pool, authenticator: auth, directory: createPrincipalDirectory(pool) },
});

await app.listen({ host: cfg.api.host, port: cfg.api.port });
logger.info('api listening', { host: cfg.api.host, port: cfg.api.port, authMode: auth.mode });

const shutdown = async () => {
  await app.close();
  await pool.end();
  process.exit(0);
};
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
