import { createLogger } from '@jinxed/observability';
import { loadWorkerConfig } from './config';

// WP-00 shell: validates its isolation-relevant configuration and probes the control plane.
// Enrollment, leases and execution are implemented in WP-05 (see docs/implementation-status.md).
const cfg = loadWorkerConfig(process.env);
const logger = createLogger({
  level: cfg.logLevel,
  base: { service: 'worker', worker: cfg.workerName },
});

async function probe(): Promise<void> {
  try {
    const res = await fetch(new URL('/health/live', cfg.gatewayUrl), {
      signal: AbortSignal.timeout(2000),
    });
    logger.info('control plane probe', { status: res.status, enrolled: false });
  } catch (err) {
    logger.warn('control plane unreachable', { err });
  }
}

await probe();
const timer = setInterval(probe, cfg.heartbeatMs);
const stop = () => {
  clearInterval(timer);
  logger.info('worker stopped');
  process.exit(0);
};
process.on('SIGTERM', stop);
process.on('SIGINT', stop);
