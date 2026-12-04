import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import type pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  filterSubject,
  InboxConsumer,
  OutboxRelay,
  SchedulerLoop,
  taskProjection,
  type Bus,
  type ProcessOutcome,
} from '@jinxed/communication';
import { checkLease, requireTask, type Lease } from '@jinxed/task-engine';
import { createTestApi, type TestApi } from '../support/api';
import { activeProject } from '../support/governance';
import { testConfig } from '../support/env';
import {
  ACME,
  ALICE,
  adminQuery,
  asSystem,
  createAgent,
  testWorkerOf,
  TEST_NATS_USER,
  testNatsAdminPassword,
  dropBus,
  engine,
  inScope,
  newTask,
  setBudget,
  testBus,
} from '../support/tasks';
import { driveVerification, executeWithOutput } from '../support/verification';

// WP-04 chaos (G04 "crash after DB commit before publish is recovered", "kill/restart loses nothing and duplicates no
// side effect"): a REAL child process runs the control-plane step and is killed with SIGKILL at the fault point; the
// parent recovers with fresh components and checks the canonical DB state, the bus and the read model.
const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, '../..');
const WORKER = path.join(here, 'crash-worker.ts');

let api: TestApi;
let pool: pg.Pool;
let bus: Bus;
let childEnv: NodeJS.ProcessEnv;
beforeAll(async () => {
  api = await createTestApi();
  pool = api.db.appPool;
  bus = await testBus();
  const { cfg } = await testConfig();
  childEnv = {
    PATH: process.env.PATH,
    NODE_OPTIONS: '',
    JX_CHAOS_DB_URL: api.db.appUrl,
    JX_CHAOS_NATS_URL: cfg.nats.url,
    JX_CHAOS_NATS_USER: TEST_NATS_USER,
    JX_CHAOS_NATS_PASSWORD: await testNatsAdminPassword(), // secret-scan:allow passes the generated dev value via env
  };
}, 60_000);
afterAll(async () => {
  if (bus) await dropBus(bus);
  await api?.close();
});

/** Runs the chaos child (no shell; args as an array) and resolves with its exit signal and stdout. */
function runChild(
  args: Record<string, unknown>,
): Promise<{ signal: NodeJS.Signals | null; code: number | null; out: string; err: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['--import', 'tsx', WORKER, JSON.stringify(args)], {
      cwd: repoRoot,
      env: childEnv,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let out = '';
    let err = '';
    child.stdout.on('data', (d: Buffer) => (out += d.toString()));
    child.stderr.on('data', (d: Buffer) => (err += d.toString()));
    const timer = setTimeout(() => child.kill('SIGKILL'), 60_000);
    child.on('error', reject);
    child.on('exit', (code, signal) => {
      clearTimeout(timer);
      resolve({ signal, code, out, err });
    });
  });
}

let n = 0;
async function project() {
  const pid = await activeProject(api, `Chaos ${++n}`);
  await setBudget(pool, pid, 100_000);
  return pid;
}
const durable = (pid: string) => `chaos-${pid.slice(0, 8)}`;
const busArgs = () => ({ prefix: bus.cfg.prefix, streamName: bus.cfg.streamName });
const projection = (pid: string) =>
  new InboxConsumer(pool, bus, {
    name: durable(pid),
    filter: filterSubject(bus.cfg, 'task', { organizationId: ACME, projectId: pid }),
    handler: taskProjection,
    ackWaitMs: 1000,
    baseBackoffMs: 50,
  });
async function drain(c: InboxConsumer): Promise<ProcessOutcome[]> {
  const all: ProcessOutcome[] = [];
  for (let i = 0; i < 10; i++) {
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
        'SELECT state, n FROM jinxed.task_state_counts WHERE project_id = $1 AND n <> 0',
        [pid],
      )
    ).map((r) => [r.state, Number(r.n)]),
  );
