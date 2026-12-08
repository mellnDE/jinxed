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
  nats: {
    url: string;
    user: string | undefined;
    password: string | undefined;
    /** WP-05: restricted identity of the runtime inbox consumers (pull + ack on their own durables only). */
    consumer: { user: string; password: string | undefined };
  };
  s3: {
    endpoint: string;
    region: string;
    accessKeyId: string;
    secretAccessKey: string;
    artifactBucket: string;
    auditBucket: string;
  };
  /**
   * `trustProxy`: Fastify trust-proxy setting for the client IP (`req.ip`) used by per-IP rate limits and the worker
   * gateway's unauthenticated-failure guard. `false` (default) = direct connections; a hop count or a list of proxy
   * addresses/CIDRs when the API runs behind reverse proxies (JINXED_API_TRUST_PROXY).
   */
  api: { host: string; port: number; trustProxy: false | number | string[] };
  secretBroker: {
    backend: 'fake' | 'local-encrypted';
    storeDir: string;
    localKey: string | null;
  };
  llmProxy: {
    allowLocalProviders: boolean;
    localProviderAllowlist: string[];
    signingSecret: string;
  };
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
  if (raw === undefined || raw.trim() === '') {
    // Fail closed (review finding WP-00 #3): a forgotten variable must never yield dev mode.
    throw new ConfigError(
      'JINXED_PROFILE must be set explicitly (development | test | production)',
    );
  }
  const v = raw.trim();
  if (v === 'development' || v === 'test' || v === 'production') return v;
  throw new ConfigError(`invalid JINXED_PROFILE "${v}"`);
}

/** Dev-only placeholder marker used in .env.example and compose; refused in production. */
export const DEV_PLACEHOLDER_MARKER = 'dev-only';

