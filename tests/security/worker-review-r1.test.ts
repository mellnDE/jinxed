import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { GatewayError, WorkerGatewayClient, type ReportRequest } from '@jinxed/worker-runtime';
import { SEED } from '../support/api';
import { addMember } from '../support/governance';
import { adminQuery } from '../support/tasks';
import {
  createTask,
  createWorkerTestEnv,
  issueToken,
  projectWithBudget,
  runningSandboxes,
  startWorker,
  taskRow,
  tick,
  waitFor,
  type WorkerTestEnv,
} from '../support/worker';

// WP-05 independent review, round 1: one regression test (group) per finding. BLOCKER 1 / MINOR 12 live in
// tests/security/nats-identities.test.ts, MINOR 7 in tests/security/sandbox-reaping.test.ts, MINOR 5/8/9/11 in unit
// tests (apps/worker/src/config.test.ts, packages/worker-runtime/src/worker-backends.test.ts,
// packages/observability/src/redact.test.ts).

const GATEWAY = '00000000-0000-4000-8000-00000000f002';
let env: WorkerTestEnv;
beforeAll(async () => {
  env = await createWorkerTestEnv();
}, 120_000);
afterAll(async () => {
  await env?.close();
});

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
const denialCount = async (actor: string, reason: string) =>
  (
    await adminQuery<{ n: number }>(
      env.api.db,
      `SELECT count(*)::int AS n FROM jinxed.audit_events WHERE actor_id = $1 AND decision = 'DENY'
         AND $2 = ANY(reason_codes)`,
      [actor, reason],
    )
  )[0]!.n;
const principalOf = async (workerId: string) =>
  (
    await adminQuery<{ principal_id: string }>(
      env.api.db,
      'SELECT principal_id FROM jinxed.workers WHERE id = $1',
      [workerId],
    )
  )[0]!.principal_id;
async function queued(project: string, goal: string) {
  const id = await createTask(env, project, goal);
  await tick(env);
  expect((await taskRow(env, id)).state).toBe('QUEUED');
  return id;
}
const engageKillSwitch = async (project: string) => {
  const r = await env.api
    .as('alice')
    .post(
      `/api/v1/projects/${project}/kill-switch`,
      { engaged: true, reason: 'review r1 drill' },
      { 'if-match': '"0"' },
    );
  expect(r.statusCode, r.body).toBe(200);
};
const succeeded = (
  lease: ReportRequest['lease'],
  over: Partial<ReportRequest> = {},
): ReportRequest => ({
  lease,
  outcome: 'succeeded',
  output: { summary: 'done', artifacts: [], rejectedOutputs: [] },
  criteria: [true, true],
  usage: { tokens: 0, costMicros: 0 },
  ...over,
});
const usageOf = (attemptId: string) =>
  adminQuery<{ charged_tokens: string; usage_known: boolean; source: string }>(
    env.api.db,
    'SELECT charged_tokens::text, usage_known, source FROM jinxed.usage_records WHERE attempt_id = $1',
    [attemptId],
  );

