import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createTestApi, newKey, SEED, type TestApi } from '../support/api';
import { activeProject } from '../support/governance';
import { adminQuery, setBudget } from '../support/tasks';

// WP-09 review round 2 (m4): an Idempotency-Key reused with a DIFFERENT body is refused as a conflict on every
// mutation the web app sends with a rendered (stable) key — it never replays the first result, and never applies the
// second body. The same key with the same body replays (no duplicate).
let api: TestApi;
let P: string;
beforeAll(async () => {
  api = await createTestApi();
  P = await activeProject(api, 'wp09 idempotency reuse');
  await setBudget(api.db.appPool, P, 1_000_000);
}, 120_000);
afterAll(async () => {
  await api?.close();
});

type Res = Awaited<ReturnType<ReturnType<TestApi['as']>['post']>>;
type Send = (key: string, variant: 0 | 1) => Promise<Res>;

async function reuse(name: string, send: Send, ok: number) {
  const key = newKey();
  const first = await send(key, 0);
  expect(first.statusCode, `${name}: ${first.body}`).toBe(ok);
  const replay = await send(key, 0);
  expect(replay.statusCode, `${name} replay: ${replay.body}`).toBe(ok);
  expect(replay.headers['idempotent-replayed'], name).toBe('true');
  expect(replay.json(), name).toEqual(first.json());
  const other = await send(key, 1);
  expect(other.statusCode, `${name} different body: ${other.body}`).toBe(409);
  expect((other.json() as { error: { code: string } }).error.code, name).toBe('CONFLICT');
  return first;
}

describe('m4: same Idempotency-Key + different body → 409 CONFLICT, nothing applied', () => {
  it('members, task creation, budget, agent definitions, role assignments', async () => {
    const alice = api.as('alice');
    // add member (the second body names another user: that user must NOT be added)
    await reuse(
      'members',
      (key, v) =>
        alice.post(
          `/api/v1/projects/${P}/members`,
          { userId: [SEED.users.arno.id, SEED.users.vera.id][v], roles: ['viewer'] },
          { 'idempotency-key': key },
        ),
      201,
    );
    const veraMember = await adminQuery(
      api.db,
      'SELECT 1 FROM jinxed.project_memberships WHERE project_id = $1 AND user_id = $2',
      [P, SEED.users.vera.id],
    );
    expect(veraMember).toHaveLength(0);

    // task creation (exactly one task with the first title; none with the second)
    const task = (title: string) => ({
      title,
      kind: 'general',
      input: { goal: title },
      acceptanceCriteria: ['fake criterion'],
      budget: { tokens: 1_000, costMicros: 0 },
      submit: false,
    });
    await reuse(
      'tasks',
      (key, v) =>
        alice.post(`/api/v1/projects/${P}/tasks`, task(['idem task A', 'idem task B'][v]!), {
          'idempotency-key': key,
        }),
      201,
    );
    const titles = await adminQuery<{ title: string }>(
      api.db,
      `SELECT title FROM jinxed.tasks WHERE project_id = $1 AND title LIKE 'idem task %'`,
      [P],
    );
    expect(titles.map((t) => t.title)).toEqual(['idem task A']);

    // budget (If-Match + key): the reused key with another limit is refused before any version check
    const budget = (await alice.get(`/api/v1/projects/${P}/budget`)).json() as { version: number };
    await reuse(
      'budget',
      (key, v) =>
        alice.put(
          `/api/v1/projects/${P}/budget`,
          { limit: { tokens: [500_000, 900_000][v]!, costMicros: 0 } },
          { 'idempotency-key': key, 'if-match': `"${budget.version}"` },
        ),
      200,
    );
    expect(
      ((await alice.get(`/api/v1/projects/${P}/budget`)).json() as { limit: { tokens: number } })
        .limit.tokens,
    ).toBe(500_000);

    // agent definition (org level)
    const ref = `idem-def-${newKey().slice(0, 8)}`.toLowerCase();
    await reuse(
      'agent-definitions',
      (key, v) =>
        alice.post(
          `/api/v1/orgs/${SEED.orgs.acme.id}/agent-definitions`,
          {
            ref,
            harness: 'fake',
            modelFamily: ['fake-family-a', 'fake-family-b'][v],
            trustLevel: 'standard',
            capabilities: [],
            regions: ['eu'],
          },
          { 'idempotency-key': key },
        ),
      201,
    );

    // role assignment
    await reuse(
      'agent-assignments',
      (key, v) =>
        alice.post(
          `/api/v1/projects/${P}/agent-assignments`,
          { role: (['researcher', 'qa'] as const)[v], mode: 'DYNAMIC' },
          { 'idempotency-key': key },
        ),
      201,
    );
    const roles = await adminQuery<{ role: string }>(
      api.db,
      `SELECT role FROM jinxed.agent_assignments WHERE project_id = $1 AND role IN ('researcher', 'qa')`,
      [P],
    );
    expect(roles.map((r) => r.role)).toEqual(['researcher']);
  });

  it('governance (broker key): a loosening policy binding resubmitted with another document is refused', async () => {
    const alice = api.as('alice');
    const doc = (action: string) => ({
      level: 'project',
      name: 'idem-allow',
      document: {
        schemaVersion: 1,
        rules: [{ id: 'a', effect: 'ALLOW', actions: [action], reasonCode: 'LOCAL_ALLOW' }],
      },
    });
    const key = newKey();
    const first = await alice.post(`/api/v1/projects/${P}/policy/bindings`, doc('fake.one'), {
      'idempotency-key': key,
    });
    expect(first.statusCode, first.body).toBe(202);
    const other = await alice.post(`/api/v1/projects/${P}/policy/bindings`, doc('fake.two'), {
      'idempotency-key': key,
    });
    expect(other.statusCode, other.body).toBe(409);
    expect(other.json().error.code).toBe('CONFLICT');
  });
});
