import { assertRuntimeEnv, loadConfig, loadEnv } from '@jinxed/config';
import { createAuthenticator } from '@jinxed/identity';
import { createLogger } from '@jinxed/observability';
import { createPool, createPrincipalDirectory } from '@jinxed/persistence';
import { createSecretBroker } from '@jinxed/secret-broker';
import { createS3ObjectStore, createScanner } from '@jinxed/artifact-gateway';
import { buildApp } from './app';
import { createS3Client, dependencyChecks } from './dependencies';

const runtimeEnv = await loadEnv();
assertRuntimeEnv(runtimeEnv); // never the provisioning identity (review round 2, MINOR 5)
const cfg = loadConfig(runtimeEnv);
const logger = createLogger({
  level: cfg.logLevel,
  base: { service: 'api', profile: cfg.profile },
});
// Fail closed at startup if no acceptable authenticator exists for this profile.
const auth = createAuthenticator({ profile: cfg.profile, devAuth: cfg.devAuth });
const secrets = createSecretBroker({
  profile: cfg.profile,
  backend: cfg.secretBroker.backend,
  storeDir: cfg.secretBroker.storeDir,
  localKey: cfg.secretBroker.localKey,
});
const pool = createPool(cfg.db.appUrl);
const s3 = createS3Client(cfg);
// Fails closed in production: no malware scanner is configured yet (operator decision, ADR-0018).
const artifacts = {
  store: createS3ObjectStore(s3, cfg.s3.artifactBucket),
  scanner: createScanner(cfg.profile),
};
const app = buildApp({
  logger,
  checks: dependencyChecks(cfg, pool, s3),
  api: {
    pool,
    authenticator: auth,
    directory: createPrincipalDirectory(pool),
    profile: cfg.profile,
    secrets,
    artifacts,
    llmProxy: cfg.llmProxy,
  },
  trustProxy: cfg.api.trustProxy,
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