describe('MAJOR 2: the stored result is built by the gateway; worker claims are untrusted data', () => {
  let P: string;
  beforeAll(async () => {
    P = await projectWithBudget(env, 'WP05 r1 report');
  });

  it('reserved keys (trust, provenance, anything unknown) in the report output are rejected (400)', async () => {
    const w = await startWorker(env, await issueToken(env, P), { name: 'r1-forge' });
    await queued(P, 'fake-scenario:success forge');
    const acq = (await w.client.acquire(30, P))!;
    await w.client.start(acq.lease);
    const actor = await principalOf(w.workerId);
    const before = await denialCount(actor, 'REPORT_RESERVED_KEY');
    for (const forged of [
      { trust: 'trusted' },
      { provenance: { fake: false, harness: 'claude-code' } },
      { usage: { charged: 'reported' } },
    ]) {
      const e = await gatewayError(
        w.client.report(
          succeeded(acq.lease, {
            output: { summary: 'x', artifacts: [], rejectedOutputs: [], ...forged } as never,
          }),
        ),
      );
      expect(e).toMatchObject({ status: 400, code: 'VALIDATION_ERROR' });
    }
    expect(await denialCount(actor, 'REPORT_RESERVED_KEY')).toBe(before + 3);
    expect((await taskRow(env, acq.lease.taskId)).state).toBe('RUNNING');
  });

  it('invented artifact refs and refs of ANOTHER attempt are refused (400) and audited', async () => {
    const a = await startWorker(env, await issueToken(env, P), { name: 'r1-art-a' });
    const b = await startWorker(env, await issueToken(env, P), { name: 'r1-art-b' });
    await queued(P, 'fake-scenario:success art-a');
    const acqA = (await a.client.acquire(30, P))!;
    await a.client.start(acqA.lease);
    const own = await a.client.submitArtifact(acqA.lease, {
      name: 'a.txt',
      mimeType: 'text/plain',
      bytes: Buffer.from('from A'),
    });
    await queued(P, 'fake-scenario:success art-b');
    const acqB = (await b.client.acquire(30, P))!;
    await b.client.start(acqB.lease);
    const actorB = await principalOf(b.workerId);
    const before = await denialCount(actorB, 'ARTIFACT_REF_NOT_OF_ATTEMPT');
    for (const refs of [[`artifact:${randomUUID()}`], [own.ref]]) {
      const e = await gatewayError(
        b.client.report(
          succeeded(acqB.lease, {
            output: { summary: 'x', artifacts: refs, rejectedOutputs: [] },
          }),
        ),
      );
      expect(e).toMatchObject({ status: 400, code: 'VALIDATION_ERROR' });
    }
    expect(await denialCount(actorB, 'ARTIFACT_REF_NOT_OF_ATTEMPT')).toBe(before + 2);
    expect(
      await gatewayError(
        b.client.report(
          succeeded(acqB.lease, {
            output: { summary: 'x', artifacts: ['nope'], rejectedOutputs: [] },
          }),
        ),
      ),
    ).toMatchObject({ status: 400 });
    // A's own output is accepted for A.
    const ok = await a.client.report(
      succeeded(acqA.lease, {
        output: { summary: 'x', artifacts: [own.ref], rejectedOutputs: [] },
      }),
    );
    expect(ok.status).toBe('applied');
  });

  it('usage 0 settles at the reservation floor; trust/provenance come from the enrolled worker record', async () => {
    const w = await startWorker(env, await issueToken(env, P), { name: 'r1-usage0' });
    await queued(P, 'fake-scenario:success usage0');
    const acq = (await w.client.acquire(30, P))!;
    await w.client.start(acq.lease);
    expect((await w.client.report(succeeded(acq.lease))).status).toBe('applied');
    expect(await usageOf(acq.lease.attemptId)).toEqual([
      { charged_tokens: '1000', usage_known: false, source: 'worker' },
    ]);
    const t = await taskRow(env, acq.lease.taskId);
    const out = (t.result as { output: Record<string, unknown> }).output;
    expect(out.trust).toBe('untrusted');
    expect(out.provenance).toEqual({
      source: 'worker-gateway',
      workerId: w.workerId,
      attemptId: acq.lease.attemptId,
      harness: 'fake',
      fake: true,
      modelFamily: 'fake:default',
    });
    expect(out.usage).toEqual({
      reported: { tokens: 0, costMicros: 0 },
      charged: 'reservation',
      rule: 'worker-usage-floor-v1',
    });
  });

  it('usage above the reservation is charged as reported; null usage is charged at the reservation', async () => {
    const w = await startWorker(env, await issueToken(env, P), { name: 'r1-usage-hi' });
    await queued(P, 'fake-scenario:success usage-hi');
    const acq = (await w.client.acquire(30, P))!;
    await w.client.start(acq.lease);
    await w.client.report(succeeded(acq.lease, { usage: { tokens: 4321, costMicros: 0 } }));
    expect(await usageOf(acq.lease.attemptId)).toEqual([
      { charged_tokens: '4321', usage_known: true, source: 'worker' },
    ]);
    await queued(P, 'fake-scenario:success usage-null');
    const acq2 = (await w.client.acquire(30, P))!;
    await w.client.start(acq2.lease);
    await w.client.report(succeeded(acq2.lease, { usage: null }));
    expect(await usageOf(acq2.lease.attemptId)).toEqual([
      { charged_tokens: '1000', usage_known: false, source: 'worker' },
    ]);
  });
});

