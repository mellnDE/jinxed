import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { GatewayError } from '@jinxed/worker-runtime';
import {
  createTask,
  createWorkerTestEnv,
  issueToken,
  projectWithBudget,
  startWorker,
  taskRow,
  tick,
  type WorkerTestEnv,
} from '../support/worker';

// WP-09 review round 2, m5: an e2e attempt went LOST because /leases/start answered 500 — Postgres had aborted it with
// a deadlock (40P01, "while locking tuple … in relation tasks"; both sides waiting in SELECT … FROM tasks FOR UPDATE).
// The lease check locked the task FOR SHARE and the engine then upgraded to FOR UPDATE: any other transaction that held
// a share lock on the same task and upgraded as well closed the cycle. Lease writers (start, heartbeat, report) now
// take FOR UPDATE in the lease check itself; a deadlock / serialization failure that still happens is answered 503
// TRANSIENT_DB_CONFLICT (rolled back) and retried by the worker client instead of abandoning the attempt.

let env: WorkerTestEnv;
beforeAll(async () => {
  env = await createWorkerTestEnv();
}, 120_000);
afterAll(async () => {
  await env?.close();
});

const outcome = async (p: Promise<unknown>) => {
  try {
    await p;
    return 'ok';
  } catch (e) {
    return e instanceof GatewayError ? `${e.status} ${e.code} ${e.reason}` : String(e);
  }
};

async function leased(name: string) {
  const P = await projectWithBudget(env, `WP09 r2 ${name}`);
  const w = await startWorker(env, await issueToken(env, P), { name: `r2-${name}` });
  const id = await createTask(env, P, `fake-scenario:success ${name}`);
  await tick(env);
  const acq = (await w.client.acquire(30, P))!;
  expect(acq.lease.taskId).toBe(id);
  return { w, id, acq };
}

describe('m5: lease writes never deadlock against another share-then-update transaction on the task', () => {
  it('a concurrent transaction holding FOR SHARE on the task and upgrading does not deadlock /leases/start', async () => {
    const { w, id, acq } = await leased('lock-order-start');
    const other = new pg.Client({ connectionString: env.api.db.adminUrl });
    await other.connect();
    try {
      await other.query('BEGIN');
      await other.query('SELECT 1 FROM jinxed.tasks WHERE id = $1 FOR SHARE', [id]);
      const start = outcome(w.client.start(acq.lease));
      await new Promise((r) => setTimeout(r, 400)); // the start request is now waiting on the task row
      // Before the fix the start transaction held FOR SHARE here too, so this upgrade closed a cycle (40P01).
      const upgrade = await other
        .query('SELECT 1 FROM jinxed.tasks WHERE id = $1 FOR UPDATE', [id])
        .then(() => 'ok')
        .catch((e: { code?: string }) => `pg ${e.code}`);
      await other.query(upgrade === 'ok' ? 'COMMIT' : 'ROLLBACK');
      expect(upgrade).toBe('ok');
      expect(await start).toBe('ok');
    } finally {
      await other.end();
    }
    expect((await taskRow(env, id)).state).toBe('RUNNING');
    expect(env.api.logs.filter((l) => l.msg === 'db.transient_conflict')).toEqual([]);
    expect(env.api.logs.filter((l) => l.level === 'error')).toEqual([]);
  }, 60_000);

  it('round 3 (m-a): /leases/report against a share-then-update transaction and concurrent reports/heartbeats', async () => {
    const { w, id, acq } = await leased('lock-order-report');
    await w.client.start(acq.lease);
    const failed = {
      lease: acq.lease,
      outcome: 'failed' as const,
      failureKind: 'POLICY_DENIED' as const,
      detail: 'lock-order report',
      usage: null,
    };
    const before = env.api.logs.length;
    const other = new pg.Client({ connectionString: env.api.db.adminUrl });
    await other.connect();
    try {
      await other.query('BEGIN');
      await other.query('SELECT 1 FROM jinxed.tasks WHERE id = $1 FOR SHARE', [id]);
      // two reports and two heartbeats of the same holder race each other behind the outside share lock
      const racing = [
        outcome(w.client.report(failed)),
        outcome(w.client.report(failed)),
        outcome(w.client.leaseHeartbeat(acq.lease, 30)),
        outcome(w.client.leaseHeartbeat(acq.lease, 30)),
      ];
      await new Promise((r) => setTimeout(r, 400));
      const upgrade = await other
        .query('SELECT 1 FROM jinxed.tasks WHERE id = $1 FOR UPDATE', [id])
        .then(() => 'ok')
        .catch((e: { code?: string }) => `pg ${e.code}`);
      await other.query(upgrade === 'ok' ? 'COMMIT' : 'ROLLBACK');
      expect(upgrade).toBe('ok');
      const results = await Promise.all(racing);
      // the first report applies; the losers see the lease gone (409/404 — a refused write, never a server error)
      expect(results.filter((r) => /^5\d\d/.test(r) || !/^(ok|409 |404 )/.test(r))).toEqual([]);
      expect(results.slice(0, 2)).toContain('ok');
    } finally {
      await other.end();
    }
    expect((await taskRow(env, id)).state).not.toBe('RUNNING');
    const logs = env.api.logs.slice(before);
    expect(logs.filter((l) => l.msg === 'db.transient_conflict')).toEqual([]);
    expect(logs.filter((l) => l.level === 'error')).toEqual([]);
  }, 60_000);

  it('a deadlock victim is answered 503 TRANSIENT_DB_CONFLICT, rolled back, and the worker client retries it', async () => {
    const { w, id, acq } = await leased('lock-order-retry');
    await w.client.start(acq.lease);
    // Force a real 40P01 with the heartbeat as one side: an outside transaction locks the attempt row, the heartbeat
    // locks the task and then needs the attempt row; the outside transaction then asks for the task row.
    const other = new pg.Client({ connectionString: env.api.db.adminUrl });
    await other.connect();
    try {
      await other.query('BEGIN');
      await other.query("SET LOCAL deadlock_timeout = '5s'"); // the heartbeat side detects the cycle first
      await other.query('SELECT 1 FROM jinxed.task_attempts WHERE id = $1 FOR UPDATE', [
        acq.lease.attemptId,
      ]);
      const beat = outcome(w.client.leaseHeartbeat(acq.lease, 30));
      await new Promise((r) => setTimeout(r, 400));
      const lock = other
        .query('SELECT 1 FROM jinxed.tasks WHERE id = $1 FOR UPDATE', [id])
        .then(() => 'ok')
        .catch((e: { code?: string }) => `pg ${e.code}`);
      expect(await lock).toBe('ok'); // the heartbeat transaction was the victim and rolled back
      await other.query('COMMIT');
      expect(await beat).toBe('ok'); // …and the client's bounded retry succeeded once the row was free
    } finally {
      await other.end();
    }
    const transient = env.api.logs.filter((l) => l.msg === 'db.transient_conflict');
    expect(transient.length).toBeGreaterThanOrEqual(1);
    expect(transient[0]).toMatchObject({ sqlstate: '40P01' });
    expect(env.api.logs.filter((l) => l.level === 'error')).toEqual([]);
  }, 60_000);
});
