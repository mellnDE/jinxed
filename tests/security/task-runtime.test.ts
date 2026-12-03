import { randomUUID } from 'node:crypto';
import type pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ActionBroker, type SubmitOutcome } from '@jinxed/action-broker';
import { withScope } from '@jinxed/persistence';
import { loadBudget, requireTask, reserve, type Lease } from '@jinxed/task-engine';
import { createTestApi, newKey, type TestApi } from '../support/api';
import { activeProject, addMember, setAutonomy, submit } from '../support/governance';
import {
  ACME,
  ALICE,
  adminQuery,
  asSystem,
  createAgent,
  testWorkerOf,
  engine,
  inScope,
  newTask,
  setBudget,
} from '../support/tasks';

// WP-04 / ADR-0016 wired: the policy engine's BUDGET_LEASE stage now sees the REAL budget and lease state (no more
// "unavailable"). Agents get capabilities only from a valid lease; stale/missing leases and exhausted budgets deny;
// concurrent reservations never overspend (DB-owned accounting, hard limit, fail closed).
let api: TestApi;
let pool: pg.Pool;
let broker: ActionBroker;
let agent: string;
beforeAll(async () => {
  api = await createTestApi();
  pool = api.db.appPool;
  broker = new ActionBroker({ secrets: api.secrets });
  agent = await createAgent(api.db, 'rt');
}, 60_000);
afterAll(async () => {
  await api?.close();
});

let n = 0;
async function leasedTask(tokens: number, caps: string[] = ['fake.model.invoke']) {
  const pid = await activeProject(api, `Runtime ${++n}`);
  await setBudget(pool, pid, 100_000);
  const t = await inScope(pool, ALICE, pid, (s) =>
    engine.createTask(
      s,
      newTask('rt', { budget: { tokens, costMicros: 0 }, requestedCapabilities: caps }),
    ),
  );
  await asSystem(pool, pid, (s) => engine.tick(s));
  const lease = (await inScope(pool, agent, pid, (s) => engine.acquire(s, { ttlSeconds: 120 })))!;
  await inScope(pool, agent, pid, (s) => engine.start(s, lease));
  return { pid, task: t, lease };
}

function invoke(
  pid: string,
  taskId: string,
  lease: Lease | null,
  payload: Record<string, unknown>,
  action = 'fake.model.invoke',
): Promise<SubmitOutcome> {
  // WP-05: the lease holder acts through its authenticated worker session (the DB refuses lease use without it)
  const workerSessionId = testWorkerOf(agent)!.sessionId;
  return withScope(
    pool,
    { principalId: agent, organizationId: ACME, projectIds: [pid], workerSessionId },
    (q) =>
      broker.submit(
        {
          q,
          organizationId: ACME,
          projectId: pid,
          principal: { id: agent, kind: 'agent', projectRoles: [] },
          lease,
        },
        { action, resourceId: `task:${taskId}`, payload, idempotencyKey: newKey(), taskId },
      ),
  );
}
const codes = (o: SubmitOutcome) => o.decision.reasonCodes;
/** An agent without a valid lease has no capabilities at all, so the pipeline already denies at CAPABILITY. */
const noLeaseDenial = (o: SubmitOutcome) => {
  expect(o.status).toBe('denied');
  expect(codes(o).length).toBeGreaterThan(0);
  for (const c of codes(o)) expect(['CAPABILITY_MISSING', 'LEASE_INVALID']).toContain(c);
};