describe('MAJOR 3: the project kill switch is enforced on every worker write', () => {
  it('engaging fences the running lease: the agent stops its sandbox and loses the lease at once', async () => {
    const P = await projectWithBudget(env, 'WP05 r1 kill agent');
    const w = await startWorker(env, await issueToken(env, P), {
      name: 'r1-kill-agent',
      leaseTtlSeconds: 6,
    });
    const id = await queued(P, 'fake-scenario:hang until killed');
    const acq = (await w.client.acquire(6, P))!;
    const run = w.agent.process(acq);
    await waitFor(async () => (await taskRow(env, id)).state === 'RUNNING');
    await waitFor(async () => (await runningSandboxes(w.workerId)).length > 0, 15_000);
    const t0 = Date.now();
    await engageKillSwitch(P);
    const fenced = await adminQuery<{ fenced: boolean }>(
      env.api.db,
      'SELECT lease_expires_at <= now() AS fenced FROM jinxed.task_attempts WHERE id = $1',
      [acq.lease.attemptId],
    );
    expect(fenced).toEqual([{ fenced: true }]); // fenced by the engagement itself (trigger)
    const out = await run;
    expect(out.status).toBe('lease_lost');
    expect(Date.now() - t0).toBeLessThan(8_000);
    expect(await runningSandboxes(w.workerId)).toEqual([]);
    const arts = await adminQuery<{ n: number }>(
      env.api.db,
      'SELECT count(*)::int AS n FROM jinxed.artifact_grants WHERE session_id = $1',
      [acq.lease.attemptId],
    );
    expect(arts[0]!.n).toBe(0);
  }, 60_000);

  it('heartbeat, start, tool invoke, artifact upload and report are refused (409 KILL_SWITCH_ENGAGED, audited); no new lease', async () => {
    const P = await projectWithBudget(env, 'WP05 r1 kill writes');
    const w = await startWorker(env, await issueToken(env, P), { name: 'r1-kill-writes' });
    await queued(P, 'fake-scenario:success kill-a');
    await queued(P, 'fake-scenario:success kill-b');
    const started = (await w.client.acquire(30, P))!;
    await w.client.start(started.lease);
    const fresh = (await w.client.acquire(30, P))!; // acquired, not started
    const actor = await principalOf(w.workerId);
    const before = await denialCount(actor, 'KILL_SWITCH_ENGAGED');
    await engageKillSwitch(P);
    const refused = { status: 409, code: 'CONFLICT' }; // audited with reason KILL_SWITCH_ENGAGED (below)
    expect(await gatewayError(w.client.leaseHeartbeat(started.lease, 30))).toMatchObject(refused);
    expect(await gatewayError(w.client.start(fresh.lease))).toMatchObject(refused);
    expect(
      await gatewayError(w.client.invokeTool(started.lease, 'text.echo', { text: 'hi' })),
    ).toMatchObject(refused);
    expect(
      await gatewayError(
        w.client.submitArtifact(started.lease, {
          name: 'x.txt',
          mimeType: 'text/plain',
          bytes: Buffer.from('x'),
        }),
      ),
    ).toMatchObject(refused);
    expect(await gatewayError(w.client.report(succeeded(started.lease)))).toMatchObject(refused);
    expect(await denialCount(actor, 'KILL_SWITCH_ENGAGED')).toBe(before + 5);
    await queued(P, 'fake-scenario:success kill-c').catch(() => undefined);
    expect(await w.client.acquire(30, P)).toBeNull();
    // Nothing of the refused writes reached the database.
    const arts = await adminQuery<{ n: number }>(
      env.api.db,
      'SELECT count(*)::int AS n FROM jinxed.artifact_grants WHERE session_id = ANY($1::uuid[])',
      [[started.lease.attemptId, fresh.lease.attemptId]],
    );
    expect(arts[0]!.n).toBe(0);
  }, 60_000);

  it('the database refuses lease extension and worker artifact inserts while engaged (defence in depth)', async () => {
    const P = await projectWithBudget(env, 'WP05 r1 kill db');
    const w = await startWorker(env, await issueToken(env, P), { name: 'r1-kill-db' });
    await queued(P, 'fake-scenario:success kill-db');
    const acq = (await w.client.acquire(30, P))!;
    await engageKillSwitch(P);
    await expect(
      adminQuery(
        env.api.db,
        `UPDATE jinxed.task_attempts SET lease_expires_at = now() + interval '1 minute' WHERE id = $1`,
        [acq.lease.attemptId],
      ),
    ).rejects.toMatchObject({ code: 'JX409' });
    const principal = await principalOf(w.workerId);
    await expect(
      adminQuery(
        env.api.db,
        `WITH s AS (SELECT set_config('jinxed.principal_id', $1::text, true) AS v)
         INSERT INTO jinxed.artifacts (id, organization_id, project_id, name, classification, created_by)
         SELECT gen_random_uuid(), $2, $3, 'x', 'internal', $1::uuid FROM s`,
        [principal, SEED.orgs.acme.id, P],
      ),
    ).rejects.toMatchObject({ code: 'JX409' });
  });
});

