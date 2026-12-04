import type pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { TASK_TRANSITIONS } from '@jinxed/domain';
import {
  checkLease,
  loadBudget,
  loadRootBudget,
  requireTask,
  setProjectBudget,
  TaskEngine,
  type Lease,
} from '@jinxed/task-engine';
import { createTestApi, type TestApi } from '../support/api';
import { activeProject } from '../support/governance';
import {
  adminQuery,
  asSystem,
  ALICE,
  createAgent,
  engine,
  inScope,
  newTask,
  setBudget,
} from '../support/tasks';
import { driveVerification, executeWithOutput } from '../support/verification';

// WP-04 / G04 on the real Postgres: deterministic lifecycle, DAG, retries, failure taxonomy, delegation quotas,
// deadlines, lease expiry + fencing, cancellation. (Bus/relay/consumer: tests/integration/bus.test.ts and chaos.)
let api: TestApi;
let pool: pg.Pool;
let agent: string;
let agent2: string;
/** WP-08: independent in-process reviewers (blind; adversarial + arbiter) — never the executor. */
let reviewers: string[];
beforeAll(async () => {
  api = await createTestApi();
  pool = api.db.appPool;
  agent = await createAgent(api.db, 'exec');
  agent2 = await createAgent(api.db, 'exec2');
  reviewers = [await createAgent(api.db, 'blind'), await createAgent(api.db, 'adversarial')];
});
afterAll(async () => {
  await api?.close();
});

async function project(name: string, tokens = 100_000, quotas = {}) {
  const pid = await activeProject(api, name);
  await setBudget(pool, pid, tokens, quotas);
  return pid;
}
const tick = (pid: string) => asSystem(pool, pid, (s) => engine.tick(s));
const state = async (pid: string, id: string) =>
  (await inScope(pool, ALICE, pid, (s) => requireTask(s, id))).state;
const acquire = (pid: string, who: string, taskId?: string, ttlSeconds = 60) =>
  inScope(pool, who, pid, (s) => engine.acquire(s, { ttlSeconds, ...(taskId ? { taskId } : {}) }));

