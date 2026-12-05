import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { OutboxRelay, SchedulerLoop } from '@jinxed/communication';
import {
  budgetState,
  commitUsage,
  loadBudget,
  loadRootBudget,
  requireTask,
  reserve,
  setProjectBudget,
  TaskEngine,
  type Lease,
  type TaskRow,
} from '@jinxed/task-engine';
import { createLogger } from '@jinxed/observability';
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
  testBus,
} from '../support/tasks';
import { driveVerification, driveVerificationAll, uploadOutput } from '../support/verification';

// WP-04 review round 1: BLOCKER 1 (root budget overspent through an optional child), MINOR 3 (cost limit), MINOR 4
// (concurrent ticks), MINOR 5 (FAILED/TIMED_OUT settle their budget), MAJOR 2c resilience (one bad task never blocks
// the tick) — on the real Postgres with migration 0012.
let api: TestApi;
let pool: pg.Pool;
let agent: string;
let agent2: string;
/** WP-08: independent in-process reviewers (completion needs an accepted verification run). */
let reviewers: string[];
beforeAll(async () => {
  api = await createTestApi();
  pool = api.db.appPool;
  agent = await createAgent(api.db, 'settle');
  agent2 = await createAgent(api.db, 'settle2');
  // WP-08 review round 1: verification work about a CHILD shows the parent's plan, so a reviewer of a child is never
  // the blind / adversarial reviewer of its parent — nested subjects need a third independent reviewer
  reviewers = [
    await createAgent(api.db, 'blind'),
    await createAgent(api.db, 'adversarial'),
    await createAgent(api.db, 'reviewer-3'),
  ];
}, 60_000);
/** Reports success with one real output artifact of the attempt (the evidence an adversarial reviewer can cite). */
const succeed = async (pid: string, who: string, l: Lease) => {
  const ref = await uploadOutput(api, who, pid, l);
  return inScope(pool, who, pid, (s) =>
    engine.reportSuccess(s, l, { output: { artifacts: [ref] }, criteria: [true, true] }),
  );
};
afterAll(async () => {
  await api?.close();
});

let n = 0;
async function project(tokens: number, costMicros = 0, quotas = {}) {
  const pid = await activeProject(api, `Settle ${++n}`);
  await inScope(pool, ALICE, pid, (s) =>
    setProjectBudget(s, { limit: { tokens, costMicros }, quotas }, null),
  );
  return pid;
}
const tick = (pid: string) => asSystem(pool, pid, (s) => engine.tick(s));
const task = (pid: string, id: string) => inScope(pool, ALICE, pid, (s) => requireTask(s, id));
const budget = (pid: string, id: string) =>
  inScope(pool, ALICE, pid, (s) => loadBudget(s.q, ACME, pid, id));
const root = async (pid: string) =>
  (
    await adminQuery<{ limit_tokens: string; reserved_tokens: string; consumed_tokens: string }>(
      api.db,
      `SELECT limit_tokens, reserved_tokens, consumed_tokens FROM jinxed.budgets
       WHERE project_id = $1 AND parent_budget_id IS NULL`,
      [pid],
    )
  ).map((r) => ({
    limit: Number(r.limit_tokens),
    reserved: Number(r.reserved_tokens),
    consumed: Number(r.consumed_tokens),
  }))[0]!;
const lease = async (pid: string, who: string, taskId: string, ttl = 60): Promise<Lease> => {
  const l = await inScope(pool, who, pid, (s) => engine.acquire(s, { ttlSeconds: ttl, taskId }));
  expect(l, 'lease').not.toBeNull();
  await inScope(pool, who, pid, (s) => engine.start(s, l!));
  return l!;
};
/** The holder spends `tokens` (cost) through a USAGE reservation on its task budget (as the broker does). */
const spend = (pid: string, who: string, l: Lease, t: TaskRow, tokens: number, costMicros = 0) =>
  inScope(pool, who, pid, async (s) => {
    const r = await reserve(s, {
      budgetId: t.budget_id,
      amount: { tokens, costMicros },
      taskId: t.id,
      attemptId: l.attemptId,
    });
    return commitUsage(
      s,
      r,
      { tokens, costMicros },
      { source: 'fake', taskId: t.id, attemptId: l.attemptId },
    );
  });
