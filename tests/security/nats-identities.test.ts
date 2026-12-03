import { readFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AckPolicy, connect, DeliverPolicy, type NatsConnection } from 'nats';
import {
  connectBus,
  CONSUMER_INBOX_PREFIX,
  CONTROL_INBOX_PREFIX,
  ensureConsumer,
  type Bus,
} from '@jinxed/communication';
import { testConfig } from '../support/env';
import { dropBus, testBus } from '../support/tasks';

// WP-05 / G05 obligation 2 (ADR-0019 MINOR 7, ADR-0020; review round 1 BLOCKER 1 + MINOR 12) against the REAL compose
// NATS server with the repository's infrastructure/nats/nats-dev.conf:
// - every identity has its own password and its own reply-inbox prefix (no `_INBOX.>` for anybody at runtime);
// - control publishes events and reads INFO only: no stream/consumer creation at all (so no push consumer /
//   deliver_subject), no pull, no subscription outside `_INBOX_JXCTL.>`;
// - consumer pulls + acks ONLY its own two durables (a real message is pulled), creates nothing, subscribes only
//   below `_INBOX_JXCON.>`; workers have NO broker identity.
let bus: Bus; // provisioning/test-harness identity (jinxed_admin): creates the per-run stream and durables
let control: Bus;
let consumer: Bus;
let rawControl: NatsConnection;
let rawConsumer: NatsConnection;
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
  control = await connectBus(
    {
      url: cfg.nats.url,
      user: cfg.nats.user,
      password: cfg.nats.password,
      inboxPrefix: CONTROL_INBOX_PREFIX,
    },
    bus.cfg,
  );
  consumer = await connectBus(
    {
      url: cfg.nats.url,
      user: cfg.nats.consumer.user,
      password: cfg.nats.consumer.password,
      inboxPrefix: CONSUMER_INBOX_PREFIX,
    },
    bus.cfg,
  );
  // raw connections with the DEFAULT `_INBOX` prefix: what an attacker holding the credential could try
  rawControl = await connect({
    servers: cfg.nats.url,
    user: cfg.nats.user,
    pass: cfg.nats.password,
    reconnect: false,
  });
  rawConsumer = await connect({
    servers: cfg.nats.url,
    user: cfg.nats.consumer.user,
    pass: cfg.nats.consumer.password,
    reconnect: false,
  });
});
afterAll(async () => {
  for (const c of [rawControl, rawConsumer]) await c?.close();
  await control?.close();
  await consumer?.close();
  await dropBus(bus);
});

/** A JetStream API request with an explicit reply inbox below the identity's own prefix. */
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
const subject = () => `${bus.cfg.prefix}.${ORG}.${PROJECT}.task`;