describe('G04: a deterministic task runs end-to-end without any LLM', () => {
  it('DRAFT → READY → QUEUED → ASSIGNED → RUNNING → VERIFYING → ACCEPTED → COMPLETED', async () => {
    const pid = await project('Deterministic Run');
    const t = await inScope(pool, ALICE, pid, (s) => engine.createTask(s, newTask('det')));
    expect(t.state).toBe('READY');
    expect((await tick(pid)).promoted).toBe(1);
    const lease = (await acquire(pid, agent))!;
    expect(lease.taskId).toBe(t.id);
    expect(lease.fencingToken).toBe('1');
    await executeWithOutput(api, engine, agent, pid, lease);
    expect(await state(pid, t.id)).toBe('VERIFYING');
    // WP-08: the executor's self-report never completes the task; the engine tick leaves it VERIFYING
    const r = await tick(pid);
    expect([r.verified, r.completed]).toEqual([0, 0]);
    expect(await state(pid, t.id)).toBe('VERIFYING');
    // independent verification (blind → lock → adversarial → Co arbitration) accepts it
    expect(await driveVerification(api, engine, pid, t.id, reviewers)).toBe('COMPLETED');

    const hist = await adminQuery<{ from_state: string | null; to_state: string }>(
      api.db,
      'SELECT from_state, to_state FROM jinxed.task_transitions WHERE task_id = $1 ORDER BY task_version',
      [t.id],
    );
    expect(hist.map((h) => h.to_state)).toEqual([
      'DRAFT',
      'READY',
      'QUEUED',
      'ASSIGNED',
      'RUNNING',
      'VERIFYING',
      'ACCEPTED',
      'COMPLETED',
    ]);
    // Every transition produced exactly one outbox event and one SSE feed event in the same transaction.
    const outbox = await adminQuery<{ n: number }>(
      api.db,
      `SELECT count(*)::int AS n FROM jinxed.outbox WHERE project_id = $1 AND event_type = 'task.state_changed'
         AND envelope->'payload'->>'taskId' = $2`,
      [pid, t.id],
    );
    expect(outbox[0]!.n).toBe(8);
    const feed = await adminQuery<{ n: number }>(
      api.db,
      `SELECT count(*)::int AS n FROM jinxed.project_events WHERE project_id = $1 AND type = 'task.state_changed'
         AND aggregate_id = $2`,
      [pid, t.id],
    );
    expect(feed[0]!.n).toBe(8);
    // The task budget is closed and settled back to the project budget.
    const b = await inScope(pool, ALICE, pid, (s) =>
      loadBudget(s.q, s.organizationId, pid, t.budget_id),
    );
    expect(b!.status).toBe('CLOSED');
  });

  it('the DB transition table equals the domain state machine (no free status updates)', async () => {
    const rows = await adminQuery<{ from_state: string; to_state: string }>(
      api.db,
      'SELECT from_state, to_state FROM jinxed.task_state_transitions ORDER BY 1, 2',
    );
    const expected = Object.entries(TASK_TRANSITIONS)
      .flatMap(([f, tos]) => tos.map((t) => `${f}>${t}`))
      .sort();
    expect(rows.map((r) => `${r.from_state}>${r.to_state}`).sort()).toEqual(expected);
  });

  it('an illegal transition or a stale version is refused by the database itself', async () => {
    const pid = await project('Illegal Transition');
    const t = await inScope(pool, ALICE, pid, (s) => engine.createTask(s, newTask('x')));
    // READY → COMPLETED is not an edge
    await expect(
      inScope(pool, ALICE, pid, (s) =>
        s.q.query(
          `UPDATE jinxed.tasks SET state = 'COMPLETED', version = version + 1 WHERE id = $1`,
          [t.id],
        ),
      ),
    ).rejects.toThrow(/not allowed/);
    // version must increase by exactly one
    await expect(
      inScope(pool, ALICE, pid, (s) =>
        s.q.query(`UPDATE jinxed.tasks SET state = 'QUEUED' WHERE id = $1`, [t.id]),
      ),
    ).rejects.toThrow(/version/);
    // immutable input: not even a granted column for the runtime role (and the trigger re-checks it)
    await expect(
      inScope(pool, ALICE, pid, (s) =>
        s.q.query(
          `UPDATE jinxed.tasks SET version = version + 1, input = '{"goal":"evil"}' WHERE id = $1`,
          [t.id],
        ),
      ),
    ).rejects.toThrow(/permission denied/);
    // the runtime role cannot touch the budget counters at all
    await expect(
      inScope(pool, ALICE, pid, (s) =>
        s.q.query(`UPDATE jinxed.budgets SET consumed_tokens = 0 WHERE id = $1`, [t.budget_id]),
      ),
    ).rejects.toThrow(/permission denied/);
  });
});

describe('G04: DAG cycles are rejected', () => {
  it('engine and DB trigger refuse a cycle (direct and transitive); self-dependency refused', async () => {
    const pid = await project('Dag Cycles');
    const mk = (n: string) =>
      inScope(pool, ALICE, pid, (s) => engine.createTask(s, newTask(n), { submit: false }));
    const a = await mk('a');
    const b = await mk('b');
    const c = await mk('c');
    await inScope(pool, ALICE, pid, (s) => engine.addDependency(s, b.id, a.id)); // b → a
    await inScope(pool, ALICE, pid, (s) => engine.addDependency(s, c.id, b.id)); // c → b
    await expect(
      inScope(pool, ALICE, pid, (s) => engine.addDependency(s, a.id, c.id)),
    ).rejects.toMatchObject({
      code: 'CONFLICT',
      details: { reason: 'DAG_CYCLE' },
    });
    await expect(
      inScope(pool, ALICE, pid, (s) => engine.addDependency(s, a.id, b.id)),
    ).rejects.toMatchObject({
      details: { reason: 'DAG_CYCLE' },
    });
    await expect(
      inScope(pool, ALICE, pid, (s) => engine.addDependency(s, a.id, a.id)),
    ).rejects.toMatchObject({
      details: { reason: 'DAG_CYCLE' },
    });
    // Bypassing the engine: the trigger still refuses.
    await expect(
      inScope(pool, ALICE, pid, (s) =>
        s.q.query(
          `INSERT INTO jinxed.task_dependencies (organization_id, project_id, task_id, depends_on_task_id, created_by)
           VALUES ($1, $2, $3, $4, $5)`,
          [s.organizationId, pid, a.id, c.id, ALICE],
        ),
      ),
    ).rejects.toThrow(/cycle/);
  });

  it('a dependency gates queueing; a failed dependency blocks the dependent task', async () => {
    const pid = await project('Dag Gating');
    const a = await inScope(pool, ALICE, pid, (s) => engine.createTask(s, newTask('a')));
    const b = await inScope(pool, ALICE, pid, (s) =>
      engine.createTask(s, newTask('b', { dependencyIds: [a.id] })),
    );
    await tick(pid);
    expect(await state(pid, a.id)).toBe('QUEUED');
    expect(await state(pid, b.id)).toBe('READY');
    await inScope(pool, ALICE, pid, (s) => engine.cancel(s, a.id, null));
    await tick(pid);
    expect(await state(pid, b.id)).toBe('BLOCKED');
  });
});

