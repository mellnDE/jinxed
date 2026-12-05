import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { SEED } from '@jinxed/persistence';
import { newKey, parseSse } from '../support/api';
import { addMember } from '../support/governance';
import { adminQuery } from '../support/tasks';
import {
  createTask,
  createWorkerTestEnv,
  issueToken,
  projectWithBudget,
  settleVerification,
  startReviewers,
  startWorker,
  tick,
  type TestWorker,
  type WorkerTestEnv,
} from '../support/worker';

// WP-09 read models on the real path (API → scheduler/verification loops → workers with the FakeHarness in the docker
// sandbox → Postgres): sessions, Deep Inspection, task graph, global aggregates and the audit trail. Every number the
// UI shows is compared with the database (admin connection) — nothing is estimated or invented.
let env: WorkerTestEnv;
let P: string;
let Q: string;
let subject: string;
let exec: TestWorker;
let reviewers: TestWorker[];
beforeAll(async () => {
  env = await createWorkerTestEnv();
  P = await projectWithBudget(env, 'WP09 Read Models');
  Q = await projectWithBudget(env, 'WP09 Queued Only');
  exec = await startWorker(env, await issueToken(env, P, 'container'), { name: 'wp09-exec' });
  reviewers = await startReviewers(env, P);
  subject = await createTask(env, P, 'fake-scenario:success wp09 read models');
  await tick(env);
  expect(await exec.agent.runOnce()).toMatchObject({ taskId: subject, taskState: 'VERIFYING' });
  const t = await settleVerification(env, subject, reviewers);
  expect(t.state).toBe('COMPLETED');
  // a second project whose task stays QUEUED (no worker) — the global KPIs must show it as queued, not running
  await createTask(env, Q, 'queued only');
  await tick(env);
  await addMember(env.api, P, 'arno', ['contributor']);
}, 240_000);
afterAll(async () => {
  await env?.close();
});

const get = (user: 'alice' | 'arno' | 'bob' | 'vera', url: string) => env.api.as(user).get(url);