const openReservationsUnderClosed = (pid: string) =>
  adminQuery(
    api.db,
    `SELECT r.id FROM jinxed.budget_reservations r JOIN jinxed.budgets b ON b.id = r.budget_id
     WHERE r.project_id = $1 AND r.status = 'RESERVED' AND b.status = 'CLOSED'`,
    [pid],
  );
const openChildrenUnderClosed = (pid: string) =>
  adminQuery(
    api.db,
    `SELECT c.id FROM jinxed.budgets c JOIN jinxed.budgets p ON p.id = c.parent_budget_id
     WHERE c.project_id = $1 AND c.status <> 'CLOSED' AND p.status = 'CLOSED'`,
    [pid],
  );

describe('BLOCKER 1: completing a parent settles its optional children before its budget closes', () => {
  it('exact repro: root 1000, parent 600, optional child 500 — the child cannot keep an open 500 budget', async () => {
    const pid = await project(1000);
    const parent = await inScope(pool, ALICE, pid, (s) =>
      engine.createTask(s, newTask('parent', { budget: { tokens: 600, costMicros: 0 } })),
    );
    const child = await inScope(pool, ALICE, pid, (s) =>
      engine.delegate(
        s,
        parent.id,
        newTask('optional child', { budget: { tokens: 500, costMicros: 0 }, required: false }),
      ),
    );
    expect(child.required).toBe(false);
    await tick(pid); // both QUEUED
    // the child is RUNNING and holds an open USAGE reservation of 200 when the parent completes
    const cl = await lease(pid, agent2, child.id);
    const childOpen = await inScope(pool, agent2, pid, (s) =>
      reserve(s, {
        budgetId: child.budget_id,
        amount: { tokens: 200, costMicros: 0 },
        taskId: child.id,
        attemptId: cl.attemptId,
      }),
    );
    // the parent runs, spends 100 and succeeds; independent verification accepts it and the tick completes it (the
    // review tasks get small budgets from the root's free 400 and return them unspent)
    const pl = await lease(pid, agent, parent.id);
    await spend(pid, agent, pl, parent, 100);
    await succeed(pid, agent, pl);
    expect(
      await driveVerification(api, engine, pid, parent.id, reviewers, { reviewBudgetTokens: 100 }),
    ).toBe('COMPLETED');
    // the optional child was cancelled and fenced, its reservation released, its budget closed …
    const c = await task(pid, child.id);
    expect(c.state).toBe('CANCELLED');
    expect(BigInt(c.lease_epoch)).toBeGreaterThan(BigInt(cl.fencingToken));
    expect((await budget(pid, child.budget_id))!.status).toBe('CLOSED');
    expect((await budget(pid, parent.budget_id))!.status).toBe('CLOSED');
    const [res] = await adminQuery<{ status: string }>(
      api.db,
      'SELECT status FROM jinxed.budget_reservations WHERE id = $1',
      [childOpen.id],
    );
    expect(res!.status).toBe('RELEASED');
    // … so the child can no longer charge anything: its lease is stale and its budget is closed
    await expect(
      inScope(pool, agent2, pid, (s) =>
        commitUsage(s, childOpen, { tokens: 500, costMicros: 0 }, { source: 'fake' }),
      ),
    ).rejects.toMatchObject({ code: 'CONFLICT' });
    await expect(
      inScope(pool, agent2, pid, (s) =>
        reserve(s, {
          budgetId: child.budget_id,
          amount: { tokens: 500, costMicros: 0 },
          taskId: child.id,
          attemptId: cl.attemptId,
        }),
      ),
    ).rejects.toMatchObject({ code: '42501' }); // no valid lease → the reservation policy refuses
    await expect(
      asSystem(pool, pid, (s) =>
        reserve(s, { budgetId: child.budget_id, amount: { tokens: 1, costMicros: 0 } }),
      ),
    ).rejects.toMatchObject({ code: 'BUDGET_EXCEEDED' }); // even the system: the budget is CLOSED
    // the root is charged exactly what was spent; a new root task can reserve the true remainder, not more
    expect(await root(pid)).toEqual({ limit: 1000, reserved: 0, consumed: 100 });
    await expect(
      inScope(pool, ALICE, pid, (s) =>
        engine.createTask(s, newTask('too big', { budget: { tokens: 901, costMicros: 0 } })),
      ),
    ).rejects.toMatchObject({ code: 'BUDGET_EXCEEDED' });
    await inScope(pool, ALICE, pid, (s) =>
      engine.createTask(s, newTask('fits', { budget: { tokens: 900, costMicros: 0 } })),
    );
    const after = await root(pid);
    expect(after.reserved + after.consumed).toBeLessThanOrEqual(after.limit);
    expect(await openReservationsUnderClosed(pid)).toEqual([]);
    expect(await openChildrenUnderClosed(pid)).toEqual([]);
  });

  it('DB invariants hold even on the definer path: no close with open reservations/children, no early funding settle', async () => {
    const pid = await project(1000);
    const parent = await inScope(pool, ALICE, pid, (s) =>
      engine.createTask(s, newTask('p', { budget: { tokens: 600, costMicros: 0 } })),
    );
    const child = await inScope(pool, ALICE, pid, (s) =>
      engine.delegate(
        s,
        parent.id,
        newTask('c', { budget: { tokens: 500, costMicros: 0 }, required: false }),
      ),
    );
    // As jinxed_definer (the role the settlement runs as) with the project scope: the guards still refuse.
    const asDefiner = async (sql: string, params: unknown[]) => {
      const c = new pg.Client({ connectionString: api.db.adminUrl });
      await c.connect();
      try {
        await c.query('BEGIN');
        await c.query(
          `SELECT set_config('jinxed.principal_id', $1, true), set_config('jinxed.org_id', $2, true),
                  set_config('jinxed.project_ids', $3, true)`,
          [ALICE, ACME, pid],
        );
        await c.query('SET LOCAL ROLE jinxed_definer');
        return await c.query(sql, params);
      } finally {
        await c.query('ROLLBACK').catch(() => undefined);
        await c.end();
      }
    };
    // the parent budget has an open funding reservation (the child) → cannot close
    await expect(
      asDefiner(`UPDATE jinxed.budgets SET status = 'CLOSED' WHERE id = $1`, [parent.budget_id]),
    ).rejects.toMatchObject({ code: 'JX409' });
    // the child's funding reservation cannot be released or committed while the child budget is open
    for (const st of [
      "status = 'RELEASED'",
      "status = 'COMMITTED', actual_tokens = 0, actual_cost_micros = 0, usage_known = true",
    ]) {
      await expect(
        asDefiner(
          `UPDATE jinxed.budget_reservations SET ${st}, version = version + 1 WHERE child_budget_id = $1`,
          [child.budget_id],
        ),
      ).rejects.toMatchObject({ code: 'JX409' });
    }
    // the child's own budget cannot close while its task is unsettled
    await expect(
      asDefiner(`UPDATE jinxed.budgets SET status = 'CLOSED' WHERE id = $1`, [child.budget_id]),
    ).rejects.toMatchObject({ code: 'JX409' });
  });

  it('property: across random trees, spends, completions, failures and cancels the root never over-commits', async () => {
    // Deterministic pseudo-random sequence (LCG) so a failure is reproducible.
    let seed = 0x5eed1234;
    const rnd = (k: number) => {
      seed = (seed * 1103515245 + 12345) & 0x7fffffff;
      return seed % k;
    };
    // Round 2 (MINOR 6): spends must actually happen, otherwise the per-step bound holds by construction.
    let roundsWithSpend = 0;
    const ROUNDS = 4;
    for (let round = 0; round < ROUNDS; round++) {
      const limit = 2000 + rnd(3000);
      const pid = await project(limit, 0, { maxParallel: 8, maxSubtasks: 8 });
      const tasks: TaskRow[] = [];
      const leases = new Map<string, Lease>();
      const refresh = async () => {
        for (let i = 0; i < tasks.length; i++) tasks[i] = await task(pid, tasks[i]!.id);
      };
      for (let step = 0; step < 24; step++) {
        await refresh();
        const op = rnd(7);
        const pick = tasks.length ? tasks[rnd(tasks.length)]! : null;
        try {
          if (op === 0 || !pick) {
            tasks.push(
              await inScope(pool, ALICE, pid, (s) =>
                engine.createTask(
                  s,
                  newTask(`r${step}`, { budget: { tokens: 200 + rnd(900), costMicros: 0 } }),
                ),
              ),
            );
          } else if (op === 1) {
            tasks.push(
              await inScope(pool, ALICE, pid, (s) =>
                engine.delegate(
                  s,
                  pick.id,
                  newTask(`d${step}`, {
                    budget: { tokens: 50 + rnd(400), costMicros: 0 },
                    required: rnd(2) === 0,
                  }),
                ),
              ),
            );
          } else if (op === 2) {
            await tick(pid);
            const l = await inScope(pool, agent, pid, (s) => engine.acquire(s, { ttlSeconds: 60 }));
            if (l) {
              const started = await inScope(pool, agent, pid, (s) => engine.start(s, l));
              leases.set(l.taskId, l);
              await spend(pid, agent, l, started, 1 + rnd(100));
            }
          } else if (op === 3) {
            // spend on a RANDOM RUNNING leased task (not only when the random pick happens to be one)
            const running = tasks.filter((t) => leases.has(t.id) && t.state === 'RUNNING');
            const t = running.length ? running[rnd(running.length)]! : null;
            if (t) await spend(pid, agent, leases.get(t.id)!, t, 1 + rnd(150));
          } else if (op === 4 && leases.has(pick.id) && pick.state === 'RUNNING') {
            await inScope(pool, agent, pid, (s) =>
              engine.reportSuccess(s, leases.get(pick.id)!, { output: {}, criteria: [true, true] }),
            );
            await tick(pid);
          } else if (op === 5 && leases.has(pick.id) && pick.state === 'RUNNING') {
            await inScope(pool, agent, pid, (s) =>
              engine.reportFailure(s, leases.get(pick.id)!, 'BUSINESS_ERROR'),
            );
          } else if (op === 6) {
            await inScope(pool, ALICE, pid, (s) => engine.cancel(s, pick.id, null));
          }
        } catch (err) {
          // refusals are fine (budget exceeded, quota, settled task, …); invariants are what matter
          expect((err as { code?: string }).code, String(err)).toMatch(
            /^(BUDGET_EXCEEDED|CONFLICT|FORBIDDEN|VALIDATION_ERROR|NOT_FOUND)$/,
          );
        }
        const r = await root(pid);
        expect(r.reserved + r.consumed).toBeLessThanOrEqual(r.limit);
        expect(await openReservationsUnderClosed(pid)).toEqual([]);
        expect(await openChildrenUnderClosed(pid)).toEqual([]);
        // every open task budget is still funded by a RESERVED reservation on its parent (exposure counted)
        expect(
          await adminQuery(
            api.db,
            `SELECT b.id FROM jinxed.budgets b WHERE b.project_id = $1 AND b.parent_budget_id IS NOT NULL
               AND b.status <> 'CLOSED' AND NOT EXISTS (SELECT 1 FROM jinxed.budget_reservations r
                 WHERE r.child_budget_id = b.id AND r.status = 'RESERVED')`,
            [pid],
          ),
        ).toEqual([]);
      }
      // Settle everything: the root's consumption equals exactly what the leaves spent; nothing stays reserved.
      for (const t of tasks.filter((x) => x.depth === 0)) {
        await inScope(pool, ALICE, pid, (s) => engine.cancel(s, t.id, null)).catch(() => undefined);
      }
      const r = await root(pid);
      const [spent] = await adminQuery<{ n: string }>(
        api.db,
        `SELECT COALESCE(sum(actual_tokens), 0)::text AS n FROM jinxed.budget_reservations
         WHERE project_id = $1 AND kind = 'USAGE' AND status = 'COMMITTED'`,
        [pid],
      );
      expect(r.reserved).toBe(0);
      expect(r.consumed).toBe(Number(spent!.n));
      expect(r.consumed).toBeLessThanOrEqual(r.limit);
      if (Number(spent!.n) > 0) roundsWithSpend++;
    }
    expect(roundsWithSpend).toBeGreaterThanOrEqual(ROUNDS - 1);
  }, 120_000);
});

