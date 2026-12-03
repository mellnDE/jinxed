import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createTestApi, newKey, type TestApi } from '../support/api';
import { activeProject, addMember } from '../support/governance';
import { adminQuery } from '../support/tasks';

// WP-04 REST surface (spec §15): budget + tasks + delegate|cancel|retry + dependencies. Idempotency-Key, If-Match,
// typed errors, and every engine refusal recorded as an audited denial (the request transaction rolls back).
let api: TestApi;
let P: string;
beforeAll(async () => {
  api = await createTestApi();
  P = await activeProject(api, 'Tasks API');
  await addMember(api, P, 'vera', ['viewer']);
  await addMember(api, P, 'arno', ['contributor']);
}, 60_000);
afterAll(async () => {
  await api?.close();
});

const body = (title: string, tokens = 100, extra: Record<string, unknown> = {}) => ({
  title,
  kind: 'general',
  input: { goal: `goal ${title}` },
  acceptanceCriteria: ['done'],
  budget: { tokens, costMicros: 0 },
  ...extra,
});
const post = (
  who: 'alice' | 'arno' | 'vera' | 'bob',
  path: string,
  b: unknown,
  h: Record<string, string> = {},
) => api.as(who).post(`/api/v1/projects/${P}${path}`, b, { 'idempotency-key': newKey(), ...h });
const denials = async (reason: string) =>
  (
    await adminQuery<{ n: number }>(
      api.db,
      "SELECT count(*)::int AS n FROM jinxed.audit_events WHERE project_id = $1 AND decision = 'DENY' AND $2 = ANY(reason_codes)",
      [P, reason],
    )
  )[0]!.n;

describe('budget API', () => {
  it('owner creates (If-Match "0") and updates (current version); no budget yet → task create refused', async () => {
    expect((await api.as('alice').get(`/api/v1/projects/${P}/budget`)).statusCode).toBe(404);
    const early = await post('alice', '/tasks', body('early'));
    expect(early.statusCode).toBe(409);
    expect(early.json().error.details.reason).toBe('BUDGET_NOT_CONFIGURED');

    const c = await api
      .as('alice')
      .put(
        `/api/v1/projects/${P}/budget`,
        { limit: { tokens: 1000, costMicros: 0 } },
        { 'if-match': '"0"' },
      );
    expect(c.statusCode, c.body).toBe(200);
    expect(c.headers.etag).toBe('"1"');
    expect(c.json()).toMatchObject({
      limit: { tokens: 1000 },
      remaining: { tokens: 1000 },
      status: 'OPEN',
    });
    expect(
      (
        await api
          .as('alice')
          .put(
            `/api/v1/projects/${P}/budget`,
            { limit: { tokens: 5, costMicros: 0 } },
            { 'if-match': '"0"' },
          )
      ).statusCode,
    ).toBe(409);
    const u = await api
      .as('alice')
      .put(
        `/api/v1/projects/${P}/budget`,
        { limit: { tokens: 2000, costMicros: 0 }, quotas: { maxParallel: 2 } },
        { 'if-match': '"1"' },
      );
    expect(u.statusCode, u.body).toBe(200);
    expect(u.json()).toMatchObject({ version: 2, quotas: { maxParallel: 2 } });
    const g = await api.as('vera').get(`/api/v1/projects/${P}/budget`);
    expect(g.statusCode).toBe(200);
    expect(g.headers.etag).toBe('"2"');
  });

  it('only owner/admin manage the budget (contributor/viewer 403, audited); invalid amounts are rejected', async () => {
    for (const who of ['arno', 'vera'] as const) {
      const r = await api
        .as(who)
        .put(
          `/api/v1/projects/${P}/budget`,
          { limit: { tokens: 9e9, costMicros: 0 } },
          { 'if-match': '"2"' },
        );
      expect(r.statusCode).toBe(403);
    }
    expect(await denials('AUTHZ_ROLE_REQUIRED')).toBeGreaterThanOrEqual(2);
    const bad = await api
      .as('alice')
      .put(
        `/api/v1/projects/${P}/budget`,
        { limit: { tokens: -1, costMicros: 0 } },
        { 'if-match': '"2"' },
      );
    expect(bad.statusCode).toBe(400);
  });
});