/** '' | 'false' → false; '1'..'10' → hop count; else comma-separated IPv4/IPv6 addresses or CIDRs. */
export function parseTrustProxy(raw: string): false | number | string[] {
  if (raw === '' || raw === 'false') return false;
  if (/^\d+$/.test(raw)) {
    const n = Number(raw);
    if (n < 1 || n > 10) throw new ConfigError('invalid JINXED_API_TRUST_PROXY hop count (1..10)');
    return n;
  }
  const list = raw.split(',').map((x) => x.trim());
  for (const x of list) {
    if (!/^[0-9a-fA-F:.]+(\/\d{1,3})?$/.test(x) || !/[.:]/.test(x)) {
      throw new ConfigError(
        'invalid JINXED_API_TRUST_PROXY (hop count or comma-separated proxy IPs/CIDRs)',
      );
    }
  }
  return list;
}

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
  if (devAuth && env.NODE_ENV === 'production') {
    throw new ConfigError('dev auth is forbidden when NODE_ENV=production');
  }
  const cfg: JinxedConfig = {
    profile,
    devAuth,
    db: { appUrl: req(env, 'JINXED_DB_APP_URL'), adminUrl: env.JINXED_DB_ADMIN_URL },
    nats: {
      url: req(env, 'JINXED_NATS_URL'),
      user: env.JINXED_NATS_USER,
      password: env.JINXED_NATS_PASSWORD,
      consumer: {
        user: opt(env, 'JINXED_NATS_CONSUMER_USER', 'jinxed_consumer'),
        password: env.JINXED_NATS_CONSUMER_PASSWORD,
      },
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
      trustProxy: parseTrustProxy(opt(env, 'JINXED_API_TRUST_PROXY', '')),
    },
    secretBroker: (() => {
      const backendRaw = opt(
        env,
        'JINXED_SECRET_BROKER',
        profile === 'production' ? 'local-encrypted' : 'fake',
      );
      if (backendRaw !== 'fake' && backendRaw !== 'local-encrypted') {
        throw new ConfigError(`invalid JINXED_SECRET_BROKER "${backendRaw}"`);
      }
      const storeDir = opt(env, 'JINXED_SECRET_STORE_DIR', '.jinxed-secrets');
      const localKey =
        env.JINXED_LOCAL_SECRET_KEY && env.JINXED_LOCAL_SECRET_KEY.trim() !== ''
          ? env.JINXED_LOCAL_SECRET_KEY.trim()
          : profile === 'production'
            ? null
            : 'jinxed-dev-only-not-a-secret';
      return { backend: backendRaw, storeDir, localKey };
    })(),
    llmProxy: (() => {
      const allowLocalRaw = opt(
        env,
        'JINXED_ALLOW_LOCAL_PROVIDERS',
        profile === 'production' ? 'false' : 'true',
      );
      if (allowLocalRaw !== 'true' && allowLocalRaw !== 'false') {
        throw new ConfigError(`invalid JINXED_ALLOW_LOCAL_PROVIDERS "${allowLocalRaw}"`);
      }
      const allowlistRaw = opt(
        env,
        'JINXED_LOCAL_PROVIDER_ALLOWLIST',
        '127.0.0.1:11434,localhost:11434,127.0.0.1:8000,localhost:8000',
      );
      const localProviderAllowlist = allowlistRaw
        .split(',')
        .map((x) => x.trim().toLowerCase())
        .filter(Boolean);
      const signingSecret = opt(
        env,
        'JINXED_LLM_PROXY_SIGNING_KEY',
        profile === 'production' ? '' : 'jinxed-dev-only-not-a-secret',
      );
      return {
        allowLocalProviders: allowLocalRaw === 'true',
        localProviderAllowlist,
        signingSecret,
      };
    })(),
    logLevel: opt(env, 'JINXED_LOG_LEVEL', 'info'),
  };
  if (cfg.nats.user !== undefined && cfg.nats.user === cfg.nats.consumer.user) {
    // The runtime consumers must never share the control identity (G05 obligation 2).
    throw new ConfigError('JINXED_NATS_CONSUMER_USER must differ from JINXED_NATS_USER');
  }
  if (!Number.isInteger(cfg.api.port) || cfg.api.port <= 0 || cfg.api.port > 65535) {
    throw new ConfigError('invalid JINXED_API_PORT');
  }
  if (profile === 'production') {
    const secrets = [
      cfg.db.appUrl,
      cfg.nats.password ?? '',
      cfg.nats.consumer.password ?? '',
      cfg.s3.secretAccessKey,
      cfg.secretBroker.localKey ?? '',
      cfg.llmProxy.signingSecret,
    ];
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

/**
 * Credentials only the provisioning tooling (`pnpm bus:provision`, test harness) may hold (WP-05 review round 2,
 * MINOR 5): the unrestricted NATS provisioning identity. Runtime services (api, scheduler) never load them from `.env`
 * and refuse to start when they are present in their environment (`assertRuntimeEnv`).
 */
export const PROVISIONING_ONLY_ENV: readonly string[] = ['JINXED_NATS_ADMIN_PASSWORD'];

/** Throws when a runtime service (api, scheduler) sees provisioning-only credentials in its environment. */
export function assertRuntimeEnv(env: Env): void {
  const leaked = PROVISIONING_ONLY_ENV.filter((k) => env[k] !== undefined && env[k] !== '');
  if (leaked.length > 0) {
    throw new ConfigError(
      `runtime service refuses to start: provisioning-only credentials in env (${leaked.join(', ')})`,
    );
  }
}

/**
 * process.env wins over .env, which wins over .env.example. The profile itself is NEVER taken from
 * .env.example, and example values are only used when the explicit profile is development or test.
 * Provisioning-only credentials are taken from `.env` only with `{ provisioning: true }`.
 */
export async function loadEnv(
  cwd = process.cwd(),
  opts: { provisioning?: boolean } = {},
): Promise<Env> {
  const { join } = await import('node:path');
  const local = await readDotEnv(join(cwd, '.env'));
  if (!opts.provisioning) for (const k of PROVISIONING_ONLY_ENV) delete local[k];
  const explicit = { ...local, ...process.env };
  const profile = parseProfile(explicit.JINXED_PROFILE);
  const example = profile === 'production' ? {} : await readDotEnv(join(cwd, '.env.example'));
  delete example.JINXED_PROFILE;
  if (!opts.provisioning) for (const k of PROVISIONING_ONLY_ENV) delete example[k];
  return { ...example, ...explicit };
}
