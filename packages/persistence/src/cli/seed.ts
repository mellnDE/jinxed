import { loadConfig, loadEnv, ConfigError } from '@jinxed/config';
import { seedTestData } from '../seed';

const cfg = loadConfig(await loadEnv());
if (!cfg.db.adminUrl) throw new ConfigError('JINXED_DB_ADMIN_URL is required for seeding');
await seedTestData(cfg.db.adminUrl, cfg.profile);
console.log('seeded deterministic synthetic fixtures (2 orgs x 2 projects)');
