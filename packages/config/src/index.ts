/**
 * Central, validated runtime configuration. Fails closed: missing or unsafe values throw.
 * Spec refs: §3 (dev auth forbidden in production), §8.1 (fail closed), §21 (operator decisions).
 */
export type Profile = 'development' | 'test' | 'production';

export class ConfigError extends Error {
  override name = 'ConfigError';
}

export interface JinxedConfig {
  profile: Profile;
  devAuth: boolean;
  db: { appUrl: string; adminUrl: string | undefined };
  nats: { url: string; user: string | undefined; password: string | undefined };
  s3: {
    endpoint: string;
    region: string;
    accessKeyId: string;
    secretAccessKey: string;
    artifactBucket: string;
    auditBucket: string;
  };
  api: { host: string; port: number };
  logLevel: string;
}

type Env = Record<string, string | undefined>;

function req(env: Env, key: string): string {
  const v = env[key];
  if (v === undefined || v.trim() === '') throw new ConfigError(`missing required config ${key}`);
  return v.trim();
}

function opt(env: Env, key: string, def: string): string {
  const v = env[key];
  return v === undefined || v.trim() === '' ? def : v.trim();
}

export function parseProfile(raw: string | undefined): Profile {
  const v = (raw ?? 'development').trim();
  if (v === 'development' || v === 'test' || v === 'production') return v;
  throw new ConfigError(`invalid JINXED_PROFILE "${v}"`);
}

/** Dev-only placeholder marker used in .env.example and compose; refused in production. */
export const DEV_PLACEHOLDER_MARKER = 'dev-only';

export function loadConfig(env: Env = process.env): JinxedConfig {
  const profile = parseProfile(env.JINXED_PROFILE);
  const devAuthRaw = opt(env, 'JINXED_DEV_AUTH', profile === 'production' ? 'disabled' : 'enabled');
  if (devAuthRaw !== 'enabled' && devAuthRaw !== 'disabled') {
    throw new ConfigError(`invalid JINXED_DEV_AUTH "${devAuthRaw}"`);
  }
  const devAuth = devAuthRaw === 'enabled';
  if (profile === 'production' && devAuth) {
    throw new ConfigError('dev auth is forbidden in production profile');
  }
  const cfg: JinxedConfig = {
    profile,
    devAuth,
    db: { appUrl: req(env, 'JINXED_DB_APP_URL'), adminUrl: env.JINXED_DB_ADMIN_URL },
    nats: {
      url: req(env, 'JINXED_NATS_URL'),
      user: env.JINXED_NATS_USER,
      password: env.JINXED_NATS_PASSWORD,
    },
    s3: {
      endpoint: req(env, 'JINXED_S3_ENDPOINT'),
      region: opt(env, 'JINXED_S3_REGION', 'us-east-1'),
      accessKeyId: req(env, 'JINXED_S3_ACCESS_KEY'),
      secretAccessKey: req(env, 'JINXED_S3_SECRET_KEY'),
      artifactBucket: opt(env, 'JINXED_S3_ARTIFACT_BUCKET', 'jinxed-artifacts'),
      auditBucket: opt(env, 'JINXED_S3_AUDIT_BUCKET', 'jinxed-audit-worm'),
    },
    api: {
      host: opt(env, 'JINXED_API_HOST', '127.0.0.1'),
      port: Number.parseInt(opt(env, 'JINXED_API_PORT', '4000'), 10),
    },
    logLevel: opt(env, 'JINXED_LOG_LEVEL', 'info'),
  };
  if (!Number.isInteger(cfg.api.port) || cfg.api.port <= 0 || cfg.api.port > 65535) {
    throw new ConfigError('invalid JINXED_API_PORT');
  }
  if (profile === 'production') {
    const secrets = [cfg.db.appUrl, cfg.nats.password ?? '', cfg.s3.secretAccessKey];
    if (secrets.some((s) => s.includes(DEV_PLACEHOLDER_MARKER))) {
      throw new ConfigError('dev placeholder credentials are forbidden in production profile');
    }
  }
  return cfg;
}

/** Loads a .env file (KEY=VALUE lines) into a plain object without mutating process.env. */
export async function readDotEnv(path: string): Promise<Env> {
  const { readFile } = await import('node:fs/promises');
  let text: string;
  try {
    text = await readFile(path, 'utf8');
  } catch {
    return {};
  }
  const out: Env = {};
  for (const line of text.split('\n')) {
    const t = line.trim();
    if (!t || t.startsWith('#')) continue;
    const i = t.indexOf('=');
    if (i <= 0) continue;
    const key = t.slice(0, i).trim();
    let val = t.slice(i + 1).trim();
    const hash = val.indexOf(' #');
    if (hash >= 0) val = val.slice(0, hash).trim();
    out[key] = val;
  }
  return out;
}

/** process.env wins over .env / .env.example (example only outside production). */
export async function loadEnv(cwd = process.cwd()): Promise<Env> {
  const { join } = await import('node:path');
  const profile = parseProfile(process.env.JINXED_PROFILE);
  const example = profile === 'production' ? {} : await readDotEnv(join(cwd, '.env.example'));
  const local = await readDotEnv(join(cwd, '.env'));
  return { ...example, ...local, ...process.env };
}
