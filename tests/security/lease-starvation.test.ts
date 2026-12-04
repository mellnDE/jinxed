import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { SEED, type Queryable } from '@jinxed/persistence';
import { requireTask, type Lease, type TaskRow } from '@jinxed/task-engine';
import { createTestApi, type TestApi } from '../support/api';
import { activeProject, addMember } from '../support/governance';
import {
  ALICE,
  adminQuery,
  asSystem,
  createAgent,
  engine,
  inScope,
  newTask,
  setBudget,
} from '../support/tasks';

// WP-04 review round 2. MAJOR 1: a lease holder must not be able to block lease-taking in its project (repro A:
// ASSIGNED -> RECOVERING -> QUEUED with the attempt still ACTIVE + repeated 59-minute extensions; repro B:
// RUNNING -> VERIFYING without finishing the attempt -> ACTIVE attempt on a COMPLETED task holding a max_parallel slot).
// MINOR 2 (direct DB cancel bypasses settlement) and MINOR 3 (direct FAILED(BUSINESS_ERROR) -> READY). Every exploit is
// replayed as the runtime role jinxed_app (migration 0013).
let api: TestApi;
let pool: pg.Pool;
const ARNO = SEED.users.arno.id; // contributor (task writer) of every project below

beforeAll(async () => {
  api = await createTestApi();
  pool = api.db.appPool;
}, 60_000);
afterAll(async () => {
  await api?.close();
});

const as = <R>(who: string, P: string, fn: (q: Queryable) => Promise<R>) =>
  inScope(pool, who, P, (s) => fn(s.q));
const attempts = (taskId: string) =>
  adminQuery<{ id: string; status: string; failure_kind: string | null; result: unknown }>(
    api.db,
    'SELECT id, status, failure_kind, result FROM jinxed.task_attempts WHERE task_id = $1 ORDER BY attempt_no',
    [taskId],
  );
const activeCount = async (P: string) =>
  Number(
    (
      await adminQuery<{ n: string }>(
        api.db,
        `SELECT count(*) AS n FROM jinxed.task_attempts WHERE project_id = $1 AND status = 'ACTIVE'`,
        [P],
      )
    )[0]!.n,
  );
const setState = (q: Queryable, id: string, state: string, reason: string, extra = '') =>
  q.query(
    `UPDATE jinxed.tasks SET state = $2, version = version + 1, transition_reason = $3 ${extra} WHERE id = $1`,
    [id, state, reason],
  );
const extend = (q: Queryable, attemptId: string, minutes: number) =>
  q.query(
    `UPDATE jinxed.task_attempts SET lease_expires_at = now() + make_interval(mins => $2), version = version + 1
     WHERE id = $1`,
    [attemptId, minutes],
  );

async function project(name: string, maxParallel = 5) {
  const P = await activeProject(api, name);
  await addMember(api, P, 'arno', ['contributor']);
  await setBudget(pool, P, 50_000, { maxParallel });
  return P;
}
async function queued(P: string, title: string, extra: Parameters<typeof newTask>[1] = {}) {
  const t = await inScope(pool, ALICE, P, (s) => engine.createTask(s, newTask(title, extra)));
  await asSystem(pool, P, (s) => engine.tick(s));
  return t;
}
const acquire = (who: string, P: string, taskId?: string) =>
  inScope(pool, who, P, (s) =>
    engine.acquire(s, { ttlSeconds: 300, ...(taskId ? { taskId } : {}) }),
  );

