import { loadConfig, loadEnv } from '@jinxed/config';
import {
  connectBus,
  DEFAULT_BUS,
  ensureConsumer,
  ensureStream,
  runtimeConsumerSpecs,
} from '@jinxed/communication';

// Provisions the JetStream topology (stream + the runtime durable PULL consumers) with the PROVISIONING identity
// (review round 1, BLOCKER 1). Runtime services hold no create rights; this runs at deploy / `pnpm infra:up`.
const env = await loadEnv(process.cwd(), { provisioning: true });
const cfg = loadConfig(env);
const user = env.JINXED_NATS_ADMIN_USER ?? 'jinxed_admin';
const password = env.JINXED_NATS_ADMIN_PASSWORD;
if (!password) throw new Error('JINXED_NATS_ADMIN_PASSWORD missing (pnpm infra:secrets)');
const bus = await connectBus(
  { url: cfg.nats.url, user, password, name: 'jinxed-bus-provision' },
  DEFAULT_BUS,
);
try {
  await ensureStream(bus);
  for (const spec of runtimeConsumerSpecs(bus.cfg)) await ensureConsumer(bus, spec);
  console.log(
    `bus provisioned: stream ${bus.cfg.streamName}, consumers ${runtimeConsumerSpecs(bus.cfg)
      .map((c) => c.durable)
      .join(', ')}`,
  );
} finally {
  await bus.close();
}
