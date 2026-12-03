import { loadConfig, loadEnv } from '@jinxed/config';
import { createLogger } from '@jinxed/observability';
import { createPool, pingDb } from '@jinxed/persistence';
import { TaskEngine } from '@jinxed/task-engine';
import {
  connectBus,
  DEFAULT_BUS,
  ensureStream,
  filterSubject,
  InboxConsumer,
  messageDelivery,
  OutboxRelay,
  SchedulerLoop,
  taskProjection,
  type Bus,
} from '@jinxed/communication';

// WP-04 scheduler: durable control loop (lease expiry, deadlines, promotion, deterministic acceptance, message TTL),
// outbox relay to NATS JetStream and the idempotent consumers. It is the system principal (jinxed.system_principal_id).
const cfg = loadConfig(await loadEnv());
const logger = createLogger({
  level: cfg.logLevel,
  base: { service: 'scheduler', profile: cfg.profile },
});
const pool = createPool(cfg.db.appUrl, 5);
const tickMs = Number.parseInt(process.env.JINXED_SCHEDULER_TICK_MS ?? '1000', 10);
if (!Number.isInteger(tickMs) || tickMs < 100 || tickMs > 60_000) {
  throw new Error('invalid JINXED_SCHEDULER_TICK_MS');
}

// Fail fast (non-zero exit → supervisor restart) when the broker is unreachable at start; afterwards the client
// reconnects indefinitely. Outbox rows stay PENDING in Postgres (canonical) until they can be relayed.
const bus: Bus = await connectBus(
  { url: cfg.nats.url, user: cfg.nats.user, password: cfg.nats.password, name: 'jinxed-scheduler' },
  DEFAULT_BUS,
);
await ensureStream(bus);
const consumers: InboxConsumer[] = [];
for (const [name, stream, handler] of [
  ['task-projection', 'task', taskProjection],
  ['message-delivery', 'message', messageDelivery],
] as const) {
  const c = new InboxConsumer(pool, bus, {
    name,
    filter: filterSubject(bus.cfg, stream),
    handler,
    logger,
  });
  await c.ensure();
  c.start();
  consumers.push(c);
}

const loop = new SchedulerLoop(
  pool,
  new TaskEngine({ logger }),
  new OutboxRelay(pool, bus, { logger }),
  {
    logger,
  },
);
logger.info('scheduler started', { dbUp: await pingDb(pool), tickMs });
loop.start(tickMs);

const stop = async () => {
  await loop.stop();
  for (const c of consumers) await c.stop();
  await bus.close();
  await pool.end();
  process.exit(0);
};
process.on('SIGTERM', () => void stop());
process.on('SIGINT', () => void stop());