describe('MAJOR 1 repro A: a holder cannot keep its attempt alive on a task it moved out of ASSIGNED/RUNNING', () => {
  let P: string;
  let holder: string;
  let other: string;
  let top: TaskRow;
  let low: TaskRow;
  let lease: Lease;

  beforeAll(async () => {
    P = await project('Starvation A');
    holder = await createAgent(api.db, 'starver');
    other = await createAgent(api.db, 'victim');
    top = await queued(P, 'top', { priority: 90 });
    low = await queued(P, 'low', { priority: 10 });
    lease = (await acquire(holder, P, top.id))!;
  }, 60_000);

  it('ASSIGNED -> RECOVERING ends the attempt in the same statement; later requeue and extensions are refused', async () => {
    await as(holder, P, (q) => setState(q, top.id, 'RECOVERING', 'SELF_RECOVER'));
    expect((await attempts(top.id)).map((a) => a.status)).toEqual(['FAILED']);
    // the requeue edge exists only in the transaction that ended the attempt (the engine's failure report)
    await expect(
      as(holder, P, (q) => setState(q, top.id, 'QUEUED', 'SELF_REQUEUE')),
    ).rejects.toMatchObject({ code: '42501' });
    await expect(as(holder, P, (q) => extend(q, lease.attemptId, 59))).rejects.toMatchObject({
      code: 'JX409',
      message: 'attempt is finished',
    });
    await expect(
      inScope(pool, holder, P, (s) => engine.heartbeat(s, lease, 60)),
    ).rejects.toMatchObject({ code: 'CONFLICT' });
  });

  it('even within one transaction (requeue + extensions) nobody else is blocked: other agents still get leases', async () => {
    // the scheduler re-queues the recovered task; the old holder claims it again and replays the whole exploit
    await asSystem(pool, P, (s) => engine.tick(s));
    const again = (await acquire(holder, P, top.id))!;
    expect(again.attemptNo).toBe(2);
    await expect(
      as(holder, P, async (q) => {
        await setState(q, top.id, 'RECOVERING', 'SELF_RECOVER');
        await setState(q, top.id, 'QUEUED', 'SELF_REQUEUE'); // allowed: its attempt ended in this transaction
        await extend(q, again.attemptId, 59);
      }),
    ).rejects.toMatchObject({ code: 'JX409', message: 'attempt is finished' });
    await as(holder, P, async (q) => {
      await setState(q, top.id, 'RECOVERING', 'SELF_RECOVER');
      await setState(q, top.id, 'QUEUED', 'SELF_REQUEUE');
    });
    expect((await attempts(top.id)).map((a) => a.status)).toEqual(['FAILED', 'FAILED']);
    expect(await activeCount(P)).toBe(0);
    // the top-priority task is claimable again by ANOTHER agent (no 23505 on task_attempts_one_active)
    const l = (await acquire(other, P))!;
    expect(l.taskId).toBe(top.id);
    const l2 = (await acquire(other, P))!;
    expect(l2.taskId).toBe(low.id);
  });

  it('the total lease lifetime is capped by the task timeout (not only each extension)', async () => {
    const P2 = await project('Starvation A lifetime');
    const t = await queued(P2, 'short', { timeoutSeconds: 600 });
    const l = (await acquire(holder, P2, t.id))!;
    await inScope(pool, holder, P2, (s) => engine.start(s, l));
    await as(holder, P2, (q) => extend(q, l.attemptId, 9)); // within attempt start + 600 s
    await expect(as(holder, P2, (q) => extend(q, l.attemptId, 59))).rejects.toMatchObject({
      code: 'JX409',
      message: 'lease lifetime exceeds the task timeout or deadline',
    });
  });

  it('a holder cannot end its own unfenced attempt while the task keeps running (no ownerless RUNNING task)', async () => {
    const P3 = await project('Starvation A self-close');
    const t = await queued(P3, 'self-close');
    const l = (await acquire(holder, P3, t.id))!;
    await inScope(pool, holder, P3, (s) => engine.start(s, l));
    await expect(
      as(holder, P3, (q) =>
        q.query(
          `UPDATE jinxed.task_attempts SET status = 'FAILED', finished_at = now(), version = version + 1 WHERE id = $1`,
          [l.attemptId],
        ),
      ),
    ).rejects.toMatchObject({
      code: 'JX409',
      message: 'an unfenced attempt ends only with its task transition',
    });
  });
});

describe('MAJOR 1 repro B: RUNNING -> VERIFYING without finishing the attempt frees the max_parallel slot', () => {
  it('the attempt ends SUCCEEDED with the result; the verifying task holds no slot; the next task is leased', async () => {
    const P = await project('Starvation B', 1);
    const holder = await createAgent(api.db, 'verifier');
    const other = await createAgent(api.db, 'next');
    const a = await queued(P, 'first', { priority: 90 });
    const b = await queued(P, 'second', { priority: 10 });
    const l = (await acquire(holder, P, a.id))!;
    await inScope(pool, holder, P, (s) => engine.start(s, l));
    expect(await acquire(other, P)).toBeNull(); // max_parallel = 1 is occupied
    await as(holder, P, (q) =>
      setState(
        q,
        a.id,
        'VERIFYING',
        'RESULT_REPORTED',
        `, result = '{"output":{},"criteria":[true,true]}'::jsonb`,
      ),
    );
    const [att] = await attempts(a.id);
    expect(att).toMatchObject({ status: 'SUCCEEDED', failure_kind: null });
    expect(att!.result).toEqual({ output: {}, criteria: [true, true] });
    await asSystem(pool, P, (s) => engine.tick(s));
    // WP-08: the self-report never completes the task (it awaits independent verification) — but the VERIFYING task
    // holds no max_parallel slot
    expect((await inScope(pool, ALICE, P, (s) => requireTask(s, a.id))).state).toBe('VERIFYING');
    expect(await activeCount(P)).toBe(0);
    expect((await acquire(other, P))?.taskId).toBe(b.id);
  });
});

