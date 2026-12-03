import type pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { SEED, withScope } from '@jinxed/persistence';
import { transition, requireTask, type Lease, type TaskRow } from '@jinxed/task-engine';
import { createTestApi, type TestApi } from '../support/api';
import { activeProject } from '../support/governance';
import {
  ACME,
  ALICE,
  adminQuery,
  asSystem,
  createAgent,
  engine,
  inScope,
  newTask,
  setBudget,
  testWorkerOf,
} from '../support/tasks';

// WP-05 / G05 obligations 1, 3 and 4 at the DATABASE level (runtime role jinxed_app, no API in between): the database
// itself refuses leases to anything but an authenticated, registered, ACTIVE worker session enrolled for the project,
// caps attempts at max_retries + 1 whoever re-queues, and keeps A_EXECUTION / B_BLIND exclusive per verification
// subject with the context session/zone bound to the attempt by the runtime (migration 0014, ADR-0018/0020).
let api: TestApi;
let pool: pg.Pool;
let P: string;
let P2: string;
const GLOBEX = SEED.orgs.globex.id;

beforeAll(async () => {
  api = await createTestApi();
  pool = api.db.appPool;
  P = await activeProject(api, 'G05 DB binding');
  P2 = await activeProject(api, 'G05 DB binding 2');
  await setBudget(pool, P, 100_000, { maxParallel: 32 }); // many tests hold leases at once
  await setBudget(pool, P2, 100_000);
}, 60_000);
afterAll(async () => {
  await api?.close();
});

const queued = async (title: string, extra: Parameters<typeof newTask>[1] = {}) => {
  const t = await inScope(pool, ALICE, P, (s) => engine.createTask(s, newTask(title, extra)));
  await asSystem(pool, P, (s) => engine.tick(s));
  return t;
};
const acquireRaw = (
  scope: Parameters<typeof withScope>[1],
  taskId: string | null,
  org = ACME,
  project = P,
) =>
  withScope(pool, scope, (q) =>
    q.query('SELECT * FROM jinxed.lease_acquire($1, $2, $3, $4)', [org, project, taskId, 60]),
  );
const as42501 = { code: '42501' };