const canonical = async (pid: string) =>
  Object.fromEntries(
    (
      await adminQuery<{ state: string; n: number }>(
        api.db,
        'SELECT state, count(*)::int AS n FROM jinxed.tasks WHERE project_id = $1 GROUP BY state',
        [pid],
      )
    ).map((r) => [r.state, Number(r.n)]),
  );
const outboxStatus = async (pid: string) =>
  (
    await adminQuery<{ status: string; n: number }>(
      api.db,
      'SELECT status, count(*)::int AS n FROM jinxed.outbox WHERE project_id = $1 GROUP BY status ORDER BY status',
      [pid],
    )
  ).map((r) => `${r.status}:${r.n}`);
const storedFor = async (pid: string) => {
  const info = await bus.jsm.streams.info(bus.cfg.streamName, {
    subjects_filter: filterSubject(bus.cfg, '*', { organizationId: ACME, projectId: pid }).replace(
      /\.\*$/,
      '.>',
    ),
  });
  return Object.values(info.state.subjects ?? {}).reduce((a, b) => a + b, 0);
};

describe('G04 chaos: SIGKILL at every fault point of the outbox → bus → inbox path', () => {
  it('scheduler killed after its DB commit, before publishing: the next scheduler publishes everything once', async () => {
    const pid = await project();
    for (const t of ['a', 'b'])
      await inScope(pool, ALICE, pid, (s) => engine.createTask(s, newTask(t)));
    const child = await runChild({ mode: 'tick-then-die', organizationId: ACME, projectId: pid });
    expect(child.signal, child.err).toBe('SIGKILL');
    expect(JSON.parse(child.out.trim()).promoted).toBe(2); // the tick's transitions committed
    const pending = await adminQuery(
      api.db,
      "SELECT 1 FROM jinxed.outbox WHERE project_id = $1 AND status = 'PENDING'",
      [pid],
    );
    expect(pending.length).toBeGreaterThan(0); // nothing was published: the process died first
    expect(await storedFor(pid)).toBe(0);

    // restart: a fresh scheduler loop discovers the project (due: pending outbox) and relays
    const loop = new SchedulerLoop(pool, engine, new OutboxRelay(pool, bus));
    const rep = await loop.tickOnce();
    expect(rep.failedProjects).toBe(0);
    expect(await outboxStatus(pid)).toEqual([`PUBLISHED:${pending.length}`]);
    expect(await storedFor(pid)).toBe(pending.length);
    const c = projection(pid);
    await c.ensure();
    const outcomes = await drain(c);
    expect(outcomes.filter((o) => o === 'processed')).toHaveLength(pending.length);
    expect(await counts(pid)).toEqual(await canonical(pid));
  });

  it('relay killed after publishing, before marking PUBLISHED: re-publish is deduplicated, the effect applied once', async () => {
    const pid = await project();
    await inScope(pool, ALICE, pid, (s) => engine.createTask(s, newTask('x')));
    const rows = (
      await adminQuery(api.db, 'SELECT 1 FROM jinxed.outbox WHERE project_id = $1', [pid])
    ).length;
    const child = await runChild({
      mode: 'die-after-publish',
      organizationId: ACME,
      projectId: pid,
      bus: busArgs(),
    });
    expect(child.signal, child.err).toBe('SIGKILL');
    expect(await storedFor(pid)).toBe(1); // first row published, then killed
    expect(await outboxStatus(pid)).toEqual([`PENDING:${rows}`]); // its PUBLISHED mark was never committed
    expect(await new OutboxRelay(pool, bus).relayProject(ACME, pid)).toBe(rows);
    expect(await storedFor(pid)).toBe(rows); // the re-publish of row 1 was dropped by the duplicate window
    const c = projection(pid);
    await c.ensure();
    const outcomes = await drain(c);
    expect(outcomes.filter((o) => o === 'processed')).toHaveLength(rows);
    expect(await counts(pid)).toEqual(await canonical(pid));
  });

  it('consumer killed after committing the effect, before ack: the redelivery is a no-op (exactly-once effect)', async () => {
    const pid = await project();
    for (const t of ['a', 'b', 'c'])
      await inScope(pool, ALICE, pid, (s) => engine.createTask(s, newTask(t)));
    const rows = await new OutboxRelay(pool, bus).relayProject(ACME, pid);
    const child = await runChild({
      mode: 'die-after-commit',
      organizationId: ACME,
      projectId: pid,
      bus: busArgs(),
      consumer: durable(pid),
    });
    expect(child.signal, child.err).toBe('SIGKILL');
    const inbox = await adminQuery(
      api.db,
      'SELECT 1 FROM jinxed.inbox_dedup WHERE project_id = $1 AND consumer = $2',
      [pid, durable(pid)],
    );
    expect(inbox).toHaveLength(1); // the effect of message 1 committed, its ack never happened
    await new Promise((r) => setTimeout(r, 1200)); // ack wait expires → redelivery
    const c = projection(pid); // restarted consumer, same durable name
    await c.ensure(); // restart path: the durable exists already
    const outcomes = await drain(c);
    expect(outcomes.filter((o) => o === 'duplicate')).toHaveLength(1);
    expect(outcomes.filter((o) => o === 'processed')).toHaveLength(rows - 1);
    expect(await counts(pid)).toEqual(await canonical(pid));
  });
});