describe('MINOR 5: FAILED and TIMED_OUT settle the task budget (and a retry is funded afresh)', () => {
  it('a FAILED task closes its budget, cancels its children and charges the root only what was spent', async () => {
    const pid = await project(5000);
    const t = await inScope(pool, ALICE, pid, (s) =>
      engine.createTask(s, newTask('fails', { budget: { tokens: 1000, costMicros: 0 } })),
    );
    const c = await inScope(pool, ALICE, pid, (s) =>
      engine.delegate(s, t.id, newTask('kid', { budget: { tokens: 300, costMicros: 0 } })),
    );
    await tick(pid);
    const l = await lease(pid, agent, t.id);
    await spend(pid, agent, l, t, 40);
    const out = await inScope(pool, agent, pid, (s) =>
      engine.reportFailure(s, l, 'BUSINESS_ERROR'),
    );
    expect(out).toMatchObject({ status: 'applied', task: { state: 'FAILED' } });
    expect((await budget(pid, t.budget_id))!.status).toBe('CLOSED');
    expect((await task(pid, c.id)).state).toBe('CANCELLED');
    expect((await budget(pid, c.budget_id))!.status).toBe('CLOSED');
    expect(await root(pid)).toEqual({ limit: 5000, reserved: 0, consumed: 40 });
  });

  it('a TIMED_OUT task closes its budget; a retry after the deadline is refused and reserves nothing', async () => {
    const pid = await project(1500);
    const t = await inScope(pool, ALICE, pid, (s) =>
      engine.createTask(
        s,
        newTask('late', { budget: { tokens: 1000, costMicros: 0 }, timeoutSeconds: 1 }),
      ),
    );
    await tick(pid);
    const l = await lease(pid, agent, t.id);
    await spend(pid, agent, l, t, 30);
    await new Promise((r) => setTimeout(r, 1200));
    expect((await tick(pid)).timedOut).toBe(1);
    const late = await task(pid, t.id);
    expect(late.state).toBe('TIMED_OUT');
    expect((await budget(pid, t.budget_id))!.status).toBe('CLOSED');
    expect(await root(pid)).toEqual({ limit: 1500, reserved: 0, consumed: 30 });
    // the deadline has passed, so the retry is refused (fail closed) and nothing is reserved
    await expect(
      inScope(pool, ALICE, pid, (s) => engine.retry(s, t.id, late.version)),
    ).rejects.toMatchObject({ details: { reason: 'DEADLINE_PASSED' } });
    expect((await root(pid)).reserved).toBe(0);
  });

  it('a FAILED (retryable) task is retried with a fresh budget; BUDGET_EXCEEDED when the parent cannot cover it', async () => {
    const pid = await project(1500);
    const t = await inScope(pool, ALICE, pid, (s) =>
      engine.createTask(s, newTask('retry me', { budget: { tokens: 1000, costMicros: 0 } })),
    );
    await tick(pid);
    const l = await lease(pid, agent, t.id);
    await spend(pid, agent, l, t, 600);
    // INTERNAL is not auto-retried but manually retryable
    await inScope(pool, agent, pid, (s) => engine.reportFailure(s, l, 'INTERNAL'));
    const failed = await task(pid, t.id);
    expect(failed.state).toBe('FAILED');
    expect(await root(pid)).toEqual({ limit: 1500, reserved: 0, consumed: 600 });
    // 1500 - 600 = 900 < 1000: the fresh budget does not fit → refused, task unchanged
    await expect(
      inScope(pool, ALICE, pid, (s) => engine.retry(s, t.id, failed.version)),
    ).rejects.toMatchObject({ code: 'BUDGET_EXCEEDED' });
    expect((await task(pid, t.id)).state).toBe('FAILED');
    // the owner raises the limit; the retry now gets a NEW open budget, the old one stays closed
    await inScope(pool, ALICE, pid, async (s) => {
      const rb = await loadRootBudget(s.q, ACME, pid);
      await setProjectBudget(s, { limit: { tokens: 3000, costMicros: 0 } }, rb!.version);
    });
    const retried = await inScope(pool, ALICE, pid, (s) => engine.retry(s, t.id, failed.version));
    expect(retried.state).toBe('READY');
    expect(retried.budget_id).not.toBe(t.budget_id);
    expect((await budget(pid, retried.budget_id))!.status).toBe('OPEN');
    expect((await budget(pid, t.budget_id))!.status).toBe('CLOSED');
    expect(await root(pid)).toEqual({ limit: 3000, reserved: 1000, consumed: 600 });
    // a writer cannot swap a task's budget outside the retry rule (DB guard)
    const other = await inScope(pool, ALICE, pid, (s) =>
      engine.createTask(s, newTask('other', { budget: { tokens: 10, costMicros: 0 } })),
    );
    await expect(
      inScope(pool, ALICE, pid, (s) =>
        s.q.query(
          `UPDATE jinxed.tasks SET budget_id = $2, version = version + 1, state = 'CANCELLED',
             transition_reason = 'CANCELLED_BY_REQUEST' WHERE id = $1`,
          [other.id, retried.budget_id],
        ),
      ),
    ).rejects.toMatchObject({ code: 'JX409' });
  });
});