describe('G04: retry limit, backoff and failure taxonomy', () => {
  async function runAttempt(pid: string, taskId: string, who = agent): Promise<Lease> {
    await tick(pid);
    const l = (await acquire(pid, who, taskId))!;
    expect(l).not.toBeNull();
    await inScope(pool, who, pid, (s) => engine.start(s, l));
    return l;
  }

  it('TRANSIENT is retried with backoff at most max_retries (2) times, then FAILED RETRY_LIMIT_EXCEEDED', async () => {
    const pid = await project('Retry Limit');
    const t = await inScope(pool, ALICE, pid, (s) => engine.createTask(s, newTask('flaky')));
    for (let i = 1; i <= 3; i++) {
      const l = await runAttempt(pid, t.id);
      expect(l.attemptNo).toBe(i);
      const r = await inScope(pool, agent, pid, (s) =>
        engine.reportFailure(s, l, 'TRANSIENT', 'network'),
      );
      expect(r.status).toBe('applied');
      if (i < 3) {
        expect(await state(pid, t.id)).toBe('QUEUED');
        await new Promise((res) => setTimeout(res, 20)); // backoff (test policy: ≤ 5 ms)
      }
    }
    const final = await inScope(pool, ALICE, pid, (s) => requireTask(s, t.id));
    expect(final.state).toBe('FAILED');
    expect(final.failure_kind).toBe('RETRY_LIMIT_EXCEEDED');
    expect(final.attempt_count).toBe(3);
    // A human cannot push it past the limit either.
    await expect(
      inScope(pool, ALICE, pid, (s) => engine.retry(s, t.id, final.version)),
    ).rejects.toMatchObject({ details: { reason: 'RETRY_LIMIT_REACHED' } });
  });

  it('backoff: a retried task is not eligible before next_eligible_at', async () => {
    const pid = await project('Backoff');
    const slow = new TaskEngine({
      retry: { baseDelayMs: 60_000, maxDelayMs: 60_000 },
    });
    const t = await inScope(pool, ALICE, pid, (s) => slow.createTask(s, newTask('b')));
    await tick(pid);
    const l = (await acquire(pid, agent, t.id))!;
    await inScope(pool, agent, pid, (s) => slow.start(s, l));
    await inScope(pool, agent, pid, (s) => slow.reportFailure(s, l, 'TRANSIENT'));
    expect(await state(pid, t.id)).toBe('QUEUED');
    expect(await acquire(pid, agent, t.id)).toBeNull();
  });

  it('policy/permission failures block (no retry); business errors fail (no retry, no manual retry)', async () => {
    const pid = await project('Taxonomy');
    const p = await inScope(pool, ALICE, pid, (s) => engine.createTask(s, newTask('policy')));
    const l1 = await runAttempt(pid, p.id);
    await inScope(pool, agent, pid, (s) => engine.reportFailure(s, l1, 'POLICY_DENIED'));
    const pt = await inScope(pool, ALICE, pid, (s) => requireTask(s, p.id));
    expect([pt.state, pt.failure_kind, pt.attempt_count]).toEqual(['BLOCKED', 'POLICY_DENIED', 1]);

    const b = await inScope(pool, ALICE, pid, (s) => engine.createTask(s, newTask('business')));
    const l2 = await runAttempt(pid, b.id);
    await inScope(pool, agent, pid, (s) => engine.reportFailure(s, l2, 'BUSINESS_ERROR'));
    const bt = await inScope(pool, ALICE, pid, (s) => requireTask(s, b.id));
    expect([bt.state, bt.failure_kind]).toEqual(['FAILED', 'BUSINESS_ERROR']);
    await expect(
      inScope(pool, ALICE, pid, (s) => engine.retry(s, b.id, bt.version)),
    ).rejects.toMatchObject({
      details: { reason: 'NOT_RETRYABLE' },
    });
  });

  it('a failing acceptance check requests changes, then fails after the review-round limit', async () => {
    const pid = await project('Acceptance');
    const t = await inScope(pool, ALICE, pid, (s) => engine.createTask(s, newTask('acc')));
    for (let round = 1; round <= 2; round++) {
      const l = await runAttempt(pid, t.id);
      await inScope(pool, agent, pid, (s) =>
        engine.reportSuccess(s, l, { output: {}, criteria: [true, true] }),
      );
      // the self-report claims every criterion; the independent review finds no evidence (no candidate artifact)
      // → claims unsupported → gates fail → CHANGES_REQUESTED, then FAILED after the round limit
      const st = await driveVerification(api, engine, pid, t.id, reviewers);
      if (round === 1)
        expect(['READY', 'QUEUED']).toContain(st); // rework (promoted by the next tick)
      else expect(st).toBe('FAILED');
    }
    const ft = await inScope(pool, ALICE, pid, (s) => requireTask(s, t.id));
    expect([ft.state, ft.failure_kind]).toEqual(['FAILED', 'VERIFICATION_FAILED']);
  });
});