describe('G05 #1 (DB): lease_acquire only for an authenticated, registered, enrolled worker session', () => {
  let T: TaskRow;
  beforeAll(async () => {
    T = await queued('binding target');
  });

  it('a bare agent principal (not a registered worker) is refused', async () => {
    const bare = await createAgent(api.db, 'bare', { worker: false });
    await expect(
      acquireRaw({ principalId: bare, organizationId: ACME, projectIds: [P] }, T.id),
    ).rejects.toMatchObject(as42501);
  });

  it('a project member (human) is refused — humans never hold leases', async () => {
    await expect(
      acquireRaw({ principalId: ALICE, organizationId: ACME, projectIds: [P] }, T.id),
    ).rejects.toMatchObject(as42501);
  });

  it('a registered worker WITHOUT its session in the transaction is refused', async () => {
    const wk = await createAgent(api.db, 'no-session');
    await inScope(pool, wk, P, async () => undefined); // enrolled for P
    await expect(
      acquireRaw({ principalId: wk, organizationId: ACME, projectIds: [P] }, T.id),
    ).rejects.toMatchObject(as42501);
  });

  it('a registered worker with a valid session but NOT enrolled for the project is refused', async () => {
    const wk = await createAgent(api.db, 'unenrolled');
    const sessionId = testWorkerOf(wk)!.sessionId;
    await expect(
      acquireRaw(
        { principalId: wk, organizationId: ACME, projectIds: [P], workerSessionId: sessionId },
        T.id,
      ),
    ).rejects.toMatchObject(as42501);
  });

  it("another principal's session id, a revoked session and an expired session are refused", async () => {
    const wk = await createAgent(api.db, 'thief');
    const victim = await createAgent(api.db, 'victim');
    await inScope(pool, wk, P, async () => undefined);
    await inScope(pool, victim, P, async () => undefined);
    await expect(
      acquireRaw(
        {
          principalId: wk,
          organizationId: ACME,
          projectIds: [P],
          workerSessionId: testWorkerOf(victim)!.sessionId,
        },
        T.id,
      ),
    ).rejects.toMatchObject(as42501);
    const own = testWorkerOf(wk)!.sessionId;
    await adminQuery(api.db, 'UPDATE jinxed.worker_sessions SET revoked_at = now() WHERE id = $1', [
      own,
    ]);
    await expect(
      acquireRaw(
        { principalId: wk, organizationId: ACME, projectIds: [P], workerSessionId: own },
        T.id,
      ),
    ).rejects.toMatchObject(as42501);
    const late = await createAgent(api.db, 'late');
    await inScope(pool, late, P, async () => undefined);
    await adminQuery(
      api.db,
      "UPDATE jinxed.worker_sessions SET expires_at = now() - interval '1 second', created_at = now() - interval '1 hour' WHERE id = $1",
      [testWorkerOf(late)!.sessionId],
    );
    await expect(
      acquireRaw(
        {
          principalId: late,
          organizationId: ACME,
          projectIds: [P],
          workerSessionId: testWorkerOf(late)!.sessionId,
        },
        T.id,
      ),
    ).rejects.toMatchObject(as42501);
  });

  it('a worker of another organization is refused even with the project in its scope', async () => {
    const foreign = await createAgent(api.db, 'foreign', { org: GLOBEX });
    await expect(
      acquireRaw(
        {
          principalId: foreign,
          organizationId: ACME,
          projectIds: [P],
          workerSessionId: testWorkerOf(foreign)!.sessionId,
        },
        T.id,
      ),
    ).rejects.toMatchObject(as42501);
  });

  it('a DRAINING worker gets no new lease but may keep using its current one; REVOKED loses it', async () => {
    const wk = await createAgent(api.db, 'drainer');
    const lease = (await inScope(pool, wk, P, (s) =>
      engine.acquire(s, { ttlSeconds: 60, taskId: T.id }),
    ))!;
    expect(lease).not.toBeNull();
    const w = testWorkerOf(wk)!;
    await adminQuery(api.db, "UPDATE jinxed.workers SET status = 'DRAINING' WHERE id = $1", [
      w.workerId,
    ]);
    const other = await queued('drain other');
    await expect(
      inScope(pool, wk, P, (s) => engine.acquire(s, { ttlSeconds: 60, taskId: other.id })),
    ).rejects.toMatchObject(as42501);
    await expect(
      inScope(pool, wk, P, (s) => engine.heartbeat(s, lease, 60)),
    ).resolves.toHaveProperty('expiresAt');
    await adminQuery(api.db, "UPDATE jinxed.workers SET status = 'REVOKED' WHERE id = $1", [
      w.workerId,
    ]);
    await expect(inScope(pool, wk, P, (s) => engine.heartbeat(s, lease, 60))).rejects.toMatchObject(
      {
        code: 'CONFLICT',
      },
    );
  });

  it('a lease cannot be used without the session that holds it (no session / enrollment revoked)', async () => {
    const wk = await createAgent(api.db, 'holder');
    const t = await queued('holder target');
    const lease = (await inScope(pool, wk, P, (s) =>
      engine.acquire(s, { ttlSeconds: 60, taskId: t.id }),
    ))!;
    const bare = (fn: (s: Parameters<typeof engine.start>[0]) => Promise<unknown>) =>
      withScope(pool, { principalId: wk, organizationId: ACME, projectIds: [P] }, (q) =>
        fn({ q, organizationId: ACME, projectId: P, actorId: wk }),
      );
    // refused by the lease check or by the DB task guard (no valid worker session → not the holder)
    await expect(bare((s) => engine.start(s, lease))).rejects.toThrow();
    await adminQuery(
      api.db,
      "UPDATE jinxed.worker_project_enrollments SET status = 'REVOKED', revoked_at = now() WHERE worker_id = $1 AND project_id = $2",
      [testWorkerOf(wk)!.workerId, P],
    );
    await expect(inScope(pool, wk, P, (s) => engine.start(s, lease))).rejects.toThrow();
    expect(
      (
        await adminQuery<{ state: string }>(
          api.db,
          'SELECT state FROM jinxed.tasks WHERE id = $1',
          [t.id],
        )
      )[0]!.state,
    ).toBe('ASSIGNED');
    // a report through the revoked enrollment is refused by the database (nothing applied)
    await expect(
      inScope(pool, wk, P, (s) => engine.reportFailure(s, lease, 'INTERNAL')),
    ).rejects.toThrow();
    expect(
      (
        await adminQuery<{ state: string }>(
          api.db,
          'SELECT state FROM jinxed.tasks WHERE id = $1',
          [t.id],
        )
      )[0]!.state,
    ).toBe('ASSIGNED');
  });
});