describe('G05 #2: restricted NATS identities (real server, repository config)', () => {
  it('three identities, each with its own password variable; no anonymous user; distinct generated passwords', async () => {
    const { cfg, env } = await testConfig();
    expect(cfg.nats.consumer.user).toBe('jinxed_consumer');
    expect(cfg.nats.user).toBe('jinxed_control');
    const conf = readFileSync('infrastructure/nats/nats-dev.conf', 'utf8')
      .split('\n')
      .filter((l) => !l.trim().startsWith('#'))
      .join('\n');
    const users = [...conf.matchAll(/user:\s*"([^"]+)",\s*password:\s*(\S+)/g)].map((m) => [
      m[1],
      m[2],
    ]);
    expect(users.sort()).toEqual([
      ['jinxed_admin', '$JINXED_NATS_ADMIN_PASSWORD'],
      ['jinxed_consumer', '$JINXED_NATS_CONSUMER_PASSWORD'],
      ['jinxed_control', '$JINXED_NATS_CONTROL_PASSWORD'],
    ]);
    expect(conf).not.toMatch(/no_auth_user/);
    expect(conf).not.toMatch(/"_INBOX\.>"/);
    const pw = [
      env.JINXED_NATS_PASSWORD,
      env.JINXED_NATS_CONSUMER_PASSWORD,
      env.JINXED_NATS_ADMIN_PASSWORD,
    ];
    expect(pw.every((p) => typeof p === 'string' && p.length >= 32)).toBe(true);
    expect(new Set(pw).size).toBe(3);
  });

  it('no anonymous, made-up (worker) or cross-identity password login', async () => {
    const { cfg } = await testConfig();
    const opts = { servers: cfg.nats.url, reconnect: false, timeout: 2000 };
    await expect(connect(opts)).rejects.toThrow(/authorization/i);
    await expect(
      connect({ ...opts, user: 'jinxed_worker', pass: ['dev', 'only', randomUUID()].join('-') }),
    ).rejects.toThrow(/authorization/i);
    // passwords are not shared: control's password does not open the consumer identity and vice versa
    await expect(
      connect({ ...opts, user: cfg.nats.consumer.user, pass: cfg.nats.password }),
    ).rejects.toThrow(/authorization/i);
    await expect(
      connect({ ...opts, user: cfg.nats.user, pass: cfg.nats.consumer.password }),
    ).rejects.toThrow(/authorization/i);
  });

  it('MINOR 12: the consumer really pulls (and acks) a message published by control from its own durable', async () => {
    const payload = JSON.stringify({ probe: randomUUID() });
    const ack = await control.js.publish(subject(), payload, { msgID: randomUUID() });
    expect(ack.stream).toBe(bus.cfg.streamName);
    const c = await consumer.js.consumers.get(bus.cfg.streamName, 'task-projection');
    const msgs = await c.fetch({ max_messages: 10, expires: 2000 });
    const got: string[] = [];
    for await (const m of msgs) {
      got.push(m.string());
      m.ack();
    }
    expect(got).toContain(payload);
  });

  it('consumer: never another durable, never creates (pull or push), never subscribes to _INBOX.> or another inbox', async () => {
    const s = bus.cfg.streamName;
    await expect(
      req(rawConsumer, `$JS.API.CONSUMER.MSG.NEXT.${s}.rogue`, JSON.stringify({ batch: 1 })),
    ).rejects.toThrow(PERM);
    await expect(
      consumer.nc.request(`$JS.API.CONSUMER.MSG.NEXT.${s}.rogue`, JSON.stringify({ batch: 1 }), {
        timeout: 2000,
      }),
    ).rejects.toThrow(PERM);
    await expect(consumer.jsm.consumers.info(s, 'rogue')).rejects.toThrow(PERM);
    await expect(consumer.jsm.streams.delete(s)).rejects.toThrow(PERM);
    for (const durable of ['mine', 'task-projection']) {
      await expect(
        consumer.jsm.consumers.add(s, { durable_name: durable, ack_policy: AckPolicy.Explicit }),
      ).rejects.toThrow(PERM);
    }
    await expect(
      consumer.jsm.consumers.add(s, {
        durable_name: 'task-projection',
        ack_policy: AckPolicy.Explicit,
        deliver_subject: `${CONSUMER_INBOX_PREFIX}.spy`,
      }),
    ).rejects.toThrow(PERM);
    await expect(consumer.js.publish(subject(), '{}', { msgID: randomUUID() })).rejects.toThrow(
      PERM,
    );
    for (const sub of ['_INBOX.>', '_INBOX.spy', `${CONTROL_INBOX_PREFIX}.>`, '>', 'jinxed.>']) {
      expect(await subscribeDenied(rawConsumer, sub), sub).toMatch(PERM);
    }
    // even the default-prefix client cannot get a JetStream reply (its _INBOX reply subscription is refused)
    await expect(req(rawConsumer, '$JS.API.INFO')).rejects.toThrow();
  });

  it('control: publishes events + reads INFO only — no consumer creation (push or pull), no pull, no events, no other inbox', async () => {
    const s = bus.cfg.streamName;
    expect((await control.jsm.streams.info(s)).config.name).toBe(s);
    // the reproduced bypass: a push consumer delivering the stream to an inbox the attacker subscribes to
    for (const deliver of ['_INBOX.spy', `${CONTROL_INBOX_PREFIX}.spy`]) {
      await expect(
        control.jsm.consumers.add(s, {
          name: `spy${randomUUID().slice(0, 8)}`,
          ack_policy: AckPolicy.None,
          deliver_policy: DeliverPolicy.All,
          deliver_subject: deliver,
        }),
      ).rejects.toThrow(PERM);
      await expect(
        control.jsm.consumers.add(s, {
          durable_name: 'task-projection',
          ack_policy: AckPolicy.Explicit,
          deliver_subject: deliver,
        }),
      ).rejects.toThrow(PERM);
    }
    await expect(
      control.jsm.consumers.add(s, { durable_name: 'spy', ack_policy: AckPolicy.Explicit }),
    ).rejects.toThrow(PERM);
    for (const api of [
      `$JS.API.CONSUMER.CREATE.${s}`,
      `$JS.API.CONSUMER.CREATE.${s}.spy`,
      `$JS.API.CONSUMER.DURABLE.CREATE.${s}.task-projection`,
      `$JS.API.CONSUMER.MSG.NEXT.${s}.task-projection`,
      `$JS.API.STREAM.CREATE.${s}`,
      `$JS.API.STREAM.UPDATE.${s}`,
      `$JS.API.STREAM.DELETE.${s}`,
      `$JS.API.STREAM.PURGE.${s}`,
      `$JS.API.STREAM.MSG.GET.${s}`,
      `$JS.API.DIRECT.GET.${s}`,
      `$JS.API.CONSUMER.DELETE.${s}.rogue`,
      `$JS.ACK.${s}.task-projection.1.1.1.1.1`,
      'jinxed.internal.anything',
    ]) {
      await expect(control.nc.request(api, '{}', { timeout: 2000 }), api).rejects.toThrow(PERM);
    }
    for (const sub of [
      '_INBOX.>',
      '_INBOX.spy',
      `${CONSUMER_INBOX_PREFIX}.>`,
      'jinxed.>',
      `${bus.cfg.prefix}.*.*.task`,
      '>',
    ]) {
      expect(await subscribeDenied(rawControl, sub), sub).toMatch(PERM);
    }
  });
});