describe('MINOR 3: the cost limit counts like the token limit (acquire + policy budget state)', () => {
  it('a task budget with tokens left but no cost left is "exceeded" and is not leased; the tick fails it', async () => {
    const pid = await project(10_000, 1000);
    const t = await inScope(pool, ALICE, pid, (s) =>
      engine.createTask(s, newTask('costly', { budget: { tokens: 1000, costMicros: 200 } })),
    );
    await tick(pid);
    const l = await lease(pid, agent, t.id);
    await spend(pid, agent, l, t, 10, 200); // all of the cost, 1% of the tokens
    expect(await inScope(pool, agent, pid, (s) => budgetState(s.q, ACME, pid, t.id))).toBe(
      'exceeded',
    );
    // TRANSIENT → automatically re-queued, but the budget cannot fund another attempt
    await inScope(pool, agent, pid, (s) => engine.reportFailure(s, l, 'TRANSIENT'));
    expect((await task(pid, t.id)).state).toBe('QUEUED');
    await new Promise((r) => setTimeout(r, 20));
    expect(
      await inScope(pool, agent, pid, (s) => engine.acquire(s, { ttlSeconds: 60, taskId: t.id })),
    ).toBeNull();
    const r = await tick(pid);
    expect(r.budgetFailed).toBe(1);
    const failed = await task(pid, t.id);
    expect(failed).toMatchObject({ state: 'FAILED', failure_kind: 'BUDGET_EXCEEDED' });
    // a zero cost limit means "zero-cost calls only": still within while tokens remain
    const pz = await project(10_000, 0);
    const tz = await inScope(pool, ALICE, pz, (s) =>
      engine.createTask(s, newTask('free', { budget: { tokens: 100, costMicros: 0 } })),
    );
    expect(await inScope(pool, ALICE, pz, (s) => budgetState(s.q, ACME, pz, tz.id))).toBe('within');
  });
});

