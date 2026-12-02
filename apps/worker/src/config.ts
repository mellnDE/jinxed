/**
 * Worker configuration. The execution plane MUST NOT hold database or broker admin credentials
 * (spec §3, §8.1, §13). Startup fails closed if any such variable is present.
 */
export interface WorkerConfig {
  gatewayUrl: string;
  workerName: string;
  heartbeatMs: number;
  logLevel: string;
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
  const heartbeatMs = Number.parseInt(env.JINXED_WORKER_HEARTBEAT_MS ?? '10000', 10);
  if (!Number.isInteger(heartbeatMs) || heartbeatMs < 1000)
    throw new Error('invalid JINXED_WORKER_HEARTBEAT_MS');
  return {
    gatewayUrl: env.JINXED_WORKER_GATEWAY_URL ?? 'http://127.0.0.1:4000',
    workerName: env.JINXED_WORKER_NAME ?? 'local-dev-worker',
    heartbeatMs,
    logLevel: env.JINXED_LOG_LEVEL ?? 'info',
  };
}
