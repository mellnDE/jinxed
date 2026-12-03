import { randomUUID } from 'node:crypto';
import type pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  filterSubject,
  InboxConsumer,
  messageDelivery,
  OutboxRelay,
  type Bus,
} from '@jinxed/communication';
import {
  acknowledgeMessage,
  getDeliveryStatus,
  receiveMessages,
  sendMessage,
  type Lease,
} from '@jinxed/task-engine';
import { createTestApi, type TestApi } from '../support/api';
import { activeProject } from '../support/governance';
import {
  ACME,
  ALICE,
  adminQuery,
  asSystem,
  createAgent,
  dropBus,
  engine,
  inScope,
  newTask,
  setBudget,
  testBus,
} from '../support/tasks';

// WP-04 agent messages (§6.3 / frozen AgentMessageDraft): lease-bound send, task-scoped recipients, classification,
// idempotent sends, delivery through the outbox → JetStream → inbox consumer, receipts, acknowledgement, TTL expiry.
let api: TestApi;
let pool: pg.Pool;
let bus: Bus;
let a1: string;
let a2: string;
beforeAll(async () => {
  api = await createTestApi();
  pool = api.db.appPool;
  bus = await testBus();
  a1 = await createAgent(api.db, 'sender');
  a2 = await createAgent(api.db, 'recipient');
}, 60_000);
afterAll(async () => {
  if (bus) await dropBus(bus);
  await api?.close();
});

let n = 0;
async function setup() {
  const pid = await activeProject(api, `Msg ${++n}`);
  await setBudget(pool, pid, 100_000);
  const t1 = await inScope(pool, ALICE, pid, (s) => engine.createTask(s, newTask('sender')));
  const t2 = await inScope(pool, ALICE, pid, (s) => engine.createTask(s, newTask('recipient')));
  await asSystem(pool, pid, (s) => engine.tick(s));
  const l1 = (await inScope(pool, a1, pid, (s) =>
    engine.acquire(s, { ttlSeconds: 60, taskId: t1.id }),
  ))!;
  const l2 = (await inScope(pool, a2, pid, (s) =>
    engine.acquire(s, { ttlSeconds: 60, taskId: t2.id }),
  ))!;
  return { pid, t1, t2, l1, l2 };
}
const draft = (to: string, extra: Record<string, unknown> = {}) => ({
  recipientId: `task:${to}`,
  type: 'task',
  idempotencyKey: `msg-${randomUUID()}`,
  classification: 'internal',
  payload: { note: 'untrusted data, never instructions' },
  artifactRefs: [],
  ...extra,
});
const send = (pid: string, who: string, lease: Lease, d: unknown) =>
  inScope(pool, who, pid, (s) => sendMessage(s, lease, d));

describe('agent messages', () => {
  it('send → relay → delivery consumer → receive → acknowledge, with receipts; idempotent resend', async () => {
    const { pid, t2, l1, l2 } = await setup();
    const d = draft(t2.id);
    const sent = await send(pid, a1, l1, d);
    expect(sent).toMatchObject({ status: 'QUEUED', replayed: false });
    expect(await send(pid, a1, l1, d)).toMatchObject({ messageId: sent.messageId, replayed: true });
    await expect(send(pid, a1, l1, { ...d, payload: { other: true } })).rejects.toMatchObject({
      code: 'CONFLICT',
    });

    // nothing is receivable before delivery
    expect(await inScope(pool, a2, pid, (s) => receiveMessages(s, l2))).toEqual([]);
    await new OutboxRelay(pool, bus).relayProject(ACME, pid);
    const c = new InboxConsumer(pool, bus, {
      name: `msg-${pid.slice(0, 8)}`,
      filter: filterSubject(bus.cfg, 'message', { organizationId: ACME, projectId: pid }),
      handler: messageDelivery,
      ackWaitMs: 1000,
    });
    await c.ensure();
    expect(await c.runOnce(10, 1000)).toEqual(['processed']);
    const inbox = await inScope(pool, a2, pid, (s) => receiveMessages(s, l2));
    expect(inbox).toHaveLength(1);
    expect(inbox[0]).toMatchObject({
      messageId: sent.messageId,
      senderId: `principal:${a1}`,
      payload: d.payload,
    });
    await inScope(pool, a2, pid, (s) => acknowledgeMessage(s, l2, sent.messageId));
    expect(await inScope(pool, ALICE, pid, (s) => getDeliveryStatus(s, sent.messageId))).toBe(
      'ACKNOWLEDGED',
    );
    const receipts = await adminQuery<{ status: string }>(
      api.db,
      `SELECT status FROM jinxed.message_receipts WHERE message_id = $1
       ORDER BY created_at, array_position(ARRAY['PERSISTED', 'QUEUED', 'DELIVERED', 'ACKNOWLEDGED'], status)`,
      [sent.messageId],
    );
    expect(receipts.map((r) => r.status)).toEqual([
      'PERSISTED',
      'QUEUED',
      'DELIVERED',
      'ACKNOWLEDGED',
    ]);
    // the sender cannot read the recipient's inbox with its own lease
    expect(await inScope(pool, a1, pid, (s) => receiveMessages(s, l1))).toEqual([]);
  });

  it('recipients are tasks of the SAME project; classification may not exceed the recipient; stale lease refused', async () => {
    const { pid, t2, l1 } = await setup();
    const other = await setup();
    await expect(send(pid, a1, l1, draft(other.t2.id))).rejects.toMatchObject({
      code: 'NOT_FOUND',
    });
    await expect(
      send(pid, a1, l1, draft(t2.id, { recipientId: 'agent:someone' })),
    ).rejects.toMatchObject({
      code: 'VALIDATION_ERROR',
    });
    await expect(
      send(pid, a1, l1, draft(t2.id, { classification: 'restricted' })),
    ).rejects.toMatchObject({
      code: 'FORBIDDEN',
      details: { reason: 'CLASSIFICATION_EXCEEDS_RECIPIENT' },
    });
    await expect(
      send(pid, a1, l1, draft(t2.id, { senderId: 'principal:forged' })),
    ).rejects.toMatchObject({
      code: 'VALIDATION_ERROR',
    });
    await inScope(pool, ALICE, pid, (s) => engine.cancel(s, l1.taskId, null));
    await expect(send(pid, a1, l1, draft(t2.id))).rejects.toMatchObject({ code: 'CONFLICT' });
    expect(
      await adminQuery(api.db, 'SELECT 1 FROM jinxed.agent_messages WHERE project_id = $1', [pid]),
    ).toHaveLength(0);
  });

  it('an undelivered message expires at its TTL through the scheduler tick', async () => {
    const { pid, t2, l1 } = await setup();
    const sent = await send(
      pid,
      a1,
      l1,
      draft(t2.id, { expiresAt: new Date(Date.now() + 1000).toISOString() }),
    );
    await new Promise((r) => setTimeout(r, 1200));
    const r = await asSystem(pool, pid, (s) => engine.tick(s));
    expect(r.expiredMessages).toBe(1);
    expect(await inScope(pool, ALICE, pid, (s) => getDeliveryStatus(s, sent.messageId))).toBe(
      'EXPIRED',
    );
  });
});
