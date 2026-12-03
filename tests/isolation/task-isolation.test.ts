import { setTimeout as sleep } from 'node:timers/promises';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { SEED } from '@jinxed/persistence';
import { createTestApi, parseSse, type TestApi } from '../support/api';
import { activeProject, addMember } from '../support/governance';
import { adminQuery, inScope, engine, ALICE, ACME } from '../support/tasks';

// WP-04 isolation: tasks, budgets, dependencies, events and bus subjects never cross org/project boundaries —
// through the API (404, no enumeration), through RLS (direct runtime-role SQL), and through SSE.
let api: TestApi;
let P: string; // alice (Acme)
let Q: string; // alice (Acme), second project
let G: string; // bob (Globex)
const tasks: Record<string, string> = {};
const BOB = SEED.users.bob.id;
const GLOBEX = SEED.orgs.globex.id;

const budget = (who: 'alice' | 'bob', pid: string) =>
  api
    .as(who)
    .put(
      `/api/v1/projects/${pid}/budget`,
      { limit: { tokens: 10_000, costMicros: 0 } },
      { 'if-match': '"0"' },
    );
const create = async (who: 'alice' | 'bob', pid: string, title: string) => {
  const r = await api.as(who).post(`/api/v1/projects/${pid}/tasks`, {
    title,
    kind: 'general',
    input: { goal: title },
    acceptanceCriteria: ['c'],
    budget: { tokens: 10, costMicros: 0 },
  });
  expect(r.statusCode, r.body).toBe(201);
  return r.json().id as string;
};

beforeAll(async () => {
  api = await createTestApi({
    sse: { pollIntervalMs: 50, maxStreamMs: 1200, maxStreamsPerPrincipal: 3 },
  });
  P = await activeProject(api, 'Iso P');
  Q = await activeProject(api, 'Iso Q');
  G = await activeProject(api, 'Iso G', 'bob', SEED.workspaces.globex.id);
  for (const [w, p] of [
    ['alice', P],
    ['alice', Q],
    ['bob', G],
  ] as const)
    expect((await budget(w, p)).statusCode).toBe(200);
  tasks.P = await create('alice', P, 'p-task');
  tasks.Q = await create('alice', Q, 'q-task');
  tasks.G = await create('bob', G, 'g-task');
  await addMember(api, P, 'vera', ['viewer']);
}, 60_000);
afterAll(async () => {
  await api?.close();
});