describe('G05 #3 (DB): the attempt limit is enforced in lease_acquire whoever re-queues', () => {
  it('a holder looping ASSIGNED → RECOVERING → QUEUED gets at most max_retries + 1 attempts; the tick fails it', async () => {
    const wk = await createAgent(api.db, 'requeue-loop');
    const t = await queued('requeue loop');
    expect(t.max_retries).toBe(2);
    let leases = 0;
    for (let i = 0; i < 5; i++) {
      const lease: Lease | null = await inScope(pool, wk, P, (s) =>
        engine.acquire(s, { ttlSeconds: 60, taskId: t.id }),
      );
      if (!lease) break;
      leases++;
      // the holder's own RECOVERING → QUEUED edge (same transaction), immediately eligible again
      await inScope(pool, wk, P, async (s) => {
        const cur = await requireTask(s, t.id, 'update');
        const rec = await transition(s, cur, 'RECOVERING', 'ATTEMPT_TRANSIENT', {
          failureKind: 'TRANSIENT',
        });
        await transition(s, rec, 'QUEUED', 'RETRY_SCHEDULED', { nextEligibleAt: new Date() });
      });
    }
    expect(leases).toBe(3);
    const row = (
      await adminQuery<{ state: string; attempt_count: number }>(
        api.db,
        'SELECT state, attempt_count FROM jinxed.tasks WHERE id = $1',
        [t.id],
      )
    )[0]!;
    expect(row).toEqual({ state: 'QUEUED', attempt_count: 3 });
    const tick = await asSystem(pool, P, (s) => engine.tick(s));
    expect(tick.retryExhausted).toBe(1);
    const after = (
      await adminQuery<{ state: string; failure_kind: string }>(
        api.db,
        'SELECT state, failure_kind FROM jinxed.tasks WHERE id = $1',
        [t.id],
      )
    )[0]!;
    expect(after).toEqual({ state: 'FAILED', failure_kind: 'RETRY_LIMIT_EXCEEDED' });
  });

  it('the scheduler discovers such a project (scheduler_due_projects includes exhausted QUEUED tasks)', async () => {
    const wk = await createAgent(api.db, 'requeue-due');
    const t = await queued('requeue due');
    for (let i = 0; i < 3; i++) {
      await inScope(pool, wk, P, (s) => engine.acquire(s, { ttlSeconds: 60, taskId: t.id }));
      await inScope(pool, wk, P, async (s) => {
        const cur = await requireTask(s, t.id, 'update');
        const rec = await transition(s, cur, 'RECOVERING', 'ATTEMPT_TRANSIENT', {
          failureKind: 'TRANSIENT',
        });
        await transition(s, rec, 'QUEUED', 'RETRY_SCHEDULED', { nextEligibleAt: new Date() });
      });
    }
    const due = await withScope(
      pool,
      { principalId: '00000000-0000-4000-8000-00000000f001' },
      (q) =>
        q.query<{ o_project_id: string }>(
          'SELECT o_project_id FROM jinxed.scheduler_due_projects(500)',
        ),
    );
    expect(due.rows.map((r) => r.o_project_id)).toContain(P);
  });
});