describe('G04: stale lease denied (fencing) and lease expiry recovery', () => {
  it('an expired lease is reclaimed; the old holder cannot heartbeat, report or act — its result is quarantined', async () => {
    const pid = await project('Lease Expiry');
    const t = await inScope(pool, ALICE, pid, (s) => engine.createTask(s, newTask('lease')));
    await tick(pid);
    const old = (await acquire(pid, agent, t.id, 1))!;
    await inScope(pool, agent, pid, (s) => engine.start(s, old));
    await new Promise((r) => setTimeout(r, 1200));
    const r = await tick(pid);
    expect(r.expiredLeases).toBe(1);
    expect(await state(pid, t.id)).toBe('QUEUED');
    await new Promise((res) => setTimeout(res, 20));
    const fresh = (await acquire(pid, agent2, t.id))!;
    expect(BigInt(fresh.fencingToken)).toBeGreaterThan(BigInt(old.fencingToken));

    await expect(
      inScope(pool, agent, pid, (s) => engine.heartbeat(s, old, 60)),
    ).rejects.toMatchObject({
      details: { reason: 'LEASE_STALE' },
    });
    const rep = await inScope(pool, agent, pid, (s) =>
      engine.reportSuccess(s, old, { output: { stolen: true }, criteria: [true, true] }),
    );
    expect(rep).toEqual({ status: 'quarantined', reason: 'LEASE_STALE_TOKEN' });
    const q = await adminQuery<{ reason: string; presented_token: string; current_token: string }>(
      api.db,
      'SELECT reason, presented_token, current_token FROM jinxed.quarantined_results WHERE task_id = $1',
      [t.id],
    );
    expect(q).toEqual([
      {
        reason: 'LEASE_STALE_TOKEN',
        presented_token: old.fencingToken,
        current_token: fresh.fencingToken,
      },
    ]);
    expect(await state(pid, t.id)).toBe('ASSIGNED'); // the new holder's attempt is untouched
    // Even a hand-written UPDATE with the old token is refused by the attempts trigger.
    await expect(
      inScope(pool, agent, pid, (s) =>
        s.q.query(
          `UPDATE jinxed.task_attempts SET status = 'SUCCEEDED', version = version + 1 WHERE id = $1`,
          [old.attemptId],
        ),
      ),
    ).rejects.toThrow(/finished|stale/);
    // Lease checks: holder mismatch and stale token are distinguished; the new lease is valid.
    const checks = await inScope(pool, agent2, pid, async (s) => [
      await checkLease(s.q, s.organizationId, pid, agent2, old, { lock: false }),
      await checkLease(s.q, s.organizationId, pid, agent2, fresh, { lock: false }),
      await checkLease(s.q, s.organizationId, pid, agent, fresh, { lock: false }),
    ]);
    expect(checks.map((c) => c.status)).toEqual(['stale', 'valid', 'stale']);
  });

  it('max parallelism is a hard backpressure limit; pause/kill switch stop new work', async () => {
    const pid = await project('Parallelism', 100_000, { maxParallel: 1 });
    await inScope(pool, ALICE, pid, (s) => engine.createTask(s, newTask('p1')));
    await inScope(pool, ALICE, pid, (s) => engine.createTask(s, newTask('p2')));
    await tick(pid);
    expect(await acquire(pid, agent)).not.toBeNull();
    expect(await acquire(pid, agent2)).toBeNull();
    // kill switch engaged → no new leases even after capacity frees up
    const ks = await api.as('alice').post(
      `/api/v1/projects/${pid}/kill-switch`,
      {
        engaged: true,
        reason: 'test stop',
      },
      { 'if-match': '0' },
    );
    expect([200, 201]).toContain(ks.statusCode);
    // capacity frees up (owner raises max_parallel through the guarded path) — still no lease while killed
    await inScope(pool, ALICE, pid, async (s) => {
      const b = await loadRootBudget(s.q, s.organizationId, pid);
      await setProjectBudget(
        s,
        { limit: { tokens: 100_000, costMicros: 0 }, quotas: { maxParallel: 4 } },
        b!.version,
      );
    });
    expect(await acquire(pid, agent2)).toBeNull();
  });
});