describe('G04 chaos: a lease holder process dies mid-task', () => {
  it('the lease expires, the task is retried by another holder; the dead holder stays fenced off', async () => {
    const pid = await project();
    const t = await inScope(pool, ALICE, pid, (s) => engine.createTask(s, newTask('crashy')));
    await asSystem(pool, pid, (s) => engine.tick(s));
    const dead = await createAgent(api.db, 'dies');
    await inScope(pool, dead, pid, async () => undefined); // enrolls the test worker for this project (WP-05)
    const child = await runChild({
      mode: 'lease-then-die',
      organizationId: ACME,
      projectId: pid,
      agentId: dead,
      workerSessionId: testWorkerOf(dead)!.sessionId,
    });
    expect(child.signal, child.err).toBe('SIGKILL');
    const lost = JSON.parse(child.out.trim()) as Lease;
    expect(lost.taskId).toBe(t.id);
    expect(await inScope(pool, ALICE, pid, async (s) => (await requireTask(s, t.id)).state)).toBe(
      'RUNNING',
    );

    await new Promise((r) => setTimeout(r, 1300));
    const r = await asSystem(pool, pid, (s) => engine.tick(s));
    expect(r.expiredLeases).toBe(1);
    await new Promise((r2) => setTimeout(r2, 20)); // backoff (test policy: ≤ 5 ms)
    const next = await createAgent(api.db, 'survivor');
    const lease = (await inScope(pool, next, pid, (s) =>
      engine.acquire(s, { ttlSeconds: 60, taskId: t.id }),
    ))!;
    expect(lease.taskId).toBe(t.id);
    expect(BigInt(lease.fencingToken)).toBeGreaterThan(BigInt(lost.fencingToken));
    const old = await inScope(pool, dead, pid, (s) =>
      checkLease(s.q, ACME, pid, dead, lost, { lock: false }),
    );
    expect(old.status).toBe('stale');
    await executeWithOutput(api, engine, next, pid, lease);
    // WP-08: completion only through independent verification (in-process reviewers, never the executors)
    const reviewers = [
      await createAgent(api.db, 'blind'),
      await createAgent(api.db, 'adversarial'),
    ];
    expect(await driveVerification(api, engine, pid, t.id, reviewers)).toBe('COMPLETED');
    const done = await inScope(pool, ALICE, pid, (s) => requireTask(s, t.id));
    expect(done.state).toBe('COMPLETED');
    expect(done.attempt_count).toBe(2);
    const attempts = await adminQuery<{ status: string }>(
      api.db,
      'SELECT status FROM jinxed.task_attempts WHERE task_id = $1 ORDER BY attempt_no',
      [t.id],
    );
    expect(attempts.map((a) => a.status)).toEqual(['LOST', 'SUCCEEDED']);
  });
});
