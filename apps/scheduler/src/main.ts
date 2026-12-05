import { assertRuntimeEnv, loadConfig, loadEnv } from '@jinxed/config';
import { createLogger } from '@jinxed/observability';
import { createPool, pingDb } from '@jinxed/persistence';
import { TaskEngine } from '@jinxed/task-engine';
import { OrchestrationLoop, OrchestrationService } from '@jinxed/orchestration';
import { S3Client } from '@aws-sdk/client-s3';
import { createS3ObjectStore } from '@jinxed/artifact-gateway';
import { ContainerSandbox } from '@jinxed/worker-runtime';
import {
  RunnerLoop,
  TrustedRunner,
  VerificationLoop,
  VerificationService,
} from '@jinxed/verification';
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
// WP-08: verification (runs, blind lock, adversarial review, evidence bundle, Co arbitration) — system principal.
const verification = new VerificationLoop(
  pool,
  new VerificationService({ engine: new TaskEngine({ logger }), logger }),
  { logger },
);
// WP-08: the trusted deterministic runner (own principal, container sandbox). Without a container runtime it is NOT
// started; with one, each run is executed only when ITS baseline's pinned runner image (test_baselines.runner_image)
// is present (review round 1, minor b) — otherwise the run waits and is never accepted (fail closed).
const runnerAvailable = ContainerSandbox.runtimeAvailable();
const presentImages = new Set<string>();
const imageAvailable = (image: string) => {
  if (presentImages.has(image)) return true;
  const ok = ContainerSandbox.available(image);
  if (ok) presentImages.add(image);
  return ok;
};
const runner = runnerAvailable
  ? new RunnerLoop(
      new TrustedRunner({
        pool,
        store: createS3ObjectStore(
          new S3Client({
            endpoint: cfg.s3.endpoint,
            region: cfg.s3.region,
            forcePathStyle: true,
            credentials: {
              accessKeyId: cfg.s3.accessKeyId,
              secretAccessKey: cfg.s3.secretAccessKey,
            },
          }),
          cfg.s3.artifactBucket,
        ),
        logger,
        imageAvailable,
      }),
      { logger },
    )
  : null;
if (!runner) logger.warn('runner.unavailable', { reason: 'container runtime missing' });
logger.info('scheduler started', { dbUp: await pingDb(pool), tickMs });
loop.start(tickMs);
orchestration.start(tickMs);
verification.start(tickMs);
runner?.start(Math.max(tickMs, 2000));

const stop = async () => {
  await loop.stop();
  await orchestration.stop();
  await verification.stop();
  await runner?.stop();
  for (const c of consumers) await c.stop();
  await pullBus.close();
  await bus.close();
  await pool.end();
  process.exit(0);
};
process.on('SIGTERM', () => void stop());
process.on('SIGINT', () => void stop());
