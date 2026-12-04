import { readFileSync } from 'node:fs';
import { selectWorkerHarness, type WorkerHarnessKind } from '@jinxed/harness-adapters';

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
  /** Size limit of each per-attempt workspace (tmpfs `size=`), bytes. */
  workspaceQuotaBytes: number;
  leaseTtlSeconds: number;
  maxRunMs: number;
  pollMs: number;
  /**
   * WP-06: harness the worker runs and declares at enrollment. `fake` (default) is the only one that can start
   * today: a real adapter additionally needs a Secret Broker channel in the worker, which does not exist yet
   * (ADR-0022), so selecting one makes startup fail closed with every missing precondition listed.
   */
  harness: WorkerHarnessKind;
}

export const FORBIDDEN_WORKER_ENV = [
  /^JINXED_DB_/,
  /^DATABASE_URL$/,
  /^PG(HOST|HOSTADDR|PORT|USER|PASSWORD|DATABASE|PASSFILE|SERVICE|SERVICEFILE)$/,
  // Review round 1 (MINOR 5): every broker / storage setting, not a fixed list of names.
  /^JINXED_NATS_/,
  /^NATS_/,
  /^JINXED_S3_/,
  /^AWS_/,
  // Any credential-shaped name (…PASSWORD, …SECRET, …TOKEN, …API_KEY, …PRIVATE_KEY, …CREDENTIALS) unless allowlisted.
  /(PASSWORD|PASSWD|SECRET|TOKEN|API_?KEY|PRIVATE_?KEY|CREDENTIALS?)(_FILE)?$/,
];
/** Credential-shaped variables the worker legitimately reads (its own one-time enrollment token). */
export const ALLOWED_WORKER_SECRET_ENV = new Set([
  'JINXED_WORKER_ENROLLMENT_TOKEN',
  'JINXED_WORKER_ENROLLMENT_TOKEN_FILE',
]);

/** True if any env value is a URL carrying embedded userinfo credentials (scheme://user:pass@). */
function hasUrlCredentials(value: string): boolean {
  return /[a-z][a-z0-9+.-]*:\/\/[^\s/@:]+:[^\s/@]+@/i.test(value);
}

export function forbiddenWorkerEnvKeys(env: Record<string, string | undefined>): string[] {
  return Object.entries(env)
    .filter(
      ([k, v]) =>
        (!ALLOWED_WORKER_SECRET_ENV.has(k) && FORBIDDEN_WORKER_ENV.some((re) => re.test(k))) ||
        (v !== undefined && hasUrlCredentials(v)),
    )
    .map(([k]) => k);
}

const LOOPBACK = new Set(['127.0.0.1', '::1', '[::1]', 'localhost']);
/**
 * The gateway carries the session secret: https only, except plain http to a LOOPBACK address in the development or
 * test profile (review round 1, MINOR 11). A missing profile counts as production (fail closed).
 */
export function checkGatewayUrl(raw: string, profile: string | undefined): string {
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    throw new Error('invalid JINXED_WORKER_GATEWAY_URL');
  }
  if (u.username || u.password)
    throw new Error('JINXED_WORKER_GATEWAY_URL must not carry credentials');
  if (u.protocol === 'https:') return raw;
  if (
    u.protocol === 'http:' &&
    LOOPBACK.has(u.hostname) &&
    (profile === 'development' || profile === 'test')
  ) {
    return raw;
  }
  throw new Error(
    'JINXED_WORKER_GATEWAY_URL must be https (plain http only to loopback in the development/test profile)',
  );
}

const SHARED_TMP = /^\/(tmp|var\/tmp|dev\/shm)(\/|$)/;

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
  const profile = env.JINXED_PROFILE;
  // Review round 1 (MINOR 8): a dedicated workspace base directory, never the shared host temp dirs (except tests).
  const workspaceRoot = env.JINXED_WORKER_WORKSPACE_ROOT ?? '/var/lib/jinxed-worker/workspaces';
  if (!workspaceRoot.startsWith('/') || workspaceRoot.split('/').includes('..'))
    throw new Error('JINXED_WORKER_WORKSPACE_ROOT must be absolute');
  if (SHARED_TMP.test(workspaceRoot) && profile !== 'test')
    throw new Error('JINXED_WORKER_WORKSPACE_ROOT must not be a shared temp directory');
  // WP-06: fail closed — a real harness is refused unless every precondition holds (the worker has no secret broker).
  const harness = selectWorkerHarness({
    kind: env.JINXED_WORKER_HARNESS ?? 'fake',
    profile,
    nativeModeAck: env.JINXED_WORKER_NATIVE_MODE,
    executable: env.JINXED_WORKER_HARNESS_BIN,
    credentialRef: env.JINXED_WORKER_HARNESS_CREDENTIAL_REF,
    secrets: undefined,
  }).kind;
  const name = env.JINXED_WORKER_NAME ?? 'local-dev-worker';
  if (!/^[a-z0-9][a-z0-9._-]{0,62}$/.test(name)) throw new Error('invalid JINXED_WORKER_NAME');
  return {
    gatewayUrl: checkGatewayUrl(env.JINXED_WORKER_GATEWAY_URL ?? 'http://127.0.0.1:4000', profile),
    workerName: name,
    heartbeatMs,
    logLevel: env.JINXED_LOG_LEVEL ?? 'info',
    enrollmentToken: token,
    sandbox,
    workspaceRoot,
    workspaceQuotaBytes: int('JINXED_WORKER_WORKSPACE_QUOTA_MB', '256', 1, 65_536) * 1024 * 1024,
    leaseTtlSeconds: int('JINXED_WORKER_LEASE_TTL_S', '30', 5, 3600),
    maxRunMs: int('JINXED_WORKER_MAX_RUN_MS', '600000', 1000, 3_600_000),
    pollMs: int('JINXED_WORKER_POLL_MS', '1000', 50, 60_000),
    harness,
  };
}