describe('API: tasks/budgets of other orgs and projects are indistinguishable from missing ones', () => {
  it('bob (Globex) gets 404 on every Acme task/budget route; nina (no membership) too; anonymous 401', async () => {
    for (const who of ['bob', 'nina'] as const) {
      const c = api.as(who);
      expect((await c.get(`/api/v1/projects/${P}/tasks`)).statusCode).toBe(404);
      expect((await c.get(`/api/v1/projects/${P}/tasks/${tasks.P}`)).statusCode).toBe(404);
      expect((await c.get(`/api/v1/projects/${P}/budget`)).statusCode).toBe(404);
      expect(
        (
          await c.post(`/api/v1/projects/${P}/tasks/${tasks.P}/cancel`, undefined, {
            'if-match': '"2"',
          })
        ).statusCode,
      ).toBe(404);
      expect(
        (
          await c.put(
            `/api/v1/projects/${P}/budget`,
            { limit: { tokens: 1, costMicros: 0 } },
            { 'if-match': '"1"' },
          )
        ).statusCode,
      ).toBe(404);
    }
    expect((await api.anonymous.get(`/api/v1/projects/${P}/tasks`)).statusCode).toBe(401);
  });

  it('a task id of project Q (or of Globex) addressed through project P is NOT_FOUND for every operation', async () => {
    const a = api.as('alice');
    for (const foreign of [tasks.Q, tasks.G]) {
      expect((await a.get(`/api/v1/projects/${P}/tasks/${foreign}`)).statusCode).toBe(404);
      expect(
        (
          await a.post(`/api/v1/projects/${P}/tasks/${foreign}/cancel`, undefined, {
            'if-match': '"2"',
          })
        ).statusCode,
      ).toBe(404);
      expect(
        (
          await a.post(`/api/v1/projects/${P}/tasks/${foreign}/retry`, undefined, {
            'if-match': '"2"',
          })
        ).statusCode,
      ).toBe(404);
      const del = await a.post(`/api/v1/projects/${P}/tasks/${foreign}/delegate`, {
        title: 'x',
        kind: 'general',
        input: { goal: 'x' },
        acceptanceCriteria: ['c'],
        budget: { tokens: 1, costMicros: 0 },
      });
      expect(del.statusCode).toBe(404);
      // cross-project dependency: refused, nothing written
      const dep = await a.post(`/api/v1/projects/${P}/tasks/${tasks.P}/dependencies`, {
        dependsOnTaskId: foreign,
      });
      expect(dep.statusCode).toBe(404);
    }
    expect(
      await adminQuery(api.db, 'SELECT 1 FROM jinxed.task_dependencies WHERE project_id = $1', [P]),
    ).toHaveLength(0);
    const list = (await a.get(`/api/v1/projects/${P}/tasks`))
      .json()
      .items.map((t: { id: string }) => t.id);
    expect(list).toEqual([tasks.P]);
    // the foreign tasks are untouched
    const st = await adminQuery<{ state: string }>(
      api.db,
      'SELECT state FROM jinxed.tasks WHERE id = ANY($1)',
      [[tasks.Q, tasks.G]],
    );
    expect(st.map((s) => s.state)).toEqual(['READY', 'READY']);
  });

  it('a viewer reads tasks but cannot write them through the API or directly in the database', async () => {
    expect((await api.as('vera').get(`/api/v1/projects/${P}/tasks/${tasks.P}`)).statusCode).toBe(
      200,
    );
    const r = await inScope(api.db.appPool, SEED.users.vera.id, P, (s) =>
      s.q.query(
        `UPDATE jinxed.tasks SET state = 'CANCELLED', version = version + 1 WHERE id = $1`,
        [tasks.P],
      ),
    );
    expect(r.rowCount).toBe(0);
    await expect(
      inScope(api.db.appPool, SEED.users.vera.id, P, (s) =>
        s.q.query(
          `INSERT INTO jinxed.task_dependencies (organization_id, project_id, task_id, depends_on_task_id, created_by)
           VALUES ($1, $2, $3, $3, $4)`,
          [ACME, P, tasks.P, SEED.users.vera.id],
        ),
      ),
    ).rejects.toThrow(/row-level security/);
  });
});

