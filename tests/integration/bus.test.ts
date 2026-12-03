import { randomUUID } from 'node:crypto';
import type pg from 'pg';
import { connect } from 'nats';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  filterSubject,
  InboxConsumer,
  OutboxRelay,
  taskProjection,
  type Bus,
  type ProcessOutcome,
} from '@jinxed/communication';
import { createTestApi, type TestApi } from '../support/api';
import { activeProject, addMember } from '../support/governance';
import { testConfig } from '../support/env';
import {
  ACME,
  ALICE,
  adminQuery,
  asSystem,
  dropBus,
  engine,
  inScope,
  newTask,
  setBudget,
  testBus,
} from '../support/tasks';
import { SEED } from '@jinxed/persistence';

// WP-04 / G04 on the real compose NATS JetStream + real Postgres: transactional outbox → relay (Nats-Msg-Id =
// outbox id) → idempotent inbox consumer. At-least-once delivery, exactly-once EFFECT; forged/misrouted scope and
// poison messages are dead-lettered; NATS refuses anonymous clients. Process kills: tests/chaos/.
let api: TestApi;
let pool: pg.Pool;
let bus: Bus;
beforeAll(async () => {
  api = await createTestApi();
  pool = api.db.appPool;
  bus = await testBus({ duplicateWindowMs: 60_000 });
});
afterAll(async () => {
  if (bus) await dropBus(bus);
  await api?.close();
});

let n = 0;
async function project(): Promise<string> {
  const pid = await activeProject(api, `Bus ${++n}`);
  await setBudget(pool, pid, 100_000);
  return pid;
}

async function drain(c: InboxConsumer, rounds = 10): Promise<ProcessOutcome[]> {
  const all: ProcessOutcome[] = [];
  for (let i = 0; i < rounds; i++) {
    const r = await c.runOnce(100, 1000);
    all.push(...r);
    if (r.length === 0) break;
  }
  return all;
}

const counts = async (pid: string) =>
  Object.fromEntries(
    (
      await adminQuery<{ state: string; n: number }>(
        api.db,
        'SELECT state, n FROM jinxed.task_state_counts WHERE project_id = $1 AND n <> 0 ORDER BY state',
        [pid],
      )
    ).map((r) => [r.state, Number(r.n)]),
  );
const canonical = async (pid: string) =>
  Object.fromEntries(
    (
      await adminQuery<{ state: string; n: number }>(
        api.db,
        'SELECT state, count(*)::int AS n FROM jinxed.tasks WHERE project_id = $1 GROUP BY state ORDER BY state',
        [pid],
      )
    ).map((r) => [r.state, Number(r.n)]),
  );

function projectionConsumer(
  name: string,
  pid: string,
  extra: Partial<ConstructorParameters<typeof InboxConsumer>[2]> = {},
) {
  return new InboxConsumer(pool, bus, {
    name,
    filter: filterSubject(bus.cfg, 'task', { organizationId: ACME, projectId: pid }),
    handler: taskProjection,
    ackWaitMs: 1000,
    baseBackoffMs: 50,
    ...extra,
  });
}

