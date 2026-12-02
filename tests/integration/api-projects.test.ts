import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { SEED, withScope } from '@jinxed/persistence';
import { createTestApi, newKey, type TestApi } from '../support/api';

// WP-02 integration: real API (app.inject) over a fresh migrated + seeded DB on the compose Postgres.
let api: TestApi;
beforeAll(async () => {
  api = await createTestApi();
});
afterAll(async () => {
  await api?.close();
});

const ws = SEED.workspaces.acme.id;
const fakeBinding = { harness: 'fake-harness', modelFamily: 'fake-family-a' };
const validProfile = {
  kind: 'development',
  primary: fakeBinding,
  coOrchestrator: { harness: 'fake-harness', modelFamily: 'fake-family-b' },
  verificationProfile: null,
};

async function createProject(name: string) {
  const r = await api.as('alice').post(`/api/v1/workspaces/${ws}/projects`, { name, goal: 'g' });
  expect(r.statusCode).toBe(201);
  return r.json() as { id: string; version: number; lifecycle: string };
}

describe('project CRUD + lifecycle via API', () => {
  it('creates a DRAFT project with the creator as owner, request id and audit/event rows', async () => {
    const r = await api
      .as('alice')
      .post(`/api/v1/workspaces/${ws}/projects`, { name: 'Lifecycle Demo', goal: 'demo goal' });
    expect(r.statusCode).toBe(201);
    expect(r.headers['x-request-id']).toMatch(/^[0-9a-f-]{36}$/);
    const p = r.json();
    expect(p).toMatchObject({
      organizationId: SEED.orgs.acme.id,
      workspaceId: ws,
      slug: 'lifecycle-demo',
      name: 'Lifecycle Demo',
      goal: 'demo goal',
      lifecycle: 'DRAFT',
      version: 1,
      myRoles: ['project_owner'],
    });
    const members = await api.as('alice').get(`/api/v1/projects/${p.id}/members`);
    expect(members.json().items).toEqual([
      expect.objectContaining({ userId: SEED.users.alice.id, roles: ['project_owner'] }),
    ]);
    const audit = await withScope(
      api.db.appPool,
      { principalId: SEED.users.alice.id, organizationId: SEED.orgs.acme.id, projectIds: [p.id] },
      async (q) => ({
        audit: (
          await q.query(
            'SELECT action, request_id FROM jinxed.project_audit_events WHERE project_id = $1',
            [p.id],
          )
        ).rows,
        events: (
          await q.query('SELECT type, seq FROM jinxed.project_events WHERE project_id = $1', [p.id])
        ).rows,
      }),
    );
    expect(audit.audit).toEqual([
      { action: 'project.create', request_id: r.headers['x-request-id'] },
    ]);
    expect(audit.events).toEqual([{ type: 'project.created', seq: '1' }]);
  });

  it('walks DRAFT → CONFIGURED → ACTIVE ⇄ PAUSED → ARCHIVED and rejects invalid transitions with 409', async () => {
    const alice = api.as('alice');
    const p = await createProject('Walk');
    const lc = (cmd: string, version: number) =>
      alice.post(`/api/v1/projects/${p.id}/${cmd}`, undefined, { 'if-match': `"${version}"` });

    // activation without valid config is refused (guard), DRAFT cannot be activated (invalid transition)
    const early = await lc('activate', 1);
    expect(early.statusCode).toBe(409);
    expect(early.json().error.details.reason).toBe('INVALID_TRANSITION');

    // a partial profile keeps DRAFT; a valid profile moves to CONFIGURED
    const partial = await alice.patch(
      `/api/v1/projects/${p.id}/orchestration`,
      { ...validProfile, coOrchestrator: null },
      { 'if-match': '0' },
    );
    expect(partial.statusCode).toBe(200);
    expect(partial.json()).toMatchObject({
      revision: 1,
      valid: false,
      capabilityStatus: 'unverified',
    });
    expect((await alice.get(`/api/v1/projects/${p.id}`)).json().lifecycle).toBe('DRAFT');

    const full = await alice.patch(`/api/v1/projects/${p.id}/orchestration`, validProfile, {
      'if-match': '"1"',
    });
    expect(full.json()).toMatchObject({ revision: 2, valid: true, problems: [] });
    let cur = (await alice.get(`/api/v1/projects/${p.id}`)).json();
    expect(cur.lifecycle).toBe('CONFIGURED');

    const act = await lc('activate', cur.version);
    expect(act.statusCode).toBe(200);
    expect(act.json().lifecycle).toBe('ACTIVE');
    expect(act.headers.etag).toBe(`"${act.json().version}"`);

    // ACTIVE cannot be archived directly; invalidating the profile of an active project is refused
    expect((await lc('archive', act.json().version)).statusCode).toBe(409);
    const inval = await alice.patch(
      `/api/v1/projects/${p.id}/orchestration`,
      { ...validProfile, primary: null },
      { 'if-match': '2' },
    );
    expect(inval.statusCode).toBe(409);

    const paused = await lc('pause', act.json().version);
    expect(paused.json().lifecycle).toBe('PAUSED');
    const resumed = await lc('resume', paused.json().version);
    expect(resumed.json().lifecycle).toBe('ACTIVE');
    const paused2 = await lc('pause', resumed.json().version);
    const archived = await lc('archive', paused2.json().version);
    expect(archived.json().lifecycle).toBe('ARCHIVED');

    // archived: terminal and read-only
    cur = (await alice.get(`/api/v1/projects/${p.id}`)).json();
    expect(cur.lifecycle).toBe('ARCHIVED');
    for (const cmd of ['activate', 'pause', 'resume', 'archive']) {
      expect((await lc(cmd, cur.version)).statusCode).toBe(409);
    }
    const patch = await alice.patch(
      `/api/v1/projects/${p.id}`,
      { name: 'x' },
      { 'if-match': `${cur.version}` },
    );
    expect(patch.statusCode).toBe(409);
    const assign = await alice.post(`/api/v1/projects/${p.id}/agent-assignments`, {
      role: 'executor',
      mode: 'DYNAMIC',
    });
    expect(assign.statusCode).toBe(409);

    // the audit hook recorded every transition
    const transitions = await withScope(
      api.db.appPool,
      { principalId: SEED.users.alice.id, organizationId: SEED.orgs.acme.id, projectIds: [p.id] },
      async (q) =>
        (
          await q.query(
            `SELECT payload->>'from' AS f, payload->>'to' AS t FROM jinxed.project_events
             WHERE project_id = $1 AND type = 'project.lifecycle_changed' ORDER BY seq`,
            [p.id],
          )
        ).rows.map((r) => `${r.f}->${r.t}`),
    );
    expect(transitions).toEqual([
      'DRAFT->CONFIGURED',
      'CONFIGURED->ACTIVE',
      'ACTIVE->PAUSED',
      'PAUSED->ACTIVE',
      'ACTIVE->PAUSED',
      'PAUSED->ARCHIVED',
    ]);
  });

  it('operator may pause but not activate; contributor may do neither (403, not 404)', async () => {
    const alice = api.as('alice');
    const p = await createProject('Roles');
    await alice.patch(`/api/v1/projects/${p.id}/orchestration`, validProfile, { 'if-match': '0' });
    let cur = (await alice.get(`/api/v1/projects/${p.id}`)).json();
    for (const [user, roles] of [
      [SEED.users.arno.id, ['contributor']],
      [SEED.users.vera.id, ['operator']],
    ] as const) {
      const r = await alice.post(`/api/v1/projects/${p.id}/members`, { userId: user, roles });
      expect(r.statusCode).toBe(201);
    }
    const act = await api
      .as('vera')
      .post(`/api/v1/projects/${p.id}/activate`, undefined, { 'if-match': `${cur.version}` });
    expect(act.statusCode).toBe(403);
    cur = (
      await alice.post(`/api/v1/projects/${p.id}/activate`, undefined, {
        'if-match': `${cur.version}`,
      })
    ).json();
    const arnoPause = await api
      .as('arno')
      .post(`/api/v1/projects/${p.id}/pause`, undefined, { 'if-match': `${cur.version}` });
    expect(arnoPause.statusCode).toBe(403);
    const veraPause = await api
      .as('vera')
      .post(`/api/v1/projects/${p.id}/pause`, undefined, { 'if-match': `${cur.version}` });
    expect(veraPause.statusCode).toBe(200);
    expect(veraPause.json().lifecycle).toBe('PAUSED');
  });

  it('the DB itself rejects invalid lifecycle jumps even from a project owner (trigger)', async () => {
    const p = await createProject('Trigger');
    await expect(
      withScope(
        api.db.appPool,
        { principalId: SEED.users.alice.id, organizationId: SEED.orgs.acme.id, projectIds: [p.id] },
        (q) =>
          q.query(
            `UPDATE jinxed.projects SET lifecycle = 'ACTIVE', version = version + 1 WHERE id = $1`,
            [p.id],
          ),
      ),
    ).rejects.toThrow(/invalid project lifecycle transition/);
  });
});

