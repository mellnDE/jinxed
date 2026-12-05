import { createHash } from 'node:crypto';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { GatewayError, WorkerGatewayClient, type LeaseRefBody } from '@jinxed/worker-runtime';
import { DEV_USER_HEADER } from '@jinxed/identity';
import { SEED } from '../support/api';
import { adminQuery } from '../support/tasks';
import {
  cancelOpenTasks,
  createTask,
  createWorkerTestEnv,
  issueToken,
  projectWithBudget,
  runningSandboxes,
  settleVerification,
  startReviewers,
  startWorker,
  taskRow,
  tick,
  waitFor,
  type TestWorker,
  type WorkerTestEnv,
} from '../support/worker';

// WP-05 / G05 obligation 1 at the PROTOCOL level, plus cancellation and stale fencing on the real worker path.
// Leases are issued only to authenticated, registered and enrolled worker sessions; user credentials and worker
// sessions never cross; every refusal is audited.
const GATEWAY = '00000000-0000-4000-8000-00000000f002';
let env: WorkerTestEnv;
let P1: string;
let P2: string;
let G: string; // Globex project (other organization)
let w1: TestWorker;
beforeAll(async () => {
  env = await createWorkerTestEnv();
  P1 = await projectWithBudget(env, 'WP05 sec P1');
  P2 = await projectWithBudget(env, 'WP05 sec P2');
  G = await projectWithBudget(env, 'WP05 sec globex', { owner: 'bob' });
  w1 = await startWorker(env, await issueToken(env, P1), { name: 'sec-w1' });
}, 120_000);
afterEach(async () => {
  await cancelOpenTasks(env, P1);
  await cancelOpenTasks(env, P2);
  await cancelOpenTasks(env, G, 'bob');
});
afterAll(async () => {
  await env?.close();
});