describe('MINOR 4 + MAJOR 2c: concurrent ticks and a poisoned task never break the tick', () => {
  it('two scheduler ticks on the same project at once: every task processed exactly once, no errors', async () => {
    const pid = await project(100_000, 0, { maxParallel: 16 });
    const ids: string[] = [];
    for (let i = 0; i < 8; i++) {
      ids.push((await inScope(pool, ALICE, pid, (s) => engine.createTask(s, newTask(`c${i}`)))).id);
    }
    const exp: string[] = [];
    for (let i = 0; i < 2; i++) {
      exp.push((await inScope(pool, ALICE, pid, (s) => engine.createTask(s, newTask(`e${i}`)))).id);
    }
    await tick(pid); // all QUEUED
    // 2 leases that will expire (step 1), 8 accepted results (step 4), then 4 READY tasks (step 3)
    for (const id of ids) await succeed(pid, agent, await lease(pid, agent, id));
    // WP-08: all 8 are independently verified to ACCEPTED (lockstep), completion is the tick's job
    expect(
      await driveVerificationAll(api, engine, pid, ids, reviewers, {
        until: (st) => st === 'ACCEPTED',
      }),
    ).toEqual(ids.map(() => 'ACCEPTED'));
    const accepted = await adminQuery<{ n: number }>(
      api.db,
      `SELECT count(*)::int AS n FROM jinxed.tasks WHERE project_id = $1 AND state = 'ACCEPTED'`,
      [pid],
    );
    for (const id of exp) await lease(pid, agent2, id, 1);
    for (let i = 0; i < 4; i++) {
      await inScope(pool, ALICE, pid, (s) => engine.createTask(s, newTask(`r${i}`)));
    }
    await new Promise((r) => setTimeout(r, 1200));
    const [a, b] = await Promise.all([tick(pid), tick(pid)]);
    expect(a.skipped + b.skipped).toBe(0);
    // the 8 subjects + their accepted verification tasks, each exactly once
    expect(a.completed + b.completed).toBe(accepted[0]!.n);
    expect(a.expiredLeases + b.expiredLeases).toBe(2);
    expect(a.promoted + b.promoted).toBe(4);
    for (const id of ids) expect((await task(pid, id)).state).toBe('COMPLETED');
    const dup = await adminQuery(
      api.db,
      `SELECT task_id, to_state FROM jinxed.task_transitions WHERE project_id = $1
       GROUP BY task_id, to_state, task_version HAVING count(*) > 1`,
      [pid],
    );
    expect(dup).toEqual([]);
    const done = await adminQuery<{ n: number }>(
      api.db,
      `SELECT count(*)::int AS n FROM jinxed.task_transitions WHERE project_id = $1 AND to_state = 'COMPLETED'
         AND task_id = ANY ($2::uuid[])`,
      [pid, ids],
    );
    expect(done[0]!.n).toBe(8);
  });

  it('a task whose next transition always fails is skipped; the rest of the tick and the relay continue', async () => {
    const pid = await project(10_000);
    const bad = await inScope(pool, ALICE, pid, (s) => engine.createTask(s, newTask('poisoned')));
    const good = await inScope(pool, ALICE, pid, (s) => engine.createTask(s, newTask('healthy')));
    // Simulate a persistent per-item failure: a history row already occupies the bad task's next version
    // (the runtime role can no longer do this since 0012 — the admin plants it to exercise the resilience).
    await adminQuery(
      api.db,
      `INSERT INTO jinxed.task_transitions (organization_id, project_id, task_id, from_state, to_state, task_version,
         reason, actor_id) VALUES ($1, $2, $3, 'READY', 'QUEUED', $4, 'PLANTED', $5)`,
      [ACME, pid, bad.id, bad.version + 1, ALICE],
    );
    // MINOR 4 (round 2): the skipped item is logged (redacting logger) with step, task id and error code
    const lines: string[] = [];
    const logged = new TaskEngine({
      retry: { baseDelayMs: 1, maxDelayMs: 5 },
      logger: createLogger({ level: 'warn', sink: (l) => lines.push(l) }),
    });
    const r = await asSystem(pool, pid, (s) => logged.tick(s));
    expect(r.skipped).toBe(1);
    expect(r.promoted).toBe(1);
    expect(lines.map((l) => JSON.parse(l) as Record<string, unknown>)).toEqual([
      expect.objectContaining({
        level: 'warn',
        msg: 'task_engine.tick_item_failed',
        projectId: pid,
        step: 'promote',
        taskId: bad.id,
        code: '23505',
        err: expect.objectContaining({ message: expect.any(String) }),
      }),
    ]);
    expect((await task(pid, good.id)).state).toBe('QUEUED');
    expect((await task(pid, bad.id)).state).toBe('READY');
    // the scheduler loop (tick + relay) still publishes the project's committed events
    const bus = await testBus();
    try {
      const loop = new SchedulerLoop(pool, engine, new OutboxRelay(pool, bus));
      const rep = await loop.tickOnce();
      expect(rep.published).toBeGreaterThan(0);
      const pending = await adminQuery(
        api.db,
        `SELECT 1 FROM jinxed.outbox WHERE project_id = $1 AND status = 'PENDING'`,
        [pid],
      );
      expect(pending).toEqual([]);
    } finally {
      await dropBus(bus);
    }
  });
});