describe('G05 #4 (DB): A_EXECUTION / B_BLIND exclusivity per verification subject, runtime-bound session/zone', () => {
  let S: TaskRow; // executed subject
  let V: TaskRow; // blind verification of S
  let executor: string;
  let verifier: string;
  let vLease: Lease;
  let sLease: Lease;

  beforeAll(async () => {
    executor = await createAgent(api.db, 'executor');
    verifier = await createAgent(api.db, 'verifier');
    S = await queued('subject');
    sLease = (await inScope(pool, executor, P, (s) =>
      engine.acquire(s, { ttlSeconds: 120, taskId: S.id }),
    ))!;
    expect(sLease).not.toBeNull();
    V = await queued('blind verification', { zone: 'B_BLIND', verificationSubjectId: S.id });
  });

  it('a B_BLIND task needs a subject (and an A_EXECUTION task must not have one)', async () => {
    await expect(
      inScope(pool, ALICE, P, (s) =>
        engine.createTask(s, newTask('blind without subject', { zone: 'B_BLIND' })),
      ),
    ).rejects.toMatchObject({ code: '23514' });
  });

  it('the executor of the subject never gets the blind verification of it', async () => {
    const got = await inScope(pool, executor, P, (s) =>
      engine.acquire(s, { ttlSeconds: 60, taskId: V.id }),
    );
    expect(got).toBeNull();
    const any = await inScope(pool, executor, P, (s) => engine.acquire(s, { ttlSeconds: 60 }));
    expect(any?.taskId).not.toBe(V.id);
  });

  it('another worker gets it; afterwards it can never execute that subject', async () => {
    vLease = (await inScope(pool, verifier, P, (s) =>
      engine.acquire(s, { ttlSeconds: 120, taskId: V.id }),
    ))!;
    expect(vLease?.taskId).toBe(V.id);
    const attempt = await adminQuery<{ zone: string }>(
      api.db,
      'SELECT zone FROM jinxed.task_attempts WHERE id = $1',
      [vLease.attemptId],
    );
    expect(attempt[0]!.zone).toBe('B_BLIND');
    // the subject's execution fails transiently and is re-queued: the verifier (has seen B_BLIND of S) never gets the
    // re-execution, a fresh worker does
    await inScope(pool, executor, P, (s) => engine.reportFailure(s, sLease, 'TRANSIENT'));
    await new Promise((r) => setTimeout(r, 20));
    expect(
      await inScope(pool, verifier, P, (s) => engine.acquire(s, { ttlSeconds: 60, taskId: S.id })),
    ).toBeNull();
    const fresh = await createAgent(api.db, 'fresh-executor');
    const again = await inScope(pool, fresh, P, (s) =>
      engine.acquire(s, { ttlSeconds: 60, taskId: S.id }),
    );
    expect(again?.taskId).toBe(S.id);
  });

  it('the context session/zone of a worker is the attempt id + attempt zone — not what the caller declares', async () => {
    const w = testWorkerOf(verifier)!;
    const run = (
      session: { sessionId: string; zone: 'A_EXECUTION' | 'B_BLIND' },
      sql: string,
      params: unknown[],
    ) =>
      withScope(
        pool,
        {
          principalId: verifier,
          organizationId: ACME,
          projectIds: [P],
          workerSessionId: w.sessionId,
          session,
        },
        (q) => q.query(sql, params),
      );
    const open = 'SELECT jinxed.attempt_context_open($1, $2, $3, $4, $5) AS id';
    const args = [ACME, P, V.id, vLease.attemptId, 'scratch'];
    // a declared foreign session namespace, or the right session in the wrong zone → refused
    await expect(run({ sessionId: S.id, zone: 'B_BLIND' }, open, args)).rejects.toMatchObject({
      code: 'JX409',
    });
    await expect(
      run({ sessionId: vLease.attemptId, zone: 'A_EXECUTION' }, open, args),
    ).rejects.toMatchObject({ code: 'JX409' });
    const ok = await run({ sessionId: vLease.attemptId, zone: 'B_BLIND' }, open, args);
    const ctx = ok.rows[0].id as string;
    const ctxRow = await adminQuery<{ zone: string; session_id: string; task_id: string }>(
      api.db,
      'SELECT zone, session_id, task_id FROM jinxed.contexts WHERE id = $1',
      [ctx],
    );
    expect(ctxRow[0]).toEqual({ zone: 'B_BLIND', session_id: vLease.attemptId, task_id: V.id });
    // reading it with any other declared session/zone returns nothing (restrictive RLS on the worker principal)
    const read = 'SELECT id FROM jinxed.contexts WHERE id = $1';
    expect(
      (await run({ sessionId: vLease.attemptId, zone: 'B_BLIND' }, read, [ctx])).rows,
    ).toHaveLength(1);
    expect(
      (await run({ sessionId: vLease.attemptId, zone: 'A_EXECUTION' }, read, [ctx])).rows,
    ).toHaveLength(0);
    expect((await run({ sessionId: S.id, zone: 'B_BLIND' }, read, [ctx])).rows).toHaveLength(0);
  });

  it('the executor cannot be granted (or open) a context in the blind zone of its subject', async () => {
    const w = testWorkerOf(executor)!;
    await expect(
      withScope(
        pool,
        {
          principalId: executor,
          organizationId: ACME,
          projectIds: [P],
          workerSessionId: w.sessionId,
          session: { sessionId: vLease.attemptId, zone: 'B_BLIND' },
        },
        (q) =>
          q.query('SELECT jinxed.attempt_context_open($1, $2, $3, $4, $5)', [
            ACME,
            P,
            V.id,
            vLease.attemptId,
            'steal',
          ]),
      ),
    ).rejects.toMatchObject({ code: 'JX409' });
  });
});

describe('sandbox tier (DB): a worker never leases a task that requires a stronger sandbox', () => {
  it('a process-tier worker gets only tasks marked process (default min tier is container)', async () => {
    const pw = await createAgent(api.db, 'process-tier', { tier: 'process' });
    const strong = await inScope(pool, ALICE, P2, (s) =>
      engine.createTask(s, newTask('needs container')),
    );
    const weak = await inScope(pool, ALICE, P2, (s) =>
      engine.createTask(s, newTask('process ok', { minSandboxTier: 'process' })),
    );
    await asSystem(pool, P2, (s) => engine.tick(s));
    expect(
      await inScope(pool, pw, P2, (s) => engine.acquire(s, { ttlSeconds: 60, taskId: strong.id })),
    ).toBeNull();
    const l = await inScope(pool, pw, P2, (s) => engine.acquire(s, { ttlSeconds: 60 }));
    expect(l?.taskId).toBe(weak.id);
  });
});