describe('G04: outbox relay publishes committed events exactly once per message id', () => {
  it('relays PENDING rows with Nats-Msg-Id = outbox id on the per-project subject, then marks them PUBLISHED', async () => {
    const pid = await project();
    await inScope(pool, ALICE, pid, (s) => engine.createTask(s, newTask('relay')));
    const pending = await adminQuery<{ id: string; subject: string }>(
      api.db,
      "SELECT id, subject FROM jinxed.outbox WHERE project_id = $1 AND status = 'PENDING' ORDER BY created_at",
      [pid],
    );
    expect(pending.length).toBeGreaterThan(0);
    for (const p of pending) expect(p.subject).toBe(`jinxed.${ACME}.${pid}.task`);
    const relay = new OutboxRelay(pool, bus);
    expect(await relay.relayProject(ACME, pid)).toBe(pending.length);
    expect(await relay.relayProject(ACME, pid)).toBe(0);
    const left = await adminQuery(
      api.db,
      "SELECT 1 FROM jinxed.outbox WHERE project_id = $1 AND status <> 'PUBLISHED'",
      [pid],
    );
    expect(left).toHaveLength(0);
    const info = await bus.jsm.streams.info(bus.cfg.streamName, {
      subjects_filter: filterSubject(bus.cfg, 'task', { organizationId: ACME, projectId: pid }),
    });
    expect(Object.values(info.state.subjects ?? {}).reduce((a, b) => a + b, 0)).toBe(
      pending.length,
    );
  });

  it('crash after publish but before the PUBLISHED mark: the row is re-published and JetStream drops the duplicate', async () => {
    const pid = await project();
    await inScope(pool, ALICE, pid, (s) => engine.createTask(s, newTask('dup')));
    const rows = await adminQuery(
      api.db,
      "SELECT id FROM jinxed.outbox WHERE project_id = $1 AND status = 'PENDING'",
      [pid],
    );
    // simulated crash after every publish: the mark is never written (row stays PENDING, retried later)
    const crashing = new OutboxRelay(pool, bus, {
      baseBackoffMs: 1,
      hooks: {
        afterPublish: () => {
          throw new Error('simulated crash after publish');
        },
      },
    });
    expect(await crashing.relayProject(ACME, pid)).toBe(0);
    await new Promise((r) => setTimeout(r, 20));
    expect(await new OutboxRelay(pool, bus).relayProject(ACME, pid)).toBe(rows.length);
    const info = await bus.jsm.streams.info(bus.cfg.streamName, {
      subjects_filter: filterSubject(bus.cfg, 'task', { organizationId: ACME, projectId: pid }),
    });
    // published twice, stored once per outbox id
    expect(Object.values(info.state.subjects ?? {}).reduce((a, b) => a + b, 0)).toBe(rows.length);
  });

  it('a publish failure backs off; after maxAttempts the row is DEAD + dead letter; an owner can requeue it', async () => {
    const pid = await project();
    await inScope(pool, ALICE, pid, (s) => engine.createTask(s, newTask('dead')));
    // a bus whose prefix has no stream: JetStream publish fails (no responders)
    const broken: Bus = { ...bus, cfg: { ...bus.cfg, prefix: 'jxt_nostream' } };
    const relay = new OutboxRelay(pool, broken, { maxAttempts: 1, publishTimeoutMs: 500 });
    expect(await relay.relayProject(ACME, pid)).toBe(0);
    const dead = await adminQuery<{ id: string }>(
      api.db,
      "SELECT id FROM jinxed.outbox WHERE project_id = $1 AND status = 'DEAD'",
      [pid],
    );
    expect(dead.length).toBeGreaterThan(0);
    const dl = await adminQuery<{ reason: string; message_id: string }>(
      api.db,
      "SELECT reason, message_id FROM jinxed.dead_letters WHERE project_id = $1 AND source = 'relay'",
      [pid],
    );
    expect(dl.map((d) => d.reason)).toEqual(dead.map(() => 'PUBLISH_FAILED'));
    // a viewer cannot requeue (RLS: owner/admin only)
    await addMember(api, pid, 'vera', ['viewer']);
    expect(
      await OutboxRelay.requeueDead(
        pool,
        { principalId: SEED.users.vera.id, organizationId: ACME, projectId: pid },
        dead[0]!.id,
      ),
    ).toBe(false);
    for (const d of dead) {
      expect(
        await OutboxRelay.requeueDead(
          pool,
          { principalId: ALICE, organizationId: ACME, projectId: pid },
          d.id,
        ),
      ).toBe(true);
    }
    expect(await new OutboxRelay(pool, bus).relayProject(ACME, pid)).toBe(dead.length);
    const unresolved = await adminQuery(
      api.db,
      'SELECT 1 FROM jinxed.dead_letters WHERE project_id = $1 AND resolved_at IS NULL',
      [pid],
    );
    expect(unresolved).toHaveLength(0);
  });
});