describe('G04: delegation quotas and budget inheritance', () => {
  it('depth ≤ 3, ≤ 5 subtasks per root, child budget ≤ parent reservation, capabilities ⊆ parent', async () => {
    const pid = await project('Delegation', 100_000);
    const root = await inScope(pool, ALICE, pid, (s) =>
      engine.createTask(
        s,
        newTask('root', {
          budget: { tokens: 10_000, costMicros: 0 },
          requestedCapabilities: ['internal.noop'],
        }),
      ),
    );
    let parent = root;
    for (let d = 1; d <= 3; d++) {
      parent = await inScope(pool, ALICE, pid, (s) =>
        engine.delegate(
          s,
          parent.id,
          newTask(`d${d}`, { budget: { tokens: 1000, costMicros: 0 } }),
        ),
      );
      expect(parent.depth).toBe(d);
    }
    await expect(
      inScope(pool, ALICE, pid, (s) =>
        engine.delegate(s, parent.id, newTask('d4', { budget: { tokens: 10, costMicros: 0 } })),
      ),
    ).rejects.toMatchObject({ details: { reason: 'MAX_DELEGATION_DEPTH' } });
    // child budget larger than what the parent can still reserve
    await expect(
      inScope(pool, ALICE, pid, (s) =>
        engine.delegate(s, root.id, newTask('huge', { budget: { tokens: 9_001, costMicros: 0 } })),
      ),
    ).rejects.toMatchObject({ code: 'BUDGET_EXCEEDED' });
    // capability escalation refused
    await expect(
      inScope(pool, ALICE, pid, (s) =>
        engine.delegate(
          s,
          root.id,
          newTask('esc', {
            budget: { tokens: 10, costMicros: 0 },
            requestedCapabilities: ['pr.merge'],
          }),
        ),
      ),
    ).rejects.toMatchObject({ details: { reason: 'CAPABILITY_NOT_INHERITED' } });
    // 3 used; two more allowed, the sixth refused
    for (const n of ['s4', 's5']) {
      await inScope(pool, ALICE, pid, (s) =>
        engine.delegate(s, root.id, newTask(n, { budget: { tokens: 10, costMicros: 0 } })),
      );
    }
    await expect(
      inScope(pool, ALICE, pid, (s) =>
        engine.delegate(s, root.id, newTask('s6', { budget: { tokens: 10, costMicros: 0 } })),
      ),
    ).rejects.toMatchObject({ details: { reason: 'MAX_SUBTASKS' } });
    // DB re-checks: an unfunded child budget is refused
    await expect(
      inScope(pool, ALICE, pid, (s) =>
        s.q.query(
          `INSERT INTO jinxed.budgets (organization_id, project_id, parent_budget_id, limit_tokens, limit_cost_micros,
             created_by) VALUES ($1, $2, $3, 5, 0, $4)`,
          [s.organizationId, pid, root.budget_id, ALICE],
        ),
      ),
    ).rejects.toThrow(/not funded/);
    // the parent cannot complete while mandatory children are open
    const rb = await inScope(pool, ALICE, pid, (s) =>
      loadBudget(s.q, s.organizationId, pid, root.budget_id),
    );
    expect(rb!.reserved.tokens).toBe(1000 + 10 + 10); // d1 + s4 + s5 (d2/d3 are funded by d1/d2)
  });
});