describe('BUDGET_LEASE stage uses the real lease (fencing) — ADR-0016 follow-up closed', () => {
  it('a valid lease allows the budgeted fake model call and records the charge', async () => {
    const { pid, task, lease } = await leasedTask(1000);
    const o = await invoke(pid, task.id, lease, { maxTokens: 100, prompt: 'hello' });
    expect(o.status, JSON.stringify(o.decision)).toBe('executed');
    const b = await inScope(pool, ALICE, pid, async (s) =>
      loadBudget(s.q, s.organizationId, s.projectId, (await requireTask(s, task.id)).budget_id!),
    );
    expect(b!.consumed.tokens).toBe(Math.ceil('hello'.length / 4) + 16);
    expect(b!.reserved.tokens).toBe(0);
    const usage = await adminQuery(
      api.db,
      'SELECT 1 FROM jinxed.usage_records WHERE task_id = $1',
      [task.id],
    );
    expect(usage).toHaveLength(1);
  });

  it('no lease, a forged fencing token or another holder: no agent capability and the lease is invalid → denied', async () => {
    const { pid, task, lease } = await leasedTask(1000);
    const none = await invoke(pid, task.id, null, { maxTokens: 10, prompt: 'x' });
    noLeaseDenial(none);
    const forged = await invoke(
      pid,
      task.id,
      { ...lease, fencingToken: String(Number(lease.fencingToken) + 1) },
      {
        maxTokens: 10,
        prompt: 'x',
      },
    );
    noLeaseDenial(forged);
    const other = await createAgent(api.db, 'thief');
    const stolen = await withScope(
      pool,
      { principalId: other, organizationId: ACME, projectIds: [pid] },
      (q) =>
        broker.submit(
          {
            q,
            organizationId: ACME,
            projectId: pid,
            principal: { id: other, kind: 'agent', projectRoles: [] },
            lease,
          },
          {
            action: 'fake.model.invoke',
            resourceId: `task:${task.id}`,
            payload: { maxTokens: 1, prompt: '' },
            idempotencyKey: newKey(),
            taskId: task.id,
          },
        ),
    );
    noLeaseDenial(stolen);
    expect(
      await adminQuery(api.db, 'SELECT 1 FROM jinxed.usage_records WHERE task_id = $1', [task.id]),
    ).toHaveLength(0);
  });

  it('a human owner acting on a task without its lease is denied LEASE_INVALID (was LEASE_UNAVAILABLE before WP-04)', async () => {
    const { pid, task } = await leasedTask(1000);
    const o = await withScope(
      pool,
      { principalId: ALICE, organizationId: ACME, projectIds: [pid] },
      (q) =>
        broker.submit(
          {
            q,
            organizationId: ACME,
            projectId: pid,
            principal: { id: ALICE, kind: 'human', projectRoles: ['project_owner'] },
          },
          {
            action: 'fake.model.invoke',
            resourceId: `task:${task.id}`,
            payload: { maxTokens: 1, prompt: '' },
            idempotencyKey: newKey(),
            taskId: task.id,
          },
        ),
    );
    expect(o.status).toBe('denied');
    expect(codes(o)).toContain('LEASE_INVALID');
    expect(codes(o)).not.toContain('LEASE_UNAVAILABLE');
  });

  it('policy simulation sees the same real runtime: budget within, no lease → LEASE_INVALID (not unavailable)', async () => {
    const { pid, task } = await leasedTask(1000);
    const r = await api.as('alice').post(`/api/v1/projects/${pid}/policy/simulate`, {
      action: 'fake.model.invoke',
      resourceId: `task:${task.id}`,
      payload: { maxTokens: 1, prompt: '' },
      taskId: task.id,
    });
    expect(r.statusCode, r.body).toBe(200);
    const stage = r.json().trace.find((t: { stage: string }) => t.stage === 'BUDGET_LEASE');
    expect(stage).toMatchObject({ reasonCodes: ['LEASE_INVALID'] });
  });

  it('an action outside the lease grant is denied for an agent even with a valid lease', async () => {
    const { pid, task, lease } = await leasedTask(1000, ['fake.model.invoke']);
    const o = await invoke(pid, task.id, lease, { n: 1 }, 'internal.noop');
    expect(o.status).toBe('denied');
    expect(o.decision.effect).toBe('DENY');
  });

  it('cancellation stops further writes: the cancelled task lease is stale for every later call', async () => {
    const { pid, task, lease } = await leasedTask(1000);
    expect((await invoke(pid, task.id, lease, { maxTokens: 10, prompt: 'a' })).status).toBe(
      'executed',
    );
    await inScope(pool, ALICE, pid, (s) => engine.cancel(s, task.id, null));
    const after = await invoke(pid, task.id, lease, { maxTokens: 10, prompt: 'b' });
    noLeaseDenial(after);
    expect(
      await adminQuery(api.db, 'SELECT 1 FROM jinxed.usage_records WHERE task_id = $1', [task.id]),
    ).toHaveLength(1);
    // the stale holder's late result is quarantined, never applied
    const late = await inScope(pool, agent, pid, (s) =>
      engine.reportSuccess(s, lease, { output: {}, criteria: [true, true] }),
    );
    expect(late.status).toBe('quarantined');
    expect(
      await inScope(pool, ALICE, pid, async (s) => (await requireTask(s, task.id)).state),
    ).toBe('CANCELLED');
  });
});