describe('G04: a duplicate event has no double effect (idempotent inbox)', () => {
  it('the projection equals the canonical state after a crash between commit and ack and a duplicate re-publish', async () => {
    // own stream with a tiny duplicate window so the re-publish below is really stored and delivered twice
    const shortBus = await testBus({ duplicateWindowMs: 200 });
    try {
      const pid = await project();
      for (const t of ['a', 'b', 'c'])
        await inScope(pool, ALICE, pid, (s) => engine.createTask(s, newTask(t)));
      await asSystem(pool, pid, (s) => engine.tick(s));
      const published = await new OutboxRelay(pool, shortBus).relayProject(ACME, pid);
      expect(published).toBeGreaterThan(0);

      let crashed = 0;
      const c = new InboxConsumer(pool, shortBus, {
        name: 'proj-crash',
        filter: filterSubject(shortBus.cfg, 'task', { organizationId: ACME, projectId: pid }),
        handler: taskProjection,
        ackWaitMs: 1000,
        baseBackoffMs: 50,
        hooks: {
          // the first message's effect commits, then the process "dies" before the ack
          afterCommit: () => {
            if (crashed++ === 0) throw new Error('simulated crash before ack');
          },
        },
      });
      await c.ensure();
      // one drain sees: every message processed once, the crashed one nak'ed ('retry') and then redelivered —
      // its redelivery finds the committed inbox row ('duplicate'): no second effect
      const first = await drain(c);
      expect(first.filter((o) => o === 'processed')).toHaveLength(published - 1);
      expect(first.filter((o) => o === 'retry')).toHaveLength(1);
      expect(first.filter((o) => o === 'duplicate')).toHaveLength(1);
      expect(await counts(pid)).toEqual(await canonical(pid));

      // the relay re-publishes every row after the server's duplicate window (e.g. crash before the PUBLISHED mark
      // and a slow restart): JetStream stores them again, the inbox neutralises all of them
      await new Promise((r) => setTimeout(r, 400));
      await adminQuery(
        api.db,
        "UPDATE jinxed.outbox SET status = 'PENDING' WHERE project_id = $1",
        [pid],
      );
      expect(await new OutboxRelay(pool, shortBus).relayProject(ACME, pid)).toBe(published);
      const info = await shortBus.jsm.streams.info(shortBus.cfg.streamName);
      expect(info.state.messages).toBe(2 * published);
      const dupes = await drain(c);
      expect(dupes).toHaveLength(published);
      expect(dupes.every((o) => o === 'duplicate')).toBe(true);
      expect(await counts(pid)).toEqual(await canonical(pid));
      const inbox = await adminQuery(
        api.db,
        'SELECT 1 FROM jinxed.inbox_dedup WHERE project_id = $1',
        [pid],
      );
      expect(inbox).toHaveLength(published);
    } finally {
      await dropBus(shortBus);
    }
  });

  it('a project member cannot pre-insert an inbox row (which would suppress an effect) — system only', async () => {
    const pid = await project();
    await expect(
      inScope(pool, ALICE, pid, (s) =>
        s.q.query(
          'INSERT INTO jinxed.inbox_dedup (consumer, message_id, organization_id, project_id) VALUES ($1, $2, $3, $4)',
          ['task-projection', randomUUID(), ACME, pid],
        ),
      ),
    ).rejects.toThrow(/row-level security/);
    await expect(
      inScope(pool, ALICE, pid, (s) =>
        s.q
          .query(`UPDATE jinxed.outbox SET status = 'PUBLISHED' WHERE project_id = $1`, [pid])
          .then((r) => r.rowCount),
      ),
    ).resolves.toBe(0);
  });
});

