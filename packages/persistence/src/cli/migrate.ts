import { loadConfig, loadEnv, ConfigError } from '@jinxed/config';
import { migrate } from '../migrator';

const env = await loadEnv();
const cfg = loadConfig(env);
if (!cfg.db.adminUrl) throw new ConfigError('JINXED_DB_ADMIN_URL is required for migrations');
const appPassword = env.JINXED_DB_APP_PASSWORD;
const res = await migrate(cfg.db.adminUrl, { appPassword, log: (m) => console.log(m) });
console.log(JSON.stringify({ applied: res.applied, alreadyApplied: res.skipped.length }));