describe('MAJOR 4: enrollment tokens can be listed and revoked; the issuer is re-checked at redemption', () => {
  let P: string;
  beforeAll(async () => {
    P = await projectWithBudget(env, 'WP05 r1 tokens');
  });
  const list = (as: 'alice' | 'arno' = 'alice', project = P) =>
    env.api.as(as).get(`/api/v1/projects/${project}/worker-enrollment-tokens`);
  const enroll = (token: string) =>
    new WorkerGatewayClient(env.baseUrl).enroll(token, 'r1-tok', { harness: 'fake' });

  it('lists metadata only (never the secret or its hash); revoke needs If-Match, is audited, and the token is refused', async () => {
    const r = await env.api
      .as('alice')
      .post(`/api/v1/projects/${P}/worker-enrollment-tokens`, { sandboxTier: 'container' });
    expect(r.statusCode).toBe(201);
    const { id, token } = r.json() as { id: string; token: string };
    const l = await list();
    expect(l.statusCode).toBe(200);
    const row = (l.json().items as Record<string, unknown>[]).find((t) => t.id === id)!;
    expect(row).toMatchObject({ status: 'ACTIVE', version: 1, harness: 'fake', projectIds: [P] });
    expect(l.body).not.toContain(token);
    expect(l.body).not.toMatch(/token_?hash|[0-9a-f]{64}/i);

    const del = (ifMatch?: string) =>
      env.api
        .as('alice')
        .delete(
          `/api/v1/projects/${P}/worker-enrollment-tokens/${id}`,
          ifMatch ? { 'if-match': ifMatch } : {},
        );
    expect((await del()).statusCode).toBe(400); // If-Match required
    expect((await del('"7"')).statusCode).toBe(409); // stale
    expect((await del('"1"')).statusCode).toBe(204);
    expect((await del('"2"')).statusCode).toBe(409); // already revoked
    const after = (await list()).json().items as Record<string, unknown>[];
    expect(after.find((t) => t.id === id)).toMatchObject({ status: 'REVOKED', version: 2 });
    const audit = await adminQuery<{ n: number }>(
      env.api.db,
      `SELECT count(*)::int AS n FROM jinxed.audit_events
        WHERE action = 'project.workers.enrollment_token_revoke' AND resource_id LIKE '%' || $1`,
      [id],
    );
    expect(audit[0]!.n).toBe(1);
    expect(await gatewayError(enroll(token))).toMatchObject({ status: 403 });
  });

  it('non-managers can neither list nor revoke', async () => {
    const Q = await projectWithBudget(env, 'WP05 r1 tokens contrib');
    await addMember(env.api, Q, 'arno', ['contributor']);
    const r = await env.api
      .as('alice')
      .post(`/api/v1/projects/${Q}/worker-enrollment-tokens`, { sandboxTier: 'container' });
    const id = r.json().id as string;
    expect((await list('arno', Q)).statusCode).toBe(403);
    const d = await env.api
      .as('arno')
      .delete(`/api/v1/projects/${Q}/worker-enrollment-tokens/${id}`, { 'if-match': '"1"' });
    expect(d.statusCode).toBe(403);
  });

  it.each([
    [
      'demoted',
      `UPDATE jinxed.project_memberships SET roles = ARRAY['contributor'] WHERE project_id = $1 AND user_id = $2`,
    ],
    [
      'removed',
      `UPDATE jinxed.project_memberships SET revoked_at = now() WHERE project_id = $1 AND user_id = $2`,
    ],
  ])('a token whose issuer was %s before redemption is refused (403)', async (_n, sql) => {
    const Q = await projectWithBudget(env, `WP05 r1 issuer ${_n}`);
    await addMember(env.api, Q, 'arno', ['project_admin']);
    const r = await env.api
      .as('arno')
      .post(`/api/v1/projects/${Q}/worker-enrollment-tokens`, { sandboxTier: 'container' });
    expect(r.statusCode, r.body).toBe(201);
    const token = r.json().token as string;
    await adminQuery(env.api.db, sql, [Q, SEED.users.arno.id]);
    expect(await gatewayError(enroll(token))).toMatchObject({ status: 403 });
    // a token of a still-authorized issuer works
    expect((await enroll(await issueToken(env, Q))).workerId).toMatch(/^[0-9a-f-]{36}$/);
  });
});

