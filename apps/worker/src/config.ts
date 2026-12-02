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
  /^PG(HOST|USER|PASSWORD|DATABASE)$/,
  /^JINXED_NATS_(USER|PASSWORD)$/,
  /^JINXED_S3_(ACCESS|SECRET)_KEY$/,
];

export function loadWorkerConfig(env: Record<string, string | undefined>): WorkerConfig {
  const leaked = Object.keys(env).filter((k) => FORBIDDEN_WORKER_ENV.some((re) => re.test(k)));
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
