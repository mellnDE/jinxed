import type pg from 'pg';
import type { Logger } from '@jinxed/observability';
import { filterSubject, type Bus } from './bus';
import { InboxConsumer } from './consumer';
import { RUNTIME_CONSUMERS } from './handlers';

/**
 * Creates the scheduler's runtime consumers (WP-05, G05 obligation 2; review round 1 BLOCKER 1). The durables are
 * PROVISIONED out of band (`pnpm bus:provision`, admin identity); at runtime they are only looked up (INFO) on the
 * restricted CONSUMER connection, which pulls and acks. The control connection (`control`) only publishes — it has
 * no create rights. Missing durables fail fast (never created implicitly with broader rights).
 */
export async function createRuntimeConsumers(
  pool: pg.Pool,
  control: Bus,
  pull: Bus,
  opts: { logger?: Logger; ackWaitMs?: number } = {},
): Promise<InboxConsumer[]> {
  if (control.cfg.prefix !== pull.cfg.prefix || control.cfg.streamName !== pull.cfg.streamName) {
    throw new Error('control and pull connections must share the bus topology');
  }
  const out: InboxConsumer[] = [];
  for (const c of RUNTIME_CONSUMERS) {
    try {
      await pull.jsm.consumers.info(pull.cfg.streamName, c.name);
    } catch (err) {
      throw new Error(
        `bus consumer ${c.name} is not provisioned (run pnpm bus:provision): ${(err as Error).message}`,
      );
    }
    out.push(
      new InboxConsumer(pool, control, {
        name: c.name,
        filter: filterSubject(control.cfg, c.stream),
        handler: c.handler,
        pullBus: pull,
        ...(opts.ackWaitMs !== undefined ? { ackWaitMs: opts.ackWaitMs } : {}),
        ...(opts.logger ? { logger: opts.logger } : {}),
      }),
    );
  }
  return out;
}