describe('optimistic locking (If-Match)', () => {
  it('stale version → 409 CONFLICT; missing If-Match → 400; success bumps version and ETag', async () => {
    const alice = api.as('alice');
    const p = await createProject('Locking');
    const ok = await alice.patch(`/api/v1/projects/${p.id}`, { goal: 'v2' }, { 'if-match': '"1"' });
    expect(ok.statusCode).toBe(200);
    expect(ok.json()).toMatchObject({ goal: 'v2', version: 2 });
    expect(ok.headers.etag).toBe('"2"');
    const stale = await alice.patch(
      `/api/v1/projects/${p.id}`,
      { goal: 'v3' },
      { 'if-match': '"1"' },
    );
    expect(stale.statusCode).toBe(409);
    expect(stale.json().error.code).toBe('CONFLICT');
    expect((await alice.patch(`/api/v1/projects/${p.id}`, { goal: 'v3' })).statusCode).toBe(400);
    const staleLc = await alice.post(`/api/v1/projects/${p.id}/archive`, undefined, {
      'if-match': '1',
    });
    expect(staleLc.statusCode).toBe(409);
    const staleProfile = await alice.patch(`/api/v1/projects/${p.id}/orchestration`, validProfile, {
      'if-match': '5',
    });
    expect(staleProfile.statusCode).toBe(409);
    expect((await alice.get(`/api/v1/projects/${p.id}`)).json().goal).toBe('v2');
  });

  it('concurrent PATCHes with the same version: exactly one wins', async () => {
    const alice = api.as('alice');
    const p = await createProject('Race');
    const results = await Promise.all(
      [1, 2, 3, 4].map((i) =>
        alice.patch(`/api/v1/projects/${p.id}`, { goal: `g${i}` }, { 'if-match': '1' }),
      ),
    );
    expect(results.map((r) => r.statusCode).sort()).toEqual([200, 409, 409, 409]);
  });
});

