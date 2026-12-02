import { loadConfig, loadEnv } from '@jinxed/config';
import { createLogger } from '@jinxed/observability';
import { createPool, pingDb } from '@jinxed/persistence';

// WP-00 shell: durable job host. Real jobs (outbox relay, lease reaper, maintenance) arrive in WP-04+.
const cfg = loadConfig(await loadEnv());
const logger = createLogger({
  level: cfg.logLevel,
  base: { service: 'scheduler', profile: cfg.profile },
});
const pool = createPool(cfg.db.appUrl, 2);

async function tick(): Promise<void> {
  const dbUp = await pingDb(pool);
  logger.info('scheduler tick', { dbUp, jobsRegistered: 0 });
}

await tick();
const timer = setInterval(tick, 15_000);
const stop = async () => {
  clearInterval(timer);
  await pool.end();
  process.exit(0);
};
process.on('SIGTERM', stop);
process.on('SIGINT', stop);