describe('MINOR 6: session rotation before expiry; a 401 is a lost lease / lost session', () => {
  let short: WorkerTestEnv;
  beforeAll(async () => {
    short = await createWorkerTestEnv({ sessionTtlSeconds: 60 });
  }, 120_000);
  afterAll(async () => {
    await short?.close();
  });

  it('run() rotates a session that would expire during the next attempt (once); the old secret is dead', async () => {
    const P = await projectWithBudget(short, 'WP05 r1 rotate');
    const w = await startWorker(short, await issueToken(short, P), { name: 'r1-rotate' });
    expect(w.client.sessionRemainingMs).toBeLessThanOrEqual(60_000);
    const sessions = async () =>
      adminQuery<{ revoked: boolean }>(
        short.api.db,
        'SELECT revoked_at IS NOT NULL AS revoked FROM jinxed.worker_sessions WHERE worker_id = $1 ORDER BY created_at',
        [w.workerId],
      );
    expect(await sessions()).toEqual([{ revoked: false }]);
    // maxRunMs 60 s + 3 x ttl 30 s > the 60 s session: the headroom is capped at 2/3 of the lifetime, so run()
    // rotates once ~20 s after enrollment (not on every poll), well before expiry.
    const ctl = new AbortController();
    const run = w.agent.run(ctl.signal);
    await new Promise((r) => setTimeout(r, 2000));
    expect(await sessions()).toEqual([{ revoked: false }]); // not rotated on every poll
    await waitFor(async () => (await sessions()).length === 2, 30_000, 250);
    await new Promise((r) => setTimeout(r, 1000));
    expect((await sessions()).length).toBe(2); // exactly one rotation
    ctl.abort();
    w.agent.stop();
    await run;
    expect(await sessions()).toEqual([{ revoked: true }, { revoked: false }]);
    expect(w.agent.sessionLost).toBe(false);
    expect((await w.client.heartbeat()).status).toBe('ACTIVE');
  }, 60_000);

  it('a 401 on the lease heartbeat stops the sandbox and abandons the attempt; run() ends with sessionLost', async () => {
    const P = await projectWithBudget(short, 'WP05 r1 401');
    const w = await startWorker(short, await issueToken(short, P), {
      name: 'r1-401',
      leaseTtlSeconds: 6,
    });
    const id = await createTask(short, P, 'fake-scenario:hang until 401');
    await tick(short);
    const acq = (await w.client.acquire(6, P))!;
    expect(acq.lease.taskId).toBe(id);
    const run = w.agent.process(acq);
    await waitFor(async () => (await runningSandboxes(w.workerId)).length > 0, 15_000);
    await adminQuery(
      short.api.db,
      'UPDATE jinxed.worker_sessions SET revoked_at = now() WHERE worker_id = $1',
      [w.workerId],
    );
    const t0 = Date.now();
    const out = await run;
    expect(out.status).toBe('lease_lost');
    expect(Date.now() - t0).toBeLessThan(8_000);
    expect(await runningSandboxes(w.workerId)).toEqual([]);
    expect(await w.agent.run()).toBe(0); // first call is refused with 401 → stops
    expect(w.agent.sessionLost).toBe(true);
  }, 60_000);
});

