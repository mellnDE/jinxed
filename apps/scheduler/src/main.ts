import { assertRuntimeEnv, loadConfig, loadEnv } from '@jinxed/config';
import { createLogger } from '@jinxed/observability';
import { createPool, pingDb } from '@jinxed/persistence';
import { TaskEngine } from '@jinxed/task-engine';
import { OrchestrationLoop, OrchestrationService } from '@jinxed/orchestration';
import {
  connectBus,
  CONSUMER_INBOX_PREFIX,
  CONTROL_INBOX_PREFIX,
  createRuntimeConsumers,
  DEFAULT_BUS,
  OutboxRelay,
  SchedulerLoop,
  type Bus,
} from '@jinxed/communication';

// WP-04 scheduler: durable control loop (lease expiry, deadlines, promotion, deterministic acceptance, message TTL),
// outbox relay to NATS JetStream and the idempotent consumers. It is the system principal (jinxed.system_principal_id).
const runtimeEnv = await loadEnv();
assertRuntimeEnv(runtimeEnv); // never the provisioning identity (review round 2, MINOR 5)
const cfg = loadConfig(runtimeEnv);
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
  {
    url: cfg.nats.url,
    user: cfg.nats.user,
    password: cfg.nats.password,
    name: 'jinxed-scheduler',
    inboxPrefix: CONTROL_INBOX_PREFIX,
  },
  DEFAULT_BUS,
);
// The topology is provisioned out of band (`pnpm bus:provision`); the control identity can only look it up.
await bus.jsm.streams.info(bus.cfg.streamName).catch((err: unknown) => {
  throw new Error(`bus stream not provisioned (run pnpm bus:provision): ${(err as Error).message}`);
});
// G05 obligation 2 (ADR-0020): the runtime consumers pull and ack on a SEPARATE connection with the restricted consumer
// identity (pull rights only on their own durables); the control identity above only publishes.
const pullBus: Bus = await connectBus(
  {
    url: cfg.nats.url,
    user: cfg.nats.consumer.user,
    password: cfg.nats.consumer.password,
    name: 'jinxed-scheduler-consumers',
    inboxPrefix: CONSUMER_INBOX_PREFIX,
  },
  DEFAULT_BUS,
);
const consumers = await createRuntimeConsumers(pool, bus, pullBus, { logger });
for (const c of consumers) c.start();

const loop = new SchedulerLoop(
  pool,
  new TaskEngine({ logger }),
  new OutboxRelay(pool, bus, { logger }),
  {
    logger,
  },
);
// WP-07: project orchestration (proposal validation, Co review binding, materialisation, questions) — its state
// lives only in Postgres, so a restart resumes every in-flight plan from the last committed row.
const orchestration = new OrchestrationLoop(
  pool,
  new OrchestrationService({ engine: new TaskEngine({ logger }), logger }),
  { logger },
);
logger.info('scheduler started', { dbUp: await pingDb(pool), tickMs });
loop.start(tickMs);
orchestration.start(tickMs);

const stop = async () => {
  await loop.stop();
  await orchestration.stop();
  for (const c of consumers) await c.stop();
  await pullBus.close();
  await bus.close();
  await pool.end();
  process.exit(0);
};
process.on('SIGTERM', () => void stop());
process.on('SIGINT', () => void stop());
