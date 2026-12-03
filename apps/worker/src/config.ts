import { readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

/**
 * Worker configuration. The execution plane MUST NOT hold database or broker admin credentials
 * (spec §3, §8.1, §13). Startup fails closed if any such variable is present.
 */
export interface WorkerConfig {
  gatewayUrl: string;
  workerName: string;
  heartbeatMs: number;
  logLevel: string;
  /** WP-05: one-time enrollment token (env or file). Absent → the worker idles (probe only) and leases nothing. */
  enrollmentToken: string | null;
  /** Sandbox backend; `auto` = container when Docker + the pinned image are available, else refuse (fail closed). */
  sandbox: 'auto' | 'container' | 'process';
  workspaceRoot: string;
  leaseTtlSeconds: number;
  maxRunMs: number;
  pollMs: number;
}

export const FORBIDDEN_WORKER_ENV = [
  /^JINXED_DB_/,
  /^DATABASE_URL$/,
  /^PG(HOST|HOSTADDR|PORT|USER|PASSWORD|DATABASE|PASSFILE|SERVICE|SERVICEFILE)$/,
  /^JINXED_NATS_(USER|PASSWORD|CREDS|TOKEN|NKEY)/,
  /^NATS_(USER|PASSWORD|CREDS|TOKEN|NKEY)/,
  /^JINXED_S3_(ACCESS|SECRET)_KEY$/,
  /^AWS_(ACCESS_KEY_ID|SECRET_ACCESS_KEY|SESSION_TOKEN|PROFILE|SHARED_CREDENTIALS_FILE|WEB_IDENTITY_TOKEN_FILE)$/,
];

/** True if any env value is a URL carrying embedded userinfo credentials (scheme://user:pass@). */
function hasUrlCredentials(value: string): boolean {
  return /[a-z][a-z0-9+.-]*:\/\/[^\s/@:]+:[^\s/@]+@/i.test(value);
}

export function forbiddenWorkerEnvKeys(env: Record<string, string | undefined>): string[] {
  return Object.entries(env)
    .filter(
      ([k, v]) =>
        FORBIDDEN_WORKER_ENV.some((re) => re.test(k)) || (v !== undefined && hasUrlCredentials(v)),
    )
    .map(([k]) => k);
}

export function loadWorkerConfig(env: Record<string, string | undefined>): WorkerConfig {
  const leaked = forbiddenWorkerEnvKeys(env);
  if (leaked.length > 0) {
    throw new Error(
      `worker refuses to start: control-plane credentials present in env (${leaked.join(', ')})`,
    );
  }
  const int = (name: string, def: string, min: number, max: number) => {
    const v = Number.parseInt(env[name] ?? def, 10);
    if (!Number.isInteger(v) || v < min || v > max) throw new Error(`invalid ${name}`);
    return v;
  };
  const heartbeatMs = int('JINXED_WORKER_HEARTBEAT_MS', '10000', 1000, 600_000);
  let token = env.JINXED_WORKER_ENROLLMENT_TOKEN ?? null;
  if (!token && env.JINXED_WORKER_ENROLLMENT_TOKEN_FILE) {
    token = readFileSync(env.JINXED_WORKER_ENROLLMENT_TOKEN_FILE, 'utf8').trim();
  }
  if (token !== null && !/^jxe_[A-Za-z0-9_-]{43}$/.test(token)) {
    throw new Error('invalid worker enrollment token format');
  }
  const sandbox = env.JINXED_WORKER_SANDBOX ?? 'auto';
  if (sandbox !== 'auto' && sandbox !== 'container' && sandbox !== 'process') {
    throw new Error('invalid JINXED_WORKER_SANDBOX');
  }
  const workspaceRoot =
    env.JINXED_WORKER_WORKSPACE_ROOT ?? join(tmpdir(), 'jinxed-worker-workspaces');
  if (!workspaceRoot.startsWith('/'))
    throw new Error('JINXED_WORKER_WORKSPACE_ROOT must be absolute');
  const name = env.JINXED_WORKER_NAME ?? 'local-dev-worker';
  if (!/^[a-z0-9][a-z0-9._-]{0,62}$/.test(name)) throw new Error('invalid JINXED_WORKER_NAME');
  return {
    gatewayUrl: env.JINXED_WORKER_GATEWAY_URL ?? 'http://127.0.0.1:4000',
    workerName: name,
    heartbeatMs,
    logLevel: env.JINXED_LOG_LEVEL ?? 'info',
    enrollmentToken: token,
    sandbox,
    workspaceRoot,
    leaseTtlSeconds: int('JINXED_WORKER_LEASE_TTL_S', '30', 5, 3600),
    maxRunMs: int('JINXED_WORKER_MAX_RUN_MS', '600000', 1000, 3_600_000),
    pollMs: int('JINXED_WORKER_POLL_MS', '1000', 50, 60_000),
  };
}