const raw = (path: string, body: unknown, headers: Record<string, string> = {}) =>
  fetch(`${env.baseUrl}/api/v1/worker${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body: JSON.stringify(body),
  });
const denials = (actor: string, reason: string) =>
  adminQuery<{ n: number }>(
    env.api.db,
    `SELECT count(*)::int AS n FROM jinxed.audit_events WHERE actor_id = $1 AND decision = 'DENY'
       AND $2 = ANY(reason_codes)`,
    [actor, reason],
  ).then((r) => r[0]!.n);
const principalOf = async (workerId: string) =>
  (
    await adminQuery<{ principal_id: string }>(
      env.api.db,
      'SELECT principal_id FROM jinxed.workers WHERE id = $1',
      [workerId],
    )
  )[0]!.principal_id;
const gatewayError = async (p: Promise<unknown>) => {
  try {
    await p;
    return null;
  } catch (e) {
    return e instanceof GatewayError
      ? { status: e.status, code: e.code, reason: e.reason }
      : String(e);
  }
};
async function queued(project: string, goal: string, as: 'alice' | 'bob' = 'alice') {
  const id = await createTask(env, project, goal, {}, as);
  await tick(env);
  expect((await taskRow(env, id)).state).toBe('QUEUED');
  return id;
}

describe('authentication separation (worker gateway vs user API)', () => {
  it('no / malformed / unknown session → 401, audited in the gateway stream', async () => {
    const before = await denials(GATEWAY, 'WORKER_SESSION_MISSING');
    expect((await raw('/heartbeat', {})).status).toBe(401);
    expect((await raw('/heartbeat', {}, { authorization: 'Bearer nope' })).status).toBe(401);
    expect(await denials(GATEWAY, 'WORKER_SESSION_MISSING')).toBe(before + 2);
    const unknown = `jxw_${'A'.repeat(43)}`;
    expect((await raw('/heartbeat', {}, { authorization: `Bearer ${unknown}` })).status).toBe(401);
    expect(await denials(GATEWAY, 'WORKER_SESSION_INVALID')).toBeGreaterThanOrEqual(1);
  });

  it('a user credential (dev header) is not accepted on worker routes', async () => {
    const r = await raw(
      '/leases',
      { ttlSeconds: 30 },
      { [DEV_USER_HEADER]: SEED.users.alice.subject },
    );
    expect(r.status).toBe(401);
  });

  it('a worker session is not accepted on user routes', async () => {
    const res = await raw('/enroll', {
      token: await issueToken(env, P1),
      name: 'sec-sep',
      capabilities: { harness: 'fake' }, // WP-06: must equal the token's grant
    });
    const session = ((await res.json()) as { session: { token: string } }).session.token as string;
    const r = await env.api.app.inject({
      method: 'GET',
      url: `/api/v1/projects/${P1}`,
      headers: { authorization: `Bearer ${session}` },
    });
    expect(r.statusCode).toBe(401);
  });
});

describe('enrollment', () => {
  it('a token is single-use, hashed at rest, shown once; refusals are a generic audited 403', async () => {
    const token = await issueToken(env, P1);
    const stored = await adminQuery<{ token_hash: string }>(
      env.api.db,
      'SELECT token_hash FROM jinxed.worker_enrollment_tokens WHERE token_hash = $1',
      [createHash('sha256').update(token).digest('hex')],
    );
    expect(stored).toHaveLength(1);
    const plain = await adminQuery<{ n: number }>(
      env.api.db,
      `SELECT count(*)::int AS n FROM jinxed.worker_enrollment_tokens WHERE token_hash = $1
         OR position($1 in project_ids::text) > 0`,
      [token],
    );
    expect(plain[0]!.n).toBe(0);
    const first = await raw('/enroll', { token, name: 'once', capabilities: { harness: 'fake' } });
    expect(first.status).toBe(201);
    const session = ((await first.json()) as { session: { token: string } }).session
      .token as string;
    const sess = await adminQuery<{ n: number }>(
      env.api.db,
      'SELECT count(*)::int AS n FROM jinxed.worker_sessions WHERE token_hash = $1',
      [session],
    );
    expect(sess[0]!.n).toBe(0); // the session secret is stored only as its hash
    const before = await denials(GATEWAY, 'ENROLLMENT_REFUSED');
    const again = await raw('/enroll', { token, name: 'twice', capabilities: { harness: 'fake' } });
    expect(again.status).toBe(403);
    const unknown = await raw('/enroll', {
      token: `jxe_${'B'.repeat(43)}`,
      name: 'unknown',
      capabilities: { harness: 'fake' },
    });
    expect(unknown.status).toBe(403);
    expect(((await unknown.json()) as { error: { message: string } }).error.message).toBe(
      ((await again.json()) as { error: { message: string } }).error.message,
    );
    expect(await denials(GATEWAY, 'ENROLLMENT_REFUSED')).toBe(before + 2);
  });

  it('an expired token is refused', async () => {
    const token = await issueToken(env, P1);
    await adminQuery(
      env.api.db,
      "UPDATE jinxed.worker_enrollment_tokens SET expires_at = now() - interval '1 second', created_at = now() - interval '1 hour' WHERE token_hash = $1",
      [createHash('sha256').update(token).digest('hex')],
    );
    expect(
      (await raw('/enroll', { token, name: 'late', capabilities: { harness: 'fake' } })).status,
    ).toBe(403);
  });

  it('only project owners/admins issue tokens; other orgs see 404; a replay never repeats the secret', async () => {
    await env.api.as('alice').post(`/api/v1/projects/${P1}/members`, {
      userId: SEED.users.arno.id,
      roles: ['contributor'],
    });
    const contributor = await env.api
      .as('arno')
      .post(`/api/v1/projects/${P1}/worker-enrollment-tokens`, { sandboxTier: 'container' });
    expect(contributor.statusCode).toBe(403);
    const foreign = await env.api
      .as('bob')
      .post(`/api/v1/projects/${P1}/worker-enrollment-tokens`, { sandboxTier: 'container' });
    expect(foreign.statusCode).toBe(404);
    const key = `replay-${Date.now()}`;
    const a = await env.api
      .as('alice')
      .post(
        `/api/v1/projects/${P1}/worker-enrollment-tokens`,
        { sandboxTier: 'container' },
        { 'idempotency-key': key },
      );
    const b = await env.api
      .as('alice')
      .post(
        `/api/v1/projects/${P1}/worker-enrollment-tokens`,
        { sandboxTier: 'container' },
        { 'idempotency-key': key },
      );
    expect(a.json().token).toMatch(/^jxe_/);
    expect(b.headers['idempotent-replayed']).toBe('true');
    expect(b.json()).toMatchObject({ id: a.json().id, token: null });
    const stored = await adminQuery<{ n: number }>(
      env.api.db,
      'SELECT count(*)::int AS n FROM jinxed.idempotency_keys WHERE response_body::text LIKE $1',
      [`%${a.json().token as string}%`],
    );
    expect(stored[0]!.n).toBe(0);
  });
});

describe('G05 #1: leases only for the enrolled projects of an authenticated worker session', () => {
  it('a worker enrolled in P1 can neither acquire in P2 nor in another organization (404, audited)', async () => {
    await queued(P2, 'fake-scenario:success p2 task');
    const before = await denials(await principalOf(w1.workerId), 'WORKER_NOT_ENROLLED');
    expect(await gatewayError(w1.client.acquire(30, P2))).toMatchObject({ status: 404 });
    expect(await gatewayError(w1.client.acquire(30, G))).toMatchObject({ status: 404 });
    expect(await denials(await principalOf(w1.workerId), 'WORKER_NOT_ENROLLED')).toBe(before + 2);
    // without a project hint, only enrolled projects are scanned: P2's queued task stays untouched
    expect(await w1.client.acquire(30)).toBeNull();
  });

  it('a forged lease of another project / attempt is refused (404) — ids from the request are never trusted', async () => {
    const w2 = await startWorker(env, await issueToken(env, P2), { name: 'sec-w2' });
    await queued(P2, 'fake-scenario:success forged');
    const acq = (await w2.client.acquire(30, P2))!;
    expect(acq).not.toBeNull();
    const forged: LeaseRefBody = { ...acq.lease };
    expect(await gatewayError(w1.client.leaseHeartbeat(forged, 30))).toMatchObject({ status: 404 });
    expect(
      await gatewayError(
        w1.client.report({
          lease: forged,
          outcome: 'failed',
          failureKind: 'INTERNAL',
          usage: null,
        }),
      ),
    ).toMatchObject({ status: 404 });
    // the same ids presented under w1's own enrolled project do not match any of w1's attempts
    expect(
      await gatewayError(w1.client.leaseHeartbeat({ ...forged, projectId: P1 }, 30)),
    ).toMatchObject({ status: 404 });
    await w2.agent.process(acq);
    expect((await taskRow(env, acq.lease.taskId)).state).toBe('VERIFYING');
  }, 60_000);

  it('removing the worker from a project ends its lease there and blocks new ones', async () => {
    const w = await startWorker(env, await issueToken(env, P1), { name: 'sec-unenroll' });
    const id = await queued(P1, 'fake-scenario:success unenroll');
    const acq = (await w.client.acquire(30, P1))!;
    expect(acq.lease.taskId).toBe(id);
    const url = `/api/v1/projects/${P1}/workers/${w.workerId}`;
    expect((await env.api.as('alice').delete(url)).statusCode).toBe(400); // If-Match required
    const stale = await env.api.as('alice').delete(url, { 'if-match': '"99"' });
    expect(stale.statusCode, stale.body).toBe(409);
    const del = await env.api.as('alice').delete(url, { 'if-match': '"1"' });
    expect(del.statusCode, del.body).toBe(204);
    expect(await gatewayError(w.client.leaseHeartbeat(acq.lease, 30))).toMatchObject({
      status: 404,
    });
    expect(await gatewayError(w.client.acquire(30, P1))).toMatchObject({ status: 404 });
    await tick(env); // expired lease → LEASE_LOST → retry
    const t = await taskRow(env, id);
    expect([t.state, t.failure_kind]).toEqual(['QUEUED', 'LEASE_LOST']);
  });

  it('revoking a worker (org admin) kills its session immediately and recovers its lease', async () => {
    const w = await startWorker(env, await issueToken(env, P1), { name: 'sec-revoke' });
    await queued(P1, 'fake-scenario:success revoke');
    const acq = (await w.client.acquire(30, P1))!;
    expect(acq).not.toBeNull();
    const list = await env.api.as('alice').get(`/api/v1/orgs/${SEED.orgs.acme.id}/workers`);
    const row = (list.json().items as { id: string; version: number }[]).find(
      (x) => x.id === w.workerId,
    )!;
    const rev = await env.api
      .as('alice')
      .post(
        `/api/v1/orgs/${SEED.orgs.acme.id}/workers/${w.workerId}/status`,
        { status: 'REVOKED' },
        { 'if-match': `"${row.version}"` },
      );
    expect(rev.statusCode, rev.body).toBe(200);
    expect(rev.json().status).toBe('REVOKED');
    expect(await gatewayError(w.client.heartbeat())).toMatchObject({ status: 401 });
    expect(await gatewayError(w.client.leaseHeartbeat(acq.lease, 30))).toMatchObject({
      status: 401,
    });
    await tick(env);
    expect((await taskRow(env, acq.lease.taskId)).failure_kind).toBe('LEASE_LOST');
  });

  it('a drained worker gets no new leases but keeps serving its current one', async () => {
    const w = await startWorker(env, await issueToken(env, P1), { name: 'sec-drain' });
    await queued(P1, 'fake-scenario:success drain-1');
    const acq = (await w.client.acquire(30, P1))!;
    expect(acq).not.toBeNull();
    await queued(P1, 'fake-scenario:success drain-2');
    const list = await env.api.as('alice').get(`/api/v1/orgs/${SEED.orgs.acme.id}/workers`);
    const row = (list.json().items as { id: string; version: number }[]).find(
      (x) => x.id === w.workerId,
    )!;
    const r = await env.api
      .as('alice')
      .post(
        `/api/v1/orgs/${SEED.orgs.acme.id}/workers/${w.workerId}/status`,
        { status: 'DRAINING' },
        { 'if-match': `"${row.version}"` },
      );
    expect(r.statusCode).toBe(200);
    expect((await w.client.heartbeat()).status).toBe('DRAINING');
    expect(await w.client.acquire(30, P1)).toBeNull();
    expect(await w.client.leaseHeartbeat(acq.lease, 30)).toHaveProperty('expiresAt');
    await w.agent.process(acq);
  }, 60_000);

  it('session rotation revokes the previous secret', async () => {
    const c = new WorkerGatewayClient(env.baseUrl);
    const token = await issueToken(env, P1);
    const res = await raw('/enroll', { token, name: 'rotator', capabilities: { harness: 'fake' } });
    const old = ((await res.json()) as { session: { token: string } }).session.token as string;
    c.setSession(old);
    await c.rotateSession();
    expect((await c.heartbeat()).status).toBe('ACTIVE');
    expect((await raw('/heartbeat', {}, { authorization: `Bearer ${old}` })).status).toBe(401);
  });
});

describe('cancellation propagation and stale fencing', () => {
  it('cancelling a running task stops the worker: heartbeat 409 → sandbox killed, nothing submitted', async () => {
    const w = await startWorker(env, await issueToken(env, P1), {
      name: 'sec-cancel',
      leaseTtlSeconds: 6,
    });
    const id = await queued(P1, 'fake-scenario:hang until cancelled');
    const acq = (await w.client.acquire(6, P1))!;
    expect(acq.lease.taskId).toBe(id);
    const run = w.agent.process(acq);
    await waitFor(async () => (await taskRow(env, id)).state === 'RUNNING');
    await waitFor(async () => (await runningSandboxes(w.workerId)).length > 0, 15_000);
    const t = await taskRow(env, id);
    const c = await env.api
      .as('alice')
      .post(`/api/v1/projects/${P1}/tasks/${id}/cancel`, undefined, {
        'if-match': `"${t.version}"`,
      });
    expect(c.statusCode, c.body).toBe(200);
    const t0 = Date.now();
    const out = await run;
    expect(out.status).toBe('lease_lost');
    expect(Date.now() - t0).toBeLessThan(8_000); // heartbeat every ttl/3 = 2 s
    expect(await runningSandboxes(w.workerId)).toEqual([]);
    const after = await taskRow(env, id);
    expect(after.state).toBe('CANCELLED');
    const att = await adminQuery<{ status: string }>(
      env.api.db,
      'SELECT status FROM jinxed.task_attempts WHERE task_id = $1',
      [id],
    );
    expect(att).toEqual([{ status: 'CANCELLED' }]);
    const arts = await adminQuery<{ n: number }>(
      env.api.db,
      `SELECT count(*)::int AS n FROM jinxed.artifact_grants WHERE session_id = $1`,
      [acq.lease.attemptId],
    );
    expect(arts[0]!.n).toBe(0);
  }, 60_000);

  it('a worker with a stale fencing token is rejected everywhere; its late result is quarantined', async () => {
    const a = await startWorker(env, await issueToken(env, P1), { name: 'sec-stale-a' });
    const b = await startWorker(env, await issueToken(env, P1), { name: 'sec-stale-b' });
    const id = await queued(P1, 'fake-scenario:success stale');
    const old = (await a.client.acquire(5, P1))!;
    expect(old.lease.taskId).toBe(id);
    await a.client.start(old.lease);
    // WP-08: an independent reviewer takes the subject's blind review (frozen snapshot only) meanwhile
    const revs = await startReviewers(env, P1); // two reviewers + the project's Co-Orchestrator worker
    const rev = revs[0];
    await tick(env);
    const blind = await rev!.agent.runOnce();
    expect(blind?.taskId).toBeDefined();
    expect(blind!.taskId).not.toBe(id);
    await new Promise((r) => setTimeout(r, 5_500)); // lease expires
    await tick(env); // LEASE_LOST → fenced (epoch bump) → retry
    const fresh = await waitFor(async () => b.client.acquire(30, P1), 20_000, 250);
    expect(fresh.lease.taskId).toBe(id);
    expect(BigInt(fresh.lease.fencingToken)).toBeGreaterThan(BigInt(old.lease.fencingToken));
    expect(await gatewayError(a.client.leaseHeartbeat(old.lease, 30))).toMatchObject({
      status: 409,
    });
    expect(await gatewayError(a.client.start(old.lease))).toMatchObject({ status: 409 });
    expect(
      await gatewayError(
        a.client.submitArtifact(old.lease, {
          name: 'late.txt',
          mimeType: 'text/plain',
          bytes: Buffer.from('late'),
        }),
      ),
    ).toMatchObject({ status: 409 });
    expect(
      await gatewayError(a.client.invokeTool(old.lease, 'workspace.echo', { text: 'x' })),
    ).toMatchObject({
      status: 409,
    });
    const late = await a.client.report({
      lease: old.lease,
      outcome: 'succeeded',
      output: { summary: 'late', artifacts: [], rejectedOutputs: [] },
      criteria: [true, true],
      usage: null,
    });
    expect(late.status).toBe('quarantined');
    const q = await adminQuery<{ n: number }>(
      env.api.db,
      'SELECT count(*)::int AS n FROM jinxed.quarantined_results WHERE task_id = $1',
      [id],
    );
    expect(q[0]!.n).toBe(1);
    // every refused use of the old lease is audited in the stale worker's own stream
    expect(
      await denials(await principalOf(a.workerId), 'LEASE_STALE_TOKEN'),
    ).toBeGreaterThanOrEqual(4);
    const done = await b.agent.process(fresh);
    expect(done).toMatchObject({ status: 'reported', reportedOutcome: 'succeeded' });
    expect((await settleVerification(env, id, revs)).state).toBe('COMPLETED');
  }, 90_000);
});

describe('cross-project worker isolation under concurrency', () => {
  it('two projects run in parallel on their own workers without any bleed', async () => {
    const wa = await startWorker(env, await issueToken(env, P1), { name: 'par-a' });
    const wb = await startWorker(env, await issueToken(env, P2), { name: 'par-b' });
    const ta = await queued(P1, 'fake-scenario:success parallel A');
    const tb = await queued(P2, 'fake-scenario:success parallel B');
    const [oa, ob] = await Promise.all([wa.agent.runOnce(), wb.agent.runOnce()]);
    expect(oa?.taskId).toBe(ta);
    expect(ob?.taskId).toBe(tb);
    const rows = await adminQuery<{ task_id: string; project_id: string; worker_id: string }>(
      env.api.db,
      'SELECT task_id, project_id, worker_id FROM jinxed.task_attempts WHERE task_id = ANY($1)',
      [[ta, tb]],
    );
    expect(rows).toEqual(
      expect.arrayContaining([
        { task_id: ta, project_id: P1, worker_id: wa.workerId },
        { task_id: tb, project_id: P2, worker_id: wb.workerId },
      ]),
    );
    const grants = await adminQuery<{ project_id: string; principal_id: string }>(
      env.api.db,
      `SELECT g.project_id, g.principal_id FROM jinxed.artifact_grants g
       JOIN jinxed.task_attempts a ON a.id = g.session_id WHERE a.task_id = ANY($1)`,
      [[ta, tb]],
    );
    const pa = await principalOf(wa.workerId);
    const pb = await principalOf(wb.workerId);
    for (const g of grants) {
      expect(g.project_id === P1 ? pa : pb).toBe(g.principal_id);
    }
    expect(grants.length).toBe(4);
  }, 60_000);
});