describe('G04: cancellation stops further writes', () => {
  it('cancel revokes the lease (epoch bump), cascades to children and releases the budget', async () => {
    const pid = await project('Cancel', 100_000);
    const t = await inScope(pool, ALICE, pid, (s) =>
      engine.createTask(s, newTask('c', { requestedCapabilities: ['internal.noop'] })),
    );
    const child = await inScope(pool, ALICE, pid, (s) =>
      engine.delegate(s, t.id, newTask('child', { budget: { tokens: 100, costMicros: 0 } })),
    );
    await tick(pid);
    const l = (await acquire(pid, agent, t.id))!;
    await inScope(pool, agent, pid, (s) => engine.start(s, l));
    const cur = await inScope(pool, ALICE, pid, (s) => requireTask(s, t.id));
    const c = await inScope(pool, ALICE, pid, (s) => engine.cancel(s, t.id, cur.version));
    expect(c.state).toBe('CANCELLED');
    expect(await state(pid, child.id)).toBe('CANCELLED');
    await expect(
      inScope(pool, agent, pid, (s) => engine.heartbeat(s, l, 60)),
    ).rejects.toMatchObject({
      details: { reason: 'LEASE_STALE' },
    });
    expect(
      await inScope(pool, agent, pid, (s) => engine.reportFailure(s, l, 'TRANSIENT')),
    ).toMatchObject({ status: 'quarantined' });
    // the task-bound action path is denied too (broker re-check, see tests/security/task-lease-broker.test.ts)
    const b = await inScope(pool, ALICE, pid, (s) =>
      loadBudget(s.q, s.organizationId, pid, t.budget_id),
    );
    expect(b!.status).toBe('CLOSED');
    const root = await adminQuery<{ reserved_tokens: string }>(
      api.db,
      'SELECT reserved_tokens FROM jinxed.budgets WHERE project_id = $1 AND parent_budget_id IS NULL',
      [pid],
    );
    expect(root[0]!.reserved_tokens).toBe('0');
    // terminal tasks are frozen
    await expect(
      inScope(pool, ALICE, pid, (s) => engine.cancel(s, t.id, null)),
    ).rejects.toMatchObject({
      details: { reason: 'TASK_TERMINAL' },
    });
  });

  it('a deadline moves the task to TIMED_OUT and fences its holder', async () => {
    const pid = await project('Deadline');
    const t = await inScope(pool, ALICE, pid, (s) =>
      engine.createTask(s, newTask('late', { timeoutSeconds: 1 })),
    );
    await tick(pid);
    const l = (await acquire(pid, agent, t.id))!;
    await inScope(pool, agent, pid, (s) => engine.start(s, l));
    await new Promise((r) => setTimeout(r, 1200));
    expect((await tick(pid)).timedOut).toBe(1);
    expect(await state(pid, t.id)).toBe('TIMED_OUT');
    expect(
      await inScope(pool, agent, pid, (s) =>
        engine.reportSuccess(s, l, { output: {}, criteria: [true, true] }),
      ),
    ).toMatchObject({ status: 'quarantined' });
  });
});