describe('WP-09 sessions and Deep Inspection', () => {
  it('lists every attempt of the project as a session with its zone role and the (fake) worker', async () => {
    const r = await get('alice', `/api/v1/projects/${P}/sessions`);
    expect(r.statusCode, r.body).toBe(200);
    const items = r.json().items as {
      id: string;
      role: string;
      zone: string;
      status: string;
      taskId: string;
      worker: { fake: boolean; harness: string } | null;
    }[];
    const db = await adminQuery<{ id: string }>(
      env.api.db,
      'SELECT id FROM jinxed.task_attempts WHERE project_id = $1',
      [P],
    );
    expect(new Set(items.map((i) => i.id))).toEqual(new Set(db.map((d) => d.id)));
    expect(new Set(items.map((i) => i.role))).toEqual(
      new Set(['executor', 'blind_reviewer', 'adversarial_reviewer', 'arbiter']),
    );
    // alice manages the project → she may read the worker registry; every worker is the FAKE harness
    expect(items.every((i) => i.worker?.fake === true && i.worker.harness === 'fake')).toBe(true);
    // a contributor may not read the worker registry (RLS): the worker is null, not guessed
    const arno = (await get('arno', `/api/v1/projects/${P}/sessions`)).json().items as {
      worker: unknown;
    }[];
    expect(arno.length).toBe(items.length);
    expect(arno.every((i) => i.worker === null)).toBe(true);
  });

  it('the executor session detail binds timeline, usage and verification to the database rows', async () => {
    const list = (await get('alice', `/api/v1/projects/${P}/sessions?taskId=${subject}`)).json()
      .items as { id: string }[];
    expect(list).toHaveLength(1);
    const r = await get('alice', `/api/v1/projects/${P}/sessions/${list[0]!.id}`);
    expect(r.statusCode, r.body).toBe(200);
    const d = r.json();
    expect(d.session).toMatchObject({ taskId: subject, role: 'executor', status: 'SUCCEEDED' });
    const labels = (d.timeline as { label: string; kind: string }[]).map((x) => x.label);
    expect(labels).toContain('RUNNING → VERIFYING');
    expect(labels).toContain('ACCEPTED → COMPLETED');
    expect(labels.indexOf('∅ → DRAFT')).toBeLessThan(labels.indexOf('DRAFT → READY'));
    expect(labels.some((l) => l.startsWith('attempt 1'))).toBe(true);
    // timeline is ordered
    const at = (d.timeline as { at: string }[]).map((x) => x.at);
    expect([...at].sort()).toEqual(at);
    // usage: identical to the usage_records of the attempt; unknown usage is counted, never estimated as actual
    const u = await adminQuery<{ records: number; known: number; est: string | null }>(
      env.api.db,
      `SELECT count(*)::int AS records, count(*) FILTER (WHERE usage_known)::int AS known,
              sum(estimated_tokens)::text AS est
         FROM jinxed.usage_records WHERE attempt_id = $1`,
      [list[0]!.id],
    );
    expect(d.usage.totals.records).toBe(u[0]!.records);
    expect(d.usage.totals.knownRecords).toBe(u[0]!.known);
    expect(d.usage.totals.unknownRecords).toBe(u[0]!.records - u[0]!.known);
    expect(d.usage.totals.estimated.tokens).toBe(Number(u[0]!.est ?? 0));
    expect(d.usage.providerPriceRevision).toBeNull();
    expect(d.context.modelContextUsage).toBeNull();
    // verification: the subject run, decided ACCEPTED after the blind lock
    expect(d.verification).toEqual([
      expect.objectContaining({
        relation: 'subject',
        status: 'DECIDED',
        outcome: 'ACCEPTED',
        blindLocked: true,
      }),
    ]);
    // redaction by construction: no message payload, no tool parameters, no task input in the detail
    const raw = JSON.stringify(d);
    expect(raw).not.toContain('"payload"');
    expect(raw).not.toContain('"input"');
  });

  it('task graph: verification edges from the subject to its B/C/D review tasks', async () => {
    const r = await get('alice', `/api/v1/projects/${P}/task-graph`);
    expect(r.statusCode, r.body).toBe(200);
    const g = r.json() as {
      nodes: { id: string; nodeType: string }[];
      edges: { from: string; to: string; type: string }[];
    };
    const types = new Set(g.nodes.map((x) => x.nodeType));
    for (const t of ['execution', 'blind_review', 'adversarial_review', 'arbitration'])
      expect(types).toContain(t);
    const fromSubject = g.edges.filter((e) => e.from === subject && e.type === 'verification');
    expect(fromSubject.length).toBe(g.nodes.length - 1);
  });

  it('audit trail: owner sees it; a contributor is refused (403), a non-member gets 404', async () => {
    const ok = await get('alice', `/api/v1/projects/${P}/audit/events?limit=500`);
    expect(ok.statusCode, ok.body).toBe(200);
    expect((ok.json().items as { action: string }[]).map((i) => i.action)).toContain(
      'project.activate',
    );
    expect(ok.body).not.toContain('"details"');
    expect((await get('arno', `/api/v1/projects/${P}/audit/events`)).statusCode).toBe(403);
    expect((await get('bob', `/api/v1/projects/${P}/audit/events`)).statusCode).toBe(404);
  });
});