describe('G04: concurrent budget reservation is atomic (hard stop, no overspend)', () => {
  it('parallel model calls on separate connections: exactly floor(limit / cost) succeed, the rest BUDGET_EXCEEDED', async () => {
    const { pid, task, lease } = await leasedTask(1000);
    const outcomes = await Promise.all(
      Array.from({ length: 16 }, () =>
        invoke(pid, task.id, lease, { maxTokens: 300, prompt: 'p', unknownUsage: true }),
      ),
    );
    const ok = outcomes.filter((o) => o.status === 'executed');
    const denied = outcomes.filter((o) => o.status === 'denied');
    expect(ok).toHaveLength(3); // 3 × 300 ≤ 1000 < 4 × 300 (unknown usage charges the full reservation)
    expect(denied).toHaveLength(13);
    for (const d of denied) expect(codes(d)).toContain('BUDGET_EXCEEDED');
    const [b] = await adminQuery<{
      reserved_tokens: string;
      consumed_tokens: string;
      limit_tokens: string;
    }>(
      api.db,
      'SELECT reserved_tokens, consumed_tokens, limit_tokens FROM jinxed.budgets WHERE id = (SELECT budget_id FROM jinxed.tasks WHERE id = $1)',
      [task.id],
    );
    expect(Number(b!.consumed_tokens)).toBe(900);
    expect(Number(b!.reserved_tokens)).toBe(0);
    // every refusal is audited as a denial (the broker rolls the executor back to its savepoint first)
    const audited = await adminQuery<{ n: number }>(
      api.db,
      "SELECT count(*)::int AS n FROM jinxed.audit_events WHERE decision = 'DENY' AND actor_id = $1 AND project_id = $2",
      [agent, pid],
    );
    expect(audited[0]!.n).toBeGreaterThanOrEqual(13);
  });

  it('raw reservations race on the project root budget: no interleaving can overspend', async () => {
    const pid = await activeProject(api, `Race ${++n}`);
    await setBudget(pool, pid, 1000);
    const root = (
      await adminQuery<{ id: string }>(
        api.db,
        'SELECT id FROM jinxed.budgets WHERE project_id = $1 AND parent_budget_id IS NULL',
        [pid],
      )
    )[0]!.id;
    const res = await Promise.allSettled(
      Array.from({ length: 25 }, (_, i) =>
        asSystem(pool, pid, (s) =>
          reserve(s, {
            budgetId: root,
            amount: { tokens: 70, costMicros: 0 },
            idempotencyKey: `race-key-${i}`,
          }),
        ),
      ),
    );
    expect(res.filter((r) => r.status === 'fulfilled')).toHaveLength(14); // floor(1000 / 70)
    for (const r of res) {
      if (r.status === 'rejected') expect(r.reason).toMatchObject({ code: 'BUDGET_EXCEEDED' });
    }
    const [b] = await adminQuery<{ reserved_tokens: string }>(
      api.db,
      'SELECT reserved_tokens FROM jinxed.budgets WHERE id = $1',
      [root],
    );
    expect(Number(b!.reserved_tokens)).toBe(980);
    // the runtime role cannot touch the counters directly
    await expect(
      inScope(pool, ALICE, pid, (s) =>
        s.q.query('UPDATE jinxed.budgets SET reserved_tokens = 0 WHERE id = $1', [root]),
      ),
    ).rejects.toThrow(/permission denied/);
  });
});

describe('WP-03 follow-up 2: a higher-risk re-request never gets back a pending lower-risk approval', () => {
  it('same key + payload at riskClass critical creates a NEW approval with the stronger obligations', async () => {
    const R = await activeProject(api, `Followup ${++n}`);
    await addMember(api, R, 'vera', ['project_admin']);
    await setAutonomy(
      api,
      R,
      { preset: 'assist', externalActionScope: { enabled: true, targets: ['fake:sink'] } },
      'vera',
    );
    const body = (riskClass: string) => ({
      action: 'fake.external_write',
      resourceId: 'fake:sink/fu2',
      payload: { body: 'same' },
      riskClass,
    });
    const key = `fu2-${randomUUID()}`;
    const low = await submit(api, 'alice', R, body('medium'), key);
    expect(low.statusCode, low.body).toBe(202);
    const high = await submit(api, 'alice', R, body('critical'), key);
    expect(high.statusCode, high.body).toBe(202);
    expect(high.json().approval.id).not.toBe(low.json().approval.id);
    expect(high.json().approval.obligations).toContain('EXTERNAL_APPROVAL');
    // the matching (medium) re-request still gets its own pending approval back (no duplicate)
    const again = await submit(api, 'alice', R, body('medium'), key);
    expect(again.statusCode).toBe(202);
    expect(again.json().approval.id).toBe(low.json().approval.id);
  });
});