describe('idempotent POST (Idempotency-Key)', () => {
  it('replays the stored response for the same key and body; no duplicate resource', async () => {
    const alice = api.as('alice');
    const key = newKey();
    const body = { name: 'Idem', goal: 'once' };
    const a = await alice.post(`/api/v1/workspaces/${ws}/projects`, body, {
      'idempotency-key': key,
    });
    const b = await alice.post(`/api/v1/workspaces/${ws}/projects`, body, {
      'idempotency-key': key,
    });
    expect(a.statusCode).toBe(201);
    expect(b.statusCode).toBe(201);
    expect(b.headers['idempotent-replayed']).toBe('true');
    expect(b.json().id).toBe(a.json().id);
    const list = (await alice.get(`/api/v1/workspaces/${ws}/projects?limit=200`)).json();
    expect(list.items.filter((p: { name: string }) => p.name === 'Idem')).toHaveLength(1);
  });

  it('same key with a different body → 409; missing key → 400', async () => {
    const alice = api.as('alice');
    const key = newKey();
    await alice.post(
      `/api/v1/workspaces/${ws}/projects`,
      { name: 'IdemA' },
      { 'idempotency-key': key },
    );
    const r = await alice.post(
      `/api/v1/workspaces/${ws}/projects`,
      { name: 'IdemB' },
      { 'idempotency-key': key },
    );
    expect(r.statusCode).toBe(409);
    const noKey = await api.app.inject({
      method: 'POST',
      url: `/api/v1/workspaces/${ws}/projects`,
      headers: { 'x-jinxed-dev-user': 'alice' },
      payload: { name: 'NoKey' },
    });
    expect(noKey.statusCode).toBe(400);
    expect(noKey.json().error.code).toBe('VALIDATION_ERROR');
  });

  it('concurrent duplicates with one key create exactly one resource', async () => {
    const alice = api.as('alice');
    const key = newKey();
    const rs = await Promise.all(
      [0, 1, 2].map(() =>
        alice.post(
          `/api/v1/workspaces/${ws}/projects`,
          { name: 'IdemRace' },
          { 'idempotency-key': key },
        ),
      ),
    );
    expect(rs.every((r) => r.statusCode === 201)).toBe(true);
    expect(new Set(rs.map((r) => r.json().id)).size).toBe(1);
  });

  it('lifecycle action replays instead of failing on the bumped version', async () => {
    const alice = api.as('alice');
    const p = await createProject('IdemLc');
    const key = newKey();
    const first = await alice.post(`/api/v1/projects/${p.id}/archive`, undefined, {
      'if-match': '1',
      'idempotency-key': key,
    });
    const again = await alice.post(`/api/v1/projects/${p.id}/archive`, undefined, {
      'if-match': '1',
      'idempotency-key': key,
    });
    expect(first.statusCode).toBe(200);
    expect(again.statusCode).toBe(200);
    expect(again.headers['idempotent-replayed']).toBe('true');
    expect(again.json()).toEqual(first.json());
  });
});