describe('WP-09 global aggregates', () => {
  it('totals equal the database over the caller’s member projects only', async () => {
    const r = await get('alice', '/api/v1/global/overview');
    expect(r.statusCode, r.body).toBe(200);
    const o = r.json();
    const alice = SEED.users.alice.id;
    expect(o.principal).toEqual({ id: alice, kind: 'human' });
    const member = await adminQuery<{ project_id: string }>(
      env.api.db,
      `SELECT project_id FROM jinxed.project_memberships WHERE user_id = $1 AND revoked_at IS NULL`,
      [alice],
    );
    const ids = member.map((m) => m.project_id);
    const tasks = await adminQuery<{ state: string; c: number }>(
      env.api.db,
      `SELECT state, count(*)::int AS c FROM jinxed.tasks WHERE project_id = ANY($1::uuid[]) GROUP BY state`,
      [ids],
    );
    expect(o.totals.tasks).toEqual(Object.fromEntries(tasks.map((t) => [t.state, t.c])));
    expect(o.totals.memberProjects).toBe(ids.length);
    const active = await adminQuery<{ c: number }>(
      env.api.db,
      `SELECT count(*)::int AS c FROM jinxed.projects WHERE id = ANY($1::uuid[]) AND lifecycle = 'ACTIVE'`,
      [ids],
    );
    expect(o.totals.activeProjects).toBe(active[0]!.c);
    expect(o.totals.tasks.QUEUED).toBeGreaterThanOrEqual(1);
    expect(o.totals.verification.accepted).toBeGreaterThanOrEqual(1);
    const p = (o.portfolio as { id: string; aggregates: { tasks: { total: number } } }[]).find(
      (x) => x.id === P,
    );
    const pt = await adminQuery<{ c: number }>(
      env.api.db,
      'SELECT count(*)::int AS c FROM jinxed.tasks WHERE project_id = $1',
      [P],
    );
    expect(p?.aggregates.tasks.total).toBe(pt[0]!.c);
    const q = (
      o.portfolio as { id: string; aggregates: { oldestQueuedSeconds: number | null } }[]
    ).find((x) => x.id === Q);
    expect(q?.aggregates.oldestQueuedSeconds).not.toBeNull();
  });

  it('a contributor’s totals never include projects it is not a member of; bob sees no Acme id', async () => {
    const arno = (await get('arno', '/api/v1/global/overview')).json();
    const ids = (arno.portfolio as { id: string }[]).map((p) => p.id).sort();
    expect(ids).toEqual([P, SEED.projects.acmeResearch.id].sort());
    expect(ids).not.toContain(Q);
    const bob = await get('bob', '/api/v1/global/overview');
    for (const id of [P, Q, SEED.projects.acmeApp.id, SEED.orgs.acme.id])
      expect(bob.body).not.toContain(id);
    const bobActivity = await get('bob', '/api/v1/global/activity?limit=200');
    const bobSessions = await get('bob', '/api/v1/global/sessions?limit=200');
    for (const body of [bobActivity.body, bobSessions.body]) expect(body).not.toContain(P);
    expect((await get('bob', `/api/v1/global/activity?projectId=${P}`)).statusCode).toBe(404);
  });

  it('global sessions and activity return metadata of member projects (no event payloads)', async () => {
    const s = (await get('alice', '/api/v1/global/sessions?limit=200')).json().items as {
      projectId: string;
    }[];
    expect(s.some((x) => x.projectId === P)).toBe(true);
    const a = await get('alice', `/api/v1/global/activity?projectId=${P}&typePrefix=task.`);
    expect(a.statusCode, a.body).toBe(200);
    const items = a.json().items as { type: string; projectId: string }[];
    expect(items.length).toBeGreaterThan(0);
    expect(items.every((i) => i.type.startsWith('task.') && i.projectId === P)).toBe(true);
    expect(a.body).not.toContain('"payload"');
  });

  it('an org owner without membership gets directory metadata only (aggregates null, no content)', async () => {
    const alice = env.api.as('alice');
    const created = await alice.post(
      `/api/v1/workspaces/${SEED.workspaces.acme.id}/projects`,
      { name: 'WP09 Owner Excluded', goal: 'wp09-secret-goal' },
      { 'idempotency-key': newKey() },
    );
    const id = created.json().id as string;
    await alice.post(`/api/v1/projects/${id}/members`, {
      userId: SEED.users.vera.id,
      roles: ['project_owner'],
    });
    const rev = await env.api
      .as('vera')
      .delete(`/api/v1/projects/${id}/members/${SEED.users.alice.id}`, { 'if-match': '1' });
    expect(rev.statusCode).toBe(204);
    const o = (await get('alice', '/api/v1/global/overview')).json();
    const entry = (o.portfolio as { id: string }[]).find((x) => x.id === id);
    expect(entry).toMatchObject({ access: 'metadata', aggregates: null, myRoles: [] });
    expect(JSON.stringify(o)).not.toContain('wp09-secret-goal');
    expect(o.totals.metadataOnlyProjects).toBeGreaterThanOrEqual(1);
    // vera is now the member: her portfolio has it with aggregates
    const v = (await get('vera', '/api/v1/global/overview')).json();
    expect(
      (v.portfolio as { id: string; access: string }[]).find((x) => x.id === id),
    ).toMatchObject({ access: 'member' });
  });
});