describe('tasks API', () => {
  let A: { id: string; version: number };
  let B: { id: string };
  it('creates a task (READY, ETag, budget reserved); Idempotency-Key replays; GET + list', async () => {
    const key = newKey();
    const r = await api
      .as('arno')
      .post(`/api/v1/projects/${P}/tasks`, body('A', 300), { 'idempotency-key': key });
    expect(r.statusCode, r.body).toBe(201);
    A = r.json();
    expect(r.json()).toMatchObject({ state: 'READY', depth: 0, origin: 'api', projectId: P });
    expect(r.headers.etag).toBe(`"${A.version}"`);
    const again = await api
      .as('arno')
      .post(`/api/v1/projects/${P}/tasks`, body('A', 300), { 'idempotency-key': key });
    expect(again.statusCode).toBe(201);
    expect(again.headers['idempotent-replayed']).toBe('true');
    expect(again.json().id).toBe(A.id);
    const g = await api.as('vera').get(`/api/v1/projects/${P}/tasks/${A.id}`);
    expect(g.statusCode).toBe(200);
    expect(g.headers.etag).toBe(`"${A.version}"`);
    const budget = (await api.as('alice').get(`/api/v1/projects/${P}/budget`)).json();
    expect(budget.reserved.tokens).toBe(300);
    B = (await post('alice', '/tasks', body('B', 100))).json();
    const list = await api.as('vera').get(`/api/v1/projects/${P}/tasks?state=READY&limit=1`);
    expect(list.statusCode).toBe(200);
    expect(list.json().items).toHaveLength(1);
    expect(list.json().nextCursor).not.toBeNull();
  });

  it('a viewer cannot create, cancel or retry (403, audited)', async () => {
    expect((await post('vera', '/tasks', body('v'))).statusCode).toBe(403);
    expect(
      (await post('vera', `/tasks/${A.id}/cancel`, undefined, { 'if-match': `"${A.version}"` }))
        .statusCode,
    ).toBe(403);
  });

  it('a task budget beyond the project remainder → 402 BUDGET_EXCEEDED, nothing persisted, denial audited', async () => {
    const before = await denials('BUDGET_EXCEEDED');
    const r = await post('alice', '/tasks', body('huge', 1_000_000));
    expect(r.statusCode).toBe(402);
    expect(r.json().error.code).toBe('BUDGET_EXCEEDED');
    expect(await denials('BUDGET_EXCEEDED')).toBe(before + 1);
    const n = await adminQuery(
      api.db,
      "SELECT 1 FROM jinxed.tasks WHERE project_id = $1 AND title = 'huge'",
      [P],
    );
    expect(n).toHaveLength(0);
  });

  it('dependencies: a cycle is refused with 409 DAG_CYCLE (audited); a foreign task id is not found', async () => {
    const C = (await post('alice', '/tasks', body('C', 10, { submit: false }))).json();
    const D = (await post('alice', '/tasks', body('D', 10, { submit: false }))).json();
    expect(
      (await post('alice', `/tasks/${C.id}/dependencies`, { dependsOnTaskId: D.id })).statusCode,
    ).toBe(200);
    const cyc = await post('alice', `/tasks/${D.id}/dependencies`, { dependsOnTaskId: C.id });
    expect(cyc.statusCode).toBe(409);
    expect(cyc.json().error.details.reason).toBe('DAG_CYCLE');
    expect(await denials('DAG_CYCLE')).toBe(1);
    expect(
      (await api.as('alice').get(`/api/v1/projects/${P}/tasks/${crypto.randomUUID()}`)).statusCode,
    ).toBe(404);
  });

  it('delegate creates a depth-1 child funded from the parent; capability escalation is refused', async () => {
    const child = await post('alice', `/tasks/${A.id}/delegate`, body('child', 50));
    expect(child.statusCode, child.body).toBe(201);
    expect(child.json()).toMatchObject({ depth: 1, parentTaskId: A.id, rootTaskId: A.id });
    const esc = await post(
      'alice',
      `/tasks/${A.id}/delegate`,
      body('esc', 5, { requestedCapabilities: ['pr.merge'] }),
    );
    expect(esc.statusCode).toBe(403);
    expect(esc.json().error.details.reason).toBe('CAPABILITY_NOT_INHERITED');
  });

  it('cancel needs the current If-Match, cascades to the child, releases the budget; cancelled is final', async () => {
    const cur = (await api.as('alice').get(`/api/v1/projects/${P}/tasks/${A.id}`)).json();
    const stale = await post('alice', `/tasks/${A.id}/cancel`, undefined, {
      'if-match': `"${cur.version - 1}"`,
    });
    expect(stale.statusCode).toBe(409);
    expect((await post('alice', `/tasks/${A.id}/cancel`, undefined)).statusCode).toBe(400); // If-Match required
    const ok = await post('arno', `/tasks/${A.id}/cancel`, undefined, {
      'if-match': `"${cur.version}"`,
    });
    expect(ok.statusCode, ok.body).toBe(200);
    expect(ok.json().state).toBe('CANCELLED');
    const kids = (await api.as('alice').get(`/api/v1/projects/${P}/tasks?state=CANCELLED`)).json()
      .items;
    expect(kids.map((t: { title: string }) => t.title).sort()).toEqual(['A', 'child']);
    const again = await post('alice', `/tasks/${A.id}/cancel`, undefined, {
      'if-match': `"${ok.json().version}"`,
    });
    expect(again.statusCode).toBe(409);
    expect(again.json().error.details.reason).toBe('TASK_TERMINAL');
    const retry = await post('alice', `/tasks/${A.id}/retry`, undefined, {
      'if-match': `"${ok.json().version}"`,
    });
    expect(retry.statusCode).toBe(409);
    const budget = (await api.as('alice').get(`/api/v1/projects/${P}/budget`)).json();
    expect(B.id).toBeTruthy();
    expect(budget.reserved.tokens).toBe(100 + 10 + 10); // B + C + D remain reserved; A and its child released
  });
});