describe('idempotent PATCH/DELETE (optional Idempotency-Key)', () => {
  it('PATCH with a key replays after the version bump; same key + other body → 409', async () => {
    const alice = api.as('alice');
    const p = await createProject('IdemPatch');
    const key = newKey();
    const h = { 'if-match': '1', 'idempotency-key': key };
    const first = await alice.patch(`/api/v1/projects/${p.id}`, { goal: 'once' }, h);
    const again = await alice.patch(`/api/v1/projects/${p.id}`, { goal: 'once' }, h);
    expect(first.statusCode).toBe(200);
    expect(again.statusCode).toBe(200);
    expect(again.headers['idempotent-replayed']).toBe('true');
    expect(again.json()).toEqual(first.json());
    expect((await alice.get(`/api/v1/projects/${p.id}`)).json().version).toBe(2);
    const other = await alice.patch(`/api/v1/projects/${p.id}`, { goal: 'different' }, h);
    expect(other.statusCode).toBe(409);
    // without a key the stale If-Match is a plain conflict
    expect(
      (await alice.patch(`/api/v1/projects/${p.id}`, { goal: 'once' }, { 'if-match': '1' }))
        .statusCode,
    ).toBe(409);
    // another principal with the same key and its own resource gets no replay
    const bob = await api
      .as('bob')
      .patch(
        `/api/v1/projects/${SEED.projects.globexWeb.id}`,
        { goal: 'once' },
        { 'if-match': '1', 'idempotency-key': key },
      );
    expect(bob.statusCode).toBe(200);
    expect(bob.headers['idempotent-replayed']).toBeUndefined();
    expect(bob.json().id).toBe(SEED.projects.globexWeb.id);
  });

  it('orchestration PATCH and member PATCH/DELETE replay with a key', async () => {
    const alice = api.as('alice');
    const p = await createProject('IdemChildren');
    const k1 = newKey();
    const o1 = await alice.patch(`/api/v1/projects/${p.id}/orchestration`, validProfile, {
      'if-match': '0',
      'idempotency-key': k1,
    });
    const o2 = await alice.patch(`/api/v1/projects/${p.id}/orchestration`, validProfile, {
      'if-match': '0',
      'idempotency-key': k1,
    });
    expect([o1.statusCode, o2.statusCode]).toEqual([200, 200]);
    expect(o2.json().revision).toBe(1);
    await alice.post(`/api/v1/projects/${p.id}/members`, {
      userId: SEED.users.arno.id,
      roles: ['viewer'],
    });
    const url = `/api/v1/projects/${p.id}/members/${SEED.users.arno.id}`;
    const k2 = newKey();
    const m1 = await alice.patch(
      url,
      { roles: ['contributor'] },
      { 'if-match': '1', 'idempotency-key': k2 },
    );
    const m2 = await alice.patch(
      url,
      { roles: ['contributor'] },
      { 'if-match': '1', 'idempotency-key': k2 },
    );
    expect([m1.statusCode, m2.statusCode]).toEqual([200, 200]);
    expect(m2.json()).toEqual(m1.json());
    const k3 = newKey();
    const d1 = await alice.delete(url, { 'if-match': '2', 'idempotency-key': k3 });
    const d2 = await alice.delete(url, { 'if-match': '2', 'idempotency-key': k3 });
    expect([d1.statusCode, d2.statusCode]).toEqual([204, 204]);
    expect(d2.headers['idempotent-replayed']).toBe('true');
    expect(d2.body).toBe('');
    // without the key, the repeated DELETE is a 404 (membership already revoked)
    expect((await alice.delete(url, { 'if-match': '2' })).statusCode).toBe(404);
  });
});