describe('MAJOR 1: legacy orphaned ACTIVE attempts are skipped by lease_acquire and cleaned up by the tick', () => {
  it('an ACTIVE attempt on a QUEUED task neither jams acquisition (no 23505) nor survives the tick', async () => {
    const P = await project('Starvation orphan', 1);
    const holder = await createAgent(api.db, 'orphaner');
    const other = await createAgent(api.db, 'claimer');
    const t = await queued(P, 'orphaned', { priority: 90 });
    const u = await queued(P, 'innocent', { priority: 10 });
    expect((await acquire(holder, P, t.id))?.taskId).toBe(t.id);
    // fabricate pre-0013 data: the task back in QUEUED while its attempt stays ACTIVE (triggers disabled, admin only)
    const c = new pg.Client({ connectionString: api.db.adminUrl });
    await c.connect();
    try {
      await c.query('BEGIN');
      await c.query(`SET LOCAL session_replication_role = 'replica'`);
      await c.query(
        `UPDATE jinxed.tasks SET state = 'QUEUED', version = version + 1 WHERE id = $1`,
        [t.id],
      );
      await c.query('COMMIT');
    } finally {
      await c.end();
    }
    expect(await activeCount(P)).toBe(1);
    // max_parallel counts only attempts of ASSIGNED/RUNNING tasks; the orphan's task is skipped
    expect((await acquire(other, P))?.taskId).toBe(u.id);
    const r = await asSystem(pool, P, (s) => engine.tick(s));
    expect(r.orphanedAttempts).toBe(1);
    expect((await attempts(t.id)).map((a) => [a.status, a.failure_kind])).toEqual([
      ['LOST', 'LEASE_LOST'],
    ]);
  });
});

describe('MINOR 2: a direct DB cancel by a contributor settles the subtree', () => {
  it('children are cancelled and fenced, the holder fenced, budgets closed, the funding reservation committed', async () => {
    const P = await project('Direct cancel');
    const holder = await createAgent(api.db, 'cancelled');
    const parent = await inScope(pool, ALICE, P, (s) =>
      engine.createTask(s, newTask('parent', { budget: { tokens: 3000, costMicros: 0 } })),
    );
    const kid = await inScope(pool, ALICE, P, (s) =>
      engine.delegate(
        s,
        parent.id,
        newTask('kid', { budget: { tokens: 400, costMicros: 0 }, required: false }),
      ),
    );
    await asSystem(pool, P, (s) => engine.tick(s));
    const l = (await acquire(holder, P, kid.id))!;
    // no epoch bump, no settle call: the bare UPDATE a contributor can issue
    await as(ARNO, P, (q) => setState(q, parent.id, 'CANCELLED', 'DIRECT_CANCEL'));
    const rows = await adminQuery<{
      id: string;
      state: string;
      lease_epoch: string;
      status: string;
    }>(
      api.db,
      `SELECT t.id, t.state, t.lease_epoch::text, b.status FROM jinxed.tasks t JOIN jinxed.budgets b ON b.id = t.budget_id
       WHERE t.id = ANY($1::uuid[])`,
      [[parent.id, kid.id]],
    );
    const byId = Object.fromEntries(rows.map((r) => [r.id, r]));
    expect(byId[parent.id]).toMatchObject({ state: 'CANCELLED', status: 'CLOSED' });
    expect(byId[kid.id]).toMatchObject({ state: 'CANCELLED', status: 'CLOSED' });
    expect(BigInt(byId[kid.id]!.lease_epoch)).toBeGreaterThan(BigInt(l.fencingToken));
    expect((await attempts(kid.id)).map((a) => a.status)).toEqual(['CANCELLED']);
    const funding = await adminQuery<{ status: string }>(
      api.db,
      `SELECT r.status FROM jinxed.budget_reservations r JOIN jinxed.tasks t ON r.child_budget_id = t.budget_id
       WHERE t.id = $1`,
      [kid.id],
    );
    expect(funding).toEqual([{ status: 'COMMITTED' }]);
  });
});

describe('MINOR 3: the retry rules hold in the database', () => {
  it('a contributor cannot move FAILED(BUSINESS_ERROR) back to READY; the engine refuses it too', async () => {
    const P = await project('Direct retry');
    const holder = await createAgent(api.db, 'failer');
    const t = await queued(P, 'business');
    const l = (await acquire(holder, P, t.id))!;
    await inScope(pool, holder, P, (s) => engine.start(s, l));
    await inScope(pool, holder, P, (s) => engine.reportFailure(s, l, 'BUSINESS_ERROR'));
    const failed = await inScope(pool, ALICE, P, (s) => requireTask(s, t.id));
    expect(failed).toMatchObject({ state: 'FAILED', failure_kind: 'BUSINESS_ERROR' });
    await expect(
      as(ARNO, P, (q) => setState(q, t.id, 'READY', 'DIRECT_RETRY', ', failure_kind = NULL')),
    ).rejects.toMatchObject({ code: 'JX409', message: 'task is not eligible for a retry' });
    await expect(
      inScope(pool, ARNO, P, (s) => engine.retry(s, t.id, failed.version)),
    ).rejects.toMatchObject({ code: 'CONFLICT' });
    expect((await inScope(pool, ALICE, P, (s) => requireTask(s, t.id))).state).toBe('FAILED');
  });
});