describe('RLS: the runtime role sees and writes only its scope', () => {
  it('in project P scope, nothing of Q or Globex is visible (tasks, budgets, outbox, events, transitions)', async () => {
    const seen = await inScope(api.db.appPool, ALICE, P, async (s) => {
      const out: Record<string, number> = {};
      for (const t of [
        'tasks',
        'budgets',
        'outbox',
        'task_transitions',
        'project_events',
        'budget_reservations',
      ]) {
        out[t] = (
          await s.q.query(`SELECT 1 FROM jinxed.${t} WHERE project_id = ANY($1::uuid[])`, [[Q, G]])
        ).rowCount!;
      }
      return out;
    });
    expect(Object.values(seen).every((n) => n === 0)).toBe(true);
    // and the same rows exist (sanity: the filter, not emptiness, hides them)
    expect(
      (
        await adminQuery(api.db, 'SELECT 1 FROM jinxed.tasks WHERE project_id = ANY($1::uuid[])', [
          [Q, G],
        ])
      ).length,
    ).toBe(2);
  });

  it('a raw cross-project dependency is refused by the composite same-project FK', async () => {
    await expect(
      inScope(api.db.appPool, ALICE, P, (s) =>
        s.q.query(
          `INSERT INTO jinxed.task_dependencies (organization_id, project_id, task_id, depends_on_task_id, created_by)
           VALUES ($1, $2, $3, $4, $5)`,
          [ACME, P, tasks.P, tasks.Q, ALICE],
        ),
      ),
    ).rejects.toThrow(/foreign key/);
  });

  it('an outbox row is pinned to its scope (CHECKs), and the runtime role cannot write the outbox at all', async () => {
    const sql = `INSERT INTO jinxed.outbox (id, organization_id, project_id, stream, subject, event_type, envelope)
           VALUES ($1::uuid, $2::uuid, $3::uuid, 'task', $4, 'task.state_changed',
                   jsonb_build_object('eventId', $1::text, 'organizationId', $2::text, 'projectId', $5::text,
                                      'type', 'task.state_changed'))`;
    // 0012: outbox rows come only from the definer triggers — the runtime role has no INSERT privilege.
    await expect(
      inScope(api.db.appPool, ALICE, P, (s) =>
        s.q.query(sql, [crypto.randomUUID(), ACME, P, `jinxed.${ACME}.${P}.task`, P]),
      ),
    ).rejects.toMatchObject({ code: '42501' });
    // The scope CHECKs still hold for every writer (checked here with the admin role, which bypasses RLS only).
    const insert = (subject: string, envProject: string) =>
      adminQuery(api.db, sql, [crypto.randomUUID(), ACME, P, subject, envProject]);
    // a row of P that would be published on Globex's subject
    await expect(insert(`jinxed.${GLOBEX}.${G}.task`, P)).rejects.toThrow(/check constraint/);
    // a row of P whose envelope claims project Q
    await expect(insert(`jinxed.${ACME}.${P}.task`, Q)).rejects.toThrow(/check constraint/);
    const subj = await adminQuery<{ subject: string; organization_id: string; project_id: string }>(
      api.db,
      'SELECT subject, organization_id, project_id FROM jinxed.outbox WHERE project_id = ANY($1::uuid[])',
      [[P, Q, G]],
    );
    expect(subj.length).toBeGreaterThan(0);
    for (const r of subj)
      expect(r.subject.startsWith(`jinxed.${r.organization_id}.${r.project_id}.`)).toBe(true);
  });

  it('the engine refuses to act on a foreign task even if called with its id', async () => {
    await expect(
      inScope(api.db.appPool, ALICE, P, (s) => engine.cancel(s, tasks.Q!, null)),
    ).rejects.toMatchObject({
      code: 'NOT_FOUND',
    });
    await expect(
      inScope(api.db.appPool, BOB, G, (s) => engine.addDependency(s, tasks.G!, tasks.P!), GLOBEX),
    ).rejects.toMatchObject({ code: 'NOT_FOUND' });
  });
});

describe('SSE: task events stay in their project', () => {
  it("alice's stream on P carries P's task events only, while Q and Globex tasks change concurrently", async () => {
    const stream = api.as('alice').get(`/api/v1/projects/${P}/events`, { 'last-event-id': '0' });
    await sleep(150);
    await create('alice', Q, 'q-during');
    await create('bob', G, 'g-during');
    await create('alice', P, 'p-during');
    const r = await stream;
    expect(r.statusCode).toBe(200);
    const events = parseSse(r.body)
      .filter((f) => f.event !== 'end')
      .map((f) => JSON.parse(f.data!));
    const taskEvents = events.filter((e) => e.type === 'task.state_changed');
    expect(taskEvents.length).toBeGreaterThanOrEqual(2);
    for (const e of events) expect(e.projectId).toBe(P);
    expect(r.body).not.toContain(Q);
    expect(r.body).not.toContain(G);
    expect(r.body).not.toContain(tasks.Q);
    expect(r.body).not.toContain(tasks.G);
  });
});