describe('MINOR 10: unauthenticated failures are rate-limited and their audit is sampled + aggregated', () => {
  let lim: WorkerTestEnv;
  beforeAll(async () => {
    lim = await createWorkerTestEnv({
      unauthenticated: { windowMs: 1500, auditPerWindow: 2, maxFailuresPerWindow: 5 },
    });
  }, 120_000);
  afterAll(async () => {
    await lim?.close();
  });

  it('first N audited individually, the rest counted, then 429 without database work; one aggregate per window', async () => {
    const hit = () =>
      fetch(`${lim.baseUrl}/api/v1/worker/heartbeat`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: '{}',
      });
    const res = [];
    for (let i = 0; i < 8; i++) res.push(await hit());
    expect(res.map((r) => r.status)).toEqual([401, 401, 401, 401, 401, 429, 429, 429]);
    const ids = res.map((r) => r.headers.get('x-request-id')!);
    const audited = await adminQuery<{ correlation_id: string }>(
      lim.api.db,
      `SELECT correlation_id::text FROM jinxed.audit_events
        WHERE actor_id = $1 AND correlation_id = ANY($2::uuid[])`,
      [GATEWAY, ids],
    );
    expect(audited.map((a) => a.correlation_id).sort()).toEqual(ids.slice(0, 2).sort());
    // The window closes; the periodic flush writes ONE aggregated event with the counts.
    const log = await waitFor(
      async () =>
        lim.api.logs.find((l) => l.msg === 'worker.unauthenticated_failures_aggregated') as
          Record<string, unknown> | undefined,
      10_000,
      200,
    );
    expect(log).toMatchObject({
      failures: 5,
      suppressed: 3,
      blocked: 3,
      reasons: { WORKER_SESSION_MISSING: 5 },
    });
    const agg = await adminQuery<{ n: number }>(
      lim.api.db,
      `SELECT count(*)::int AS n FROM jinxed.audit_events WHERE actor_id = $1
         AND 'UNAUTHENTICATED_FAILURES_AGGREGATED' = ANY(reason_codes) AND resource_id = $2`,
      [GATEWAY, `worker:unauthenticated-source:${log.source as string}`],
    );
    expect(agg[0]!.n).toBeGreaterThanOrEqual(1);
    expect(JSON.stringify(log)).not.toContain('127.0.0.1'); // pseudonymous source only
    // After the window the IP may try again (401, audited again).
    expect((await hit()).status).toBe(401);
  }, 30_000);
});

describe('review round 2 (MAJOR): anonymous failures never lock out authenticated workers on the same IP', () => {
  let tight: WorkerTestEnv;
  beforeAll(async () => {
    // REAL tight limits (not the relaxed test default): 2 audited, blocked after 5 failures per 60 s window.
    tight = await createWorkerTestEnv({
      unauthenticated: { windowMs: 60_000, auditPerWindow: 2, maxFailuresPerWindow: 5 },
    });
  }, 120_000);
  afterAll(async () => {
    await tight?.close();
  });

  it("a flooder on the worker's IP is blocked (429, missing AND well-formed unknown tokens) while the worker keeps working", async () => {
    const P = await projectWithBudget(tight, 'WP05 r2 shared ip');
    // The worker enrolls first (enrollment itself is an unauthenticated request and subject to the block).
    const w = await startWorker(tight, await issueToken(tight, P), { name: 'r2-shared-ip' });
    const flood = (authorization?: string) =>
      fetch(`${tight.baseUrl}/api/v1/worker/heartbeat`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          ...(authorization ? { authorization } : {}),
        },
        body: '{}',
      }).then((r) => r.status);
    const unknown = `Bearer ${['jxw', 'B'.repeat(43)].join('_')}`;
    const statuses: number[] = [];
    for (let i = 0; i < 4; i++) statuses.push(await flood());
    for (let i = 0; i < 4; i++) statuses.push(await flood(unknown));
    expect(statuses).toEqual([401, 401, 401, 401, 401, 429, 429, 429]);
    expect(await flood('Bearer nope')).toBe(429);
    // The authenticated worker on the SAME IP (127.0.0.1) is unaffected: heartbeat, lease, full attempt.
    expect((await w.client.heartbeat()).status).toBe('ACTIVE');
    const id = await createTask(tight, P, 'fake-scenario:success shared ip');
    await tick(tight);
    const acq = (await w.client.acquire(30, P))!;
    expect(acq.lease.taskId).toBe(id);
    const interleaved = Promise.all(Array.from({ length: 10 }, () => flood(unknown)));
    const out = await w.agent.process(acq);
    expect(await interleaved).toEqual(Array(10).fill(429));
    expect(out.status).toBe('reported');
    expect((await taskRow(tight, id)).state).toBe('VERIFYING');
    // Enrollment from the blocked IP waits for the window (documented); it never affects enrolled workers.
    const e = await fetch(`${tight.baseUrl}/api/v1/worker/enroll`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ token: 'x', name: 'n', capabilities: {} }),
    });
    expect(e.status).toBe(429);
  }, 60_000);
});