// Runs last: it adds a task to P (earlier tests count P's tasks).
describe('WP-09 review round 1', () => {
  it('review M2: the Context tab counts the task\u2019s input artifact references (engine key inputArtifactRefs)', async () => {
    const refs = [`artifact:${crypto.randomUUID()}`, `artifact:${crypto.randomUUID()}@1`];
    const id = await createTask(env, P, 'fake-scenario:success wp09 refs', {
      inputArtifactRefs: refs,
    });
    const stored = await adminQuery<{ n: number }>(
      env.api.db,
      `SELECT jsonb_array_length(input->'inputArtifactRefs')::int AS n FROM jinxed.tasks WHERE id = $1`,
      [id],
    );
    expect(stored[0]!.n).toBe(2);
    await tick(env);
    expect(await exec.agent.runOnce()).toMatchObject({ taskId: id });
    const list = (await get('alice', `/api/v1/projects/${P}/sessions?taskId=${id}`)).json()
      .items as {
      id: string;
    }[];
    expect(list).toHaveLength(1);
    const d = (await get('alice', `/api/v1/projects/${P}/sessions/${list[0]!.id}`)).json();
    expect(d.context.inputArtifactRefs).toBe(2);
    expect(d.task.acceptanceCriteria).toBe(2);
    // the attempt's own reservations are bound to it (not a constant empty list)
    const res = await adminQuery<{ c: number }>(
      env.api.db,
      'SELECT count(*)::int AS c FROM jinxed.budget_reservations WHERE attempt_id = $1',
      [list[0]!.id],
    );
    expect(d.usage.reservations).toHaveLength(res[0]!.c);
    await settleVerification(env, id, reviewers);
  }, 120_000);
});

describe('WP-09 review round 1: event order (SSE and global activity)', () => {
  it('replays in numeric seq order once each and resumes right after Last-Event-ID (past seq 9)', async () => {
    const seqs = (
      await adminQuery<{ s: string }>(
        env.api.db,
        'SELECT seq::text AS s FROM jinxed.project_events WHERE project_id = $1 ORDER BY seq',
        [P],
      )
    ).map((r) => Number(r.s));
    expect(seqs.length).toBeGreaterThan(11); // the lexicographic regression needs ids past 9
    const ids = (body: string) =>
      parseSse(body)
        .filter((f) => f.id !== undefined)
        .map((f) => Number(f.id));
    const full = await env.api.as('alice').get(`/api/v1/projects/${P}/events`, {
      'last-event-id': '0',
    });
    expect(full.statusCode).toBe(200);
    expect(ids(full.body)).toEqual(seqs);
    const resumed = await env.api.as('alice').get(`/api/v1/projects/${P}/events`, {
      'last-event-id': '9',
    });
    expect(ids(resumed.body)).toEqual(seqs.filter((s) => s > 9));
    // global activity: newest first, numeric tiebreak
    const act = (await get('alice', `/api/v1/global/activity?projectId=${P}&limit=200`)).json()
      .items as { seq: number; occurredAt: string }[];
    for (let i = 1; i < act.length; i++) {
      const [p, c] = [act[i - 1]!, act[i]!];
      expect(p.occurredAt > c.occurredAt || (p.occurredAt === c.occurredAt && p.seq > c.seq)).toBe(
        true,
      );
    }
  });
});
