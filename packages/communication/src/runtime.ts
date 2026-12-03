import type pg from 'pg';
import type { Logger } from '@jinxed/observability';
import { filterSubject, type Bus } from './bus';
import { InboxConsumer } from './consumer';
import { RUNTIME_CONSUMERS } from './handlers';

/**
 * Creates (and ensures) the scheduler's runtime consumers (WP-05, G05 obligation 2): the durable consumers are created
 * with the CONTROL connection (`admin`), every pull/ack runs on the restricted CONSUMER connection (`pull`), whose NATS
 * identity may pull only these durables. Both connections must use the same bus topology (prefix + stream).
 */
export async function createRuntimeConsumers(
  pool: pg.Pool,
  admin: Bus,
  pull: Bus,
  opts: { logger?: Logger; ackWaitMs?: number } = {},
): Promise<InboxConsumer[]> {
  if (admin.cfg.prefix !== pull.cfg.prefix || admin.cfg.streamName !== pull.cfg.streamName) {
    throw new Error('admin and pull connections must share the bus topology');
  }
  const out: InboxConsumer[] = [];
  for (const c of RUNTIME_CONSUMERS) {
    const consumer = new InboxConsumer(pool, admin, {
      name: c.name,
      filter: filterSubject(admin.cfg, c.stream),
      handler: c.handler,
      pullBus: pull,
      ...(opts.ackWaitMs !== undefined ? { ackWaitMs: opts.ackWaitMs } : {}),
      ...(opts.logger ? { logger: opts.logger } : {}),
    });
    await consumer.ensure();
    out.push(consumer);
  }
  return out;
}