describe('organizations, workspaces, assignments, members', () => {
  it('creates an organization (creator = org_owner) and a workspace; slug conflicts → 409', async () => {
    const nina = api.as('nina');
    const o = await nina.post('/api/v1/organizations', {
      slug: 'nina-fictional',
      name: 'Nina Org',
    });
    expect(o.statusCode).toBe(201);
    expect(o.json()).toMatchObject({ slug: 'nina-fictional', myRoles: ['org_owner'] });
    expect(
      (await nina.post('/api/v1/organizations', { slug: 'nina-fictional', name: 'dup' }))
        .statusCode,
    ).toBe(409);
    const orgs = (await nina.get('/api/v1/organizations')).json();
    expect(orgs.items.map((x: { id: string }) => x.id)).toEqual([o.json().id]);
    const w = await nina.post(`/api/v1/organizations/${o.json().id}/workspaces`, {
      slug: 'lab',
      name: 'Lab',
    });
    expect(w.statusCode).toBe(201);
    const p = await nina.post(`/api/v1/workspaces/${w.json().id}/projects`, { name: 'First' });
    expect(p.statusCode).toBe(201);
    // org member without admin role cannot create workspaces
    const vera = await api
      .as('vera')
      .post(`/api/v1/organizations/${SEED.orgs.acme.id}/workspaces`, {
        slug: 'x-ws',
        name: 'x',
      });
    expect(vera.statusCode).toBe(403);
  });

  it('agent assignments: mode/ref consistency is validated; DYNAMIC binds no definition', async () => {
    const alice = api.as('alice');
    const p = await createProject('Assign');
    const bad = await alice.post(`/api/v1/projects/${p.id}/agent-assignments`, {
      role: 'executor',
      mode: 'DEDICATED',
    });
    expect(bad.statusCode).toBe(400);
    const bad2 = await alice.post(`/api/v1/projects/${p.id}/agent-assignments`, {
      role: 'executor',
      mode: 'DYNAMIC',
      agentDefinitionRef: 'fake-def',
    });
    expect(bad2.statusCode).toBe(400);
    for (const body of [
      {
        role: 'primary_orchestrator',
        mode: 'SHARED_TEMPLATE',
        agentDefinitionRef: 'fake-template',
      },
      { role: 'co_orchestrator', mode: 'DEDICATED', agentDefinitionRef: 'fake-dedicated' },
      { role: 'executor', mode: 'DYNAMIC', requirements: { capability: 'code', minTrust: 2 } },
    ]) {
      const r = await alice.post(`/api/v1/projects/${p.id}/agent-assignments`, body);
      expect(r.statusCode).toBe(201);
    }
    const list = (await alice.get(`/api/v1/projects/${p.id}/agent-assignments`)).json();
    expect(list.items.map((a: { mode: string }) => a.mode).sort()).toEqual([
      'DEDICATED',
      'DYNAMIC',
      'SHARED_TEMPLATE',
    ]);
  });

  it('membership role changes are explicit, versioned and checked in the DB', async () => {
    const alice = api.as('alice');
    const p = await createProject('Members');
    const add = await alice.post(`/api/v1/projects/${p.id}/members`, {
      userId: SEED.users.arno.id,
      roles: ['viewer'],
    });
    expect(add.json()).toMatchObject({ roles: ['viewer'], version: 1 });
    // adding a user who is not an org member (bob, Globex) is rejected without leaking anything
    const foreign = await alice.post(`/api/v1/projects/${p.id}/members`, {
      userId: SEED.users.bob.id,
      roles: ['viewer'],
    });
    expect(foreign.statusCode).toBe(400);
    // duplicate add → 409
    expect(
      (
        await alice.post(`/api/v1/projects/${p.id}/members`, {
          userId: SEED.users.arno.id,
          roles: ['viewer'],
        })
      ).statusCode,
    ).toBe(409);
    const ch = await alice.patch(
      `/api/v1/projects/${p.id}/members/${SEED.users.arno.id}`,
      { roles: ['project_admin'] },
      { 'if-match': '1' },
    );
    expect(ch.statusCode).toBe(200);
    expect(ch.json()).toMatchObject({ roles: ['project_admin'], version: 2 });
    // stale version
    const stale = await alice.patch(
      `/api/v1/projects/${p.id}/members/${SEED.users.arno.id}`,
      { roles: ['viewer'] },
      { 'if-match': '1' },
    );
    expect(stale.statusCode).toBe(409);
    // admin cannot grant owner, cannot demote the owner, cannot change itself
    const arno = api.as('arno');
    expect(
      (
        await arno.post(`/api/v1/projects/${p.id}/members`, {
          userId: SEED.users.vera.id,
          roles: ['project_owner'],
        })
      ).statusCode,
    ).toBe(403);
    expect(
      (
        await arno.patch(
          `/api/v1/projects/${p.id}/members/${SEED.users.alice.id}`,
          { roles: ['viewer'] },
          { 'if-match': '1' },
        )
      ).statusCode,
    ).toBe(403);
    expect(
      (
        await arno.patch(
          `/api/v1/projects/${p.id}/members/${SEED.users.arno.id}`,
          { roles: ['project_owner'] },
          { 'if-match': '2' },
        )
      ).statusCode,
    ).toBe(403);
    // the last owner cannot be removed (alice cannot touch herself; arno is not owner)
    // revoke arno (soft) → re-add works and bumps version
    const del = await alice.delete(`/api/v1/projects/${p.id}/members/${SEED.users.arno.id}`, {
      'if-match': '2',
    });
    expect(del.statusCode).toBe(204);
    expect((await arno.get(`/api/v1/projects/${p.id}`)).statusCode).toBe(404);
    const readd = await alice.post(`/api/v1/projects/${p.id}/members`, {
      userId: SEED.users.arno.id,
      roles: ['viewer'],
    });
    expect(readd.json()).toMatchObject({ version: 4, roles: ['viewer'] });
  });

  it('a project keeps at least one owner (DB-enforced)', async () => {
    const alice = api.as('alice');
    const p = await createProject('Owners');
    await alice.post(`/api/v1/projects/${p.id}/members`, {
      userId: SEED.users.vera.id,
      roles: ['project_owner'],
    });
    // vera revokes alice → allowed (vera remains owner); vera then cannot remove herself
    const r = await api
      .as('vera')
      .delete(`/api/v1/projects/${p.id}/members/${SEED.users.alice.id}`, {
        'if-match': '1',
      });
    expect(r.statusCode).toBe(204);
    // direct DB call by vera to demote herself is refused (self-change + last owner)
    await expect(
      withScope(
        api.db.appPool,
        { principalId: SEED.users.vera.id, organizationId: SEED.orgs.acme.id, projectIds: [p.id] },
        (q) =>
          q.query('SELECT jinxed.change_project_member($1,$2,$3,NULL,1)', [
            SEED.orgs.acme.id,
            p.id,
            SEED.users.vera.id,
          ]),
      ),
    ).rejects.toThrow(/own membership/);
  });
});

describe('rate limiting', () => {
  it('returns a typed RATE_LIMITED error and leaves health probes alone', async () => {
    const limited = await createTestApi({ rateLimit: { max: 2, timeWindowMs: 60_000 } });
    try {
      const alice = limited.as('alice');
      const codes = [];
      for (let i = 0; i < 4; i++) codes.push((await alice.get('/api/v1/organizations')).statusCode);
      expect(codes).toEqual([200, 200, 429, 429]);
      const r = await alice.get('/api/v1/organizations');
      expect(r.json().error.code).toBe('RATE_LIMITED');
      expect(r.headers['x-request-id']).toBeTruthy();
      expect((await limited.app.inject('/health/live')).statusCode).toBe(200);
    } finally {
      await limited.close();
    }
  });
});