describe('poison, forged and misrouted messages are dead-lettered, never processed', () => {
  it('INVALID_ENVELOPE and SCOPE_MISMATCH (envelope names another project / msg id mismatch)', async () => {
    const pa = await project();
    const pb = await project();
    await inScope(pool, ALICE, pa, (s) => engine.createTask(s, newTask('src')));
    const [ev] = await adminQuery<{ id: string; envelope: Record<string, unknown> }>(
      api.db,
      'SELECT id, envelope FROM jinxed.outbox WHERE project_id = $1 ORDER BY created_at LIMIT 1',
      [pa],
    );
    const subjB = filterSubject(bus.cfg, 'task', { organizationId: ACME, projectId: pb });
    const c = projectionConsumer('proj-poison', pb);
    await c.ensure();
    // 1. not JSON / not an EventEnvelope
    await bus.js.publish(subjB, 'not json', { msgID: randomUUID() });
    // 2. a genuine envelope of project A injected on project B's subject
    await bus.js.publish(subjB, JSON.stringify(ev!.envelope), { msgID: ev!.id });
    // 3. right project, but Nats-Msg-Id differs from the envelope's eventId
    const forged = { ...ev!.envelope, projectId: pb, eventId: randomUUID() };
    await bus.js.publish(subjB, JSON.stringify(forged), { msgID: randomUUID() });
    expect(await drain(c)).toEqual(['dead_lettered', 'dead_lettered', 'dead_lettered']);
    const dl = await adminQuery<{ reason: string }>(
      api.db,
      "SELECT reason FROM jinxed.dead_letters WHERE project_id = $1 AND source = 'consumer' ORDER BY created_at",
      [pb],
    );
    expect(dl.map((d) => d.reason)).toEqual([
      'INVALID_ENVELOPE',
      'SCOPE_MISMATCH',
      'SCOPE_MISMATCH',
    ]);
    expect(await counts(pb)).toEqual({});
    expect(
      await adminQuery(api.db, 'SELECT 1 FROM jinxed.inbox_dedup WHERE project_id = $1', [pb]),
    ).toHaveLength(0);
  });

  it('a failing handler is retried with backoff and dead-lettered after maxDeliver (no silent drop)', async () => {
    const pid = await project();
    await inScope(pool, ALICE, pid, (s) => engine.createTask(s, newTask('poison')));
    const msgs = await new OutboxRelay(pool, bus).relayProject(ACME, pid);
    expect(msgs).toBeGreaterThan(0);
    let calls = 0;
    const c = new InboxConsumer(pool, bus, {
      name: 'always-fails',
      filter: filterSubject(bus.cfg, 'task', { organizationId: ACME, projectId: pid }),
      handler: async () => {
        calls++;
        throw new Error('handler bug');
      },
      maxDeliver: 3,
      ackWaitMs: 1000,
      baseBackoffMs: 20,
    });
    await c.ensure();
    const outcomes: ProcessOutcome[] = [];
    for (let i = 0; i < 30 && outcomes.filter((o) => o === 'dead_lettered').length < msgs; i++) {
      outcomes.push(...(await c.runOnce(10, 1000)));
    }
    // per message: deliveries 1 and 2 are nak'ed with backoff, delivery 3 is dead-lettered
    expect(outcomes.filter((o) => o === 'retry')).toHaveLength(2 * msgs);
    expect(outcomes.filter((o) => o === 'dead_lettered')).toHaveLength(msgs);
    expect(calls).toBe(3 * msgs);
    const dl = await adminQuery<{ reason: string; deliveries: number }>(
      api.db,
      "SELECT reason, deliveries FROM jinxed.dead_letters WHERE project_id = $1 AND consumer = 'always-fails'",
      [pid],
    );
    expect(dl).toEqual(
      Array.from({ length: msgs }, () => ({ reason: 'HANDLER_FAILED', deliveries: 3 })),
    );
    // the failed effect never committed an inbox row
    expect(
      await adminQuery(api.db, "SELECT 1 FROM jinxed.inbox_dedup WHERE consumer = 'always-fails'"),
    ).toHaveLength(0);
  });
});

describe('bus isolation: subjects carry org/project; consumers filter by project; no anonymous clients', () => {
  it('a project-scoped consumer only ever receives its own project subject', async () => {
    const pa = await project();
    const pb = await project();
    await inScope(pool, ALICE, pa, (s) => engine.createTask(s, newTask('a')));
    await inScope(pool, ALICE, pb, (s) => engine.createTask(s, newTask('b')));
    const relay = new OutboxRelay(pool, bus);
    await relay.relayProject(ACME, pa);
    await relay.relayProject(ACME, pb);
    const seen: string[] = [];
    const c = projectionConsumer('only-a', pa, {
      handler: async (s, e) => {
        seen.push(`${s.projectId}|${e.projectId}`);
      },
    });
    await c.ensure();
    await drain(c);
    expect(seen.length).toBeGreaterThan(0);
    expect(new Set(seen)).toEqual(new Set([`${pa}|${pa}`]));
    expect(() => filterSubject(bus.cfg, 'task', { organizationId: ACME, projectId: '*' })).toThrow(
      /invalid scope/,
    );
  });

  it('NATS refuses anonymous and wrong-password clients (workers/agents never hold broker credentials)', async () => {
    const { cfg } = await testConfig();
    await expect(
      connect({ servers: cfg.nats.url, timeout: 2000, reconnect: false }),
    ).rejects.toThrow(/authorization|auth/i);
    const wrong = ['not', 'the', 'password', randomUUID()].join('-');
    await expect(
      connect({
        servers: cfg.nats.url,
        user: cfg.nats.user,
        pass: wrong,
        timeout: 2000,
        reconnect: false,
      }),
    ).rejects.toThrow(/authorization|auth/i);
  });
});
