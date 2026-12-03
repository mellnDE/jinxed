import { readFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AckPolicy, connect, type NatsConnection } from 'nats';
import { ensureConsumer, type Bus } from '@jinxed/communication';
import { testConfig } from '../support/env';
import { dropBus, testBus } from '../support/tasks';

// WP-05 / G05 obligation 2 (ADR-0019 MINOR 7, ADR-0020) against the REAL compose NATS server with the repository's
// infrastructure/nats/nats-dev.conf: the runtime consumer identity may pull + ack ONLY its own durables, the control
// identity may publish ONLY event subjects + the JetStream admin calls it needs (never pull, subscribe to events or
// delete), and workers have NO broker identity at all (they use the HTTP worker gateway).
let bus: Bus; // test-harness identity: creates the per-run stream and durables
let control: NatsConnection;
let consumer: NatsConnection;
const ORG = randomUUID();
const PROJECT = randomUUID();

const PERM = /Permissions Violation/i;

beforeAll(async () => {
  const { cfg } = await testConfig();
  bus = await testBus();
  for (const durable of ['task-projection', 'rogue']) {
    await ensureConsumer(bus, {
      durable,
      filter: `${bus.cfg.prefix}.*.*.task`,
      maxDeliver: 3,
      ackWaitMs: 1000,
    });
  }
  await bus.js.publish(`${bus.cfg.prefix}.${ORG}.${PROJECT}.task`, '{}', { msgID: randomUUID() });
  control = await connect({
    servers: cfg.nats.url,
    user: cfg.nats.user,
    pass: cfg.nats.password,
    reconnect: false,
  });
  consumer = await connect({
    servers: cfg.nats.url,
    user: cfg.nats.consumer.user,
    pass: cfg.nats.consumer.password,
    reconnect: false,
  });
});
afterAll(async () => {
  await control?.close();
  await consumer?.close();
  await dropBus(bus);
});

const req = (nc: NatsConnection, subject: string, data = '') =>
  nc.request(subject, data, { timeout: 2000 });
async function subscribeDenied(nc: NatsConnection, subject: string): Promise<string> {
  const sub = nc.subscribe(subject);
  try {
    for await (const _ of sub) break;
    return 'NO_ERROR';
  } catch (e) {
    return String((e as Error).message);
  }
}

describe('G05 #2: restricted NATS identities (real server, repository config)', () => {
  it('the runtime identities are distinct and the config defines no worker identity', async () => {
    const { cfg } = await testConfig();
    expect(cfg.nats.consumer.user).toBe('jinxed_consumer');
    expect(cfg.nats.user).toBe('jinxed_control');
    const conf = readFileSync('infrastructure/nats/nats-dev.conf', 'utf8')
      .split('\n')
      .filter((l) => !l.trim().startsWith('#'))
      .join('\n');
    const users = [...conf.matchAll(/user:\s*"([^"]+)"/g)].map((m) => m[1]);
    expect(users.sort()).toEqual(['jinxed_consumer', 'jinxed_control', 'jinxed_test']);
    expect(conf).not.toMatch(/no_auth_user/);
  });

  it('no anonymous or made-up (worker) identity can connect', async () => {
    const { cfg } = await testConfig();
    await expect(
      connect({ servers: cfg.nats.url, reconnect: false, timeout: 2000 }),
    ).rejects.toThrow(/authorization/i);
    await expect(
      connect({
        servers: cfg.nats.url,
        user: 'jinxed_worker',
        pass: ['dev', 'only', randomUUID()].join('-'),
        reconnect: false,
        timeout: 2000,
      }),
    ).rejects.toThrow(/authorization/i);
  });

  it('consumer: pulls its own durable, but never another durable, never publishes events, never subscribes to them', async () => {
    const own = await req(
      consumer,
      `$JS.API.CONSUMER.MSG.NEXT.${bus.cfg.streamName}.task-projection`,
      JSON.stringify({ batch: 1, expires: 500_000_000 }),
    ).catch((e: Error) => e);
    expect(own instanceof Error ? own.message : 'ok').not.toMatch(PERM);
    await expect(
      req(
        consumer,
        `$JS.API.CONSUMER.MSG.NEXT.${bus.cfg.streamName}.rogue`,
        JSON.stringify({ batch: 1 }),
      ),
    ).rejects.toThrow(PERM);
    await expect(
      req(consumer, `$JS.API.CONSUMER.INFO.${bus.cfg.streamName}.rogue`),
    ).rejects.toThrow(PERM);
    await expect(req(consumer, `$JS.API.STREAM.DELETE.${bus.cfg.streamName}`)).rejects.toThrow(
      PERM,
    );
    await expect(
      req(
        consumer,
        `$JS.API.CONSUMER.DURABLE.CREATE.${bus.cfg.streamName}.mine`,
        JSON.stringify({
          stream_name: bus.cfg.streamName,
          config: { durable_name: 'mine', ack_policy: AckPolicy.Explicit },
        }),
      ),
    ).rejects.toThrow(PERM);
    await expect(req(consumer, `jinxed.${ORG}.${PROJECT}.task`, '{}')).rejects.toThrow(PERM);
    expect(await subscribeDenied(consumer, 'jinxed.>')).toMatch(PERM);
    expect(await subscribeDenied(consumer, `${bus.cfg.prefix}.>`)).toMatch(PERM);
  });

  it('control: manages streams/consumers and publishes events, but never pulls, deletes or subscribes to events', async () => {
    const info = await req(control, '$JS.API.INFO');
    expect(info.data.length).toBeGreaterThan(0);
    await expect(
      req(
        control,
        `$JS.API.CONSUMER.MSG.NEXT.${bus.cfg.streamName}.task-projection`,
        JSON.stringify({ batch: 1 }),
      ),
    ).rejects.toThrow(PERM);
    await expect(req(control, `$JS.API.STREAM.DELETE.${bus.cfg.streamName}`)).rejects.toThrow(PERM);
    await expect(
      req(control, `$JS.API.CONSUMER.DELETE.${bus.cfg.streamName}.rogue`),
    ).rejects.toThrow(PERM);
    await expect(req(control, `$JS.API.STREAM.PURGE.${bus.cfg.streamName}`)).rejects.toThrow(PERM);
    await expect(req(control, 'jinxed.internal.anything')).rejects.toThrow(PERM);
    await expect(
      req(control, `$JS.ACK.${bus.cfg.streamName}.task-projection.1.1.1.1.1`),
    ).rejects.toThrow(PERM);
    expect(await subscribeDenied(control, 'jinxed.>')).toMatch(PERM);
    expect(await subscribeDenied(control, `${bus.cfg.prefix}.*.*.task`)).toMatch(PERM);
  });
});
