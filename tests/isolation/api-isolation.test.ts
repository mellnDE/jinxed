import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { withScope } from '@jinxed/persistence';
import { createTestApi, newKey, SEED, type Client, type TestApi } from '../support/api';

// G02 / T-002 (API + DB part): cross-org and cross-project isolation through the REAL API (app.inject) on a fresh DB.
let api: TestApi;
beforeAll(async () => {
  api = await createTestApi();
});
afterAll(async () => {
  await api?.close();
});

const A = SEED.orgs.acme.id;
const B = SEED.orgs.globex.id;
const acmeApp = SEED.projects.acmeApp.id;
const acmeResearch = SEED.projects.acmeResearch.id;
const globexOps = SEED.projects.globexOps.id;
const wsA = SEED.workspaces.acme.id;
const wsB = SEED.workspaces.globex.id;

/** Every project-scoped read/write endpoint for a project id. */
function projectEndpoints(c: Client, pid: string) {
  return {
    'GET project': () => c.get(`/api/v1/projects/${pid}`),
    'PATCH project': () =>
      c.patch(`/api/v1/projects/${pid}`, { name: 'pwned' }, { 'if-match': '1' }),
    'GET members': () => c.get(`/api/v1/projects/${pid}/members`),
    'POST members': () =>
      c.post(`/api/v1/projects/${pid}/members`, { userId: SEED.users.vera.id, roles: ['viewer'] }),
    'PATCH member': () =>
      c.patch(
        `/api/v1/projects/${pid}/members/${SEED.users.alice.id}`,
        { roles: ['viewer'] },
        { 'if-match': '1' },
      ),
    'DELETE member': () =>
      c.delete(`/api/v1/projects/${pid}/members/${SEED.users.alice.id}`, { 'if-match': '1' }),
    'GET orchestration': () => c.get(`/api/v1/projects/${pid}/orchestration`),
    'PATCH orchestration': () =>
      c.patch(
        `/api/v1/projects/${pid}/orchestration`,
        { kind: 'general', primary: null, coOrchestrator: null },
        { 'if-match': '0' },
      ),
    'GET assignments': () => c.get(`/api/v1/projects/${pid}/agent-assignments`),
    'POST assignments': () =>
      c.post(`/api/v1/projects/${pid}/agent-assignments`, { role: 'executor', mode: 'DYNAMIC' }),
    'GET events': () => c.get(`/api/v1/projects/${pid}/events`),
    'POST activate': () =>
      c.post(`/api/v1/projects/${pid}/activate`, undefined, { 'if-match': '1' }),
    'POST pause': () => c.post(`/api/v1/projects/${pid}/pause`, undefined, { 'if-match': '1' }),
    'POST resume': () => c.post(`/api/v1/projects/${pid}/resume`, undefined, { 'if-match': '1' }),
    'POST archive': () => c.post(`/api/v1/projects/${pid}/archive`, undefined, { 'if-match': '1' }),
  };
}

const stripRequestId = (body: string) => {
  const j = JSON.parse(body);
  delete j.error.requestId;
  return j;
};

async function expectAllNotFound(c: Client, pid: string, sentinel: string[] = []) {
  const missing = await c.get(`/api/v1/projects/${randomUUID()}`);
  const reference = stripRequestId(missing.body);
  expect(reference).toEqual({ error: { code: 'NOT_FOUND', message: 'not found' } });
  for (const [name, call] of Object.entries(projectEndpoints(c, pid))) {
    const r = await call();
    expect(r.statusCode, name).toBe(404);
    // byte-identical (minus request id) to a truly missing project: no enumeration
    expect(stripRequestId(r.body), name).toEqual(reference);
    for (const s of sentinel) expect(r.body, name).not.toContain(s);
  }
}

async function projectState(pid: string, orgId: string) {
  // admin read (bypasses API) to verify that foreign writes had no effect
  const pg = await import('pg');
  const c = new pg.default.Client({ connectionString: api.db.adminUrl });
  await c.connect();
  try {
    const p = (
      await c.query(
        'SELECT name, goal, version, lifecycle FROM jinxed.projects WHERE id = $1 AND organization_id = $2',
        [pid, orgId],
      )
    ).rows[0];
    const m = (
      await c.query(
        'SELECT count(*)::int AS n FROM jinxed.project_memberships WHERE project_id = $1',
        [pid],
      )
    ).rows[0].n;
    const e = (
      await c.query('SELECT count(*)::int AS n FROM jinxed.project_events WHERE project_id = $1', [
        pid,
      ])
    ).rows[0].n;
    return { ...p, memberships: m, events: e };
  } finally {
    await c.end();
  }
}

describe('org A user vs org B (guessed ids)', () => {
  it('bob (Globex) gets 404 for every Acme project endpoint, identical to a missing id; nothing changes', async () => {
    const before = await projectState(acmeApp, A);
    await expectAllNotFound(api.as('bob'), acmeApp, [SEED.projects.acmeApp.name, A]);
    expect(await projectState(acmeApp, A)).toEqual(before);
  });

  it('alice (Acme owner) gets 404 for every Globex project endpoint', async () => {
    const before = await projectState(globexOps, B);
    await expectAllNotFound(api.as('alice'), globexOps, [SEED.projects.globexOps.name]);
    expect(await projectState(globexOps, B)).toEqual(before);
  });

  it('bob cannot list Acme workspaces/projects or create in them; lists never contain foreign ids', async () => {
    const bob = api.as('bob');
    for (const r of [
      await bob.get(`/api/v1/organizations/${A}/workspaces`),
      await bob.post(`/api/v1/organizations/${A}/workspaces`, { slug: 'evil', name: 'evil' }),
      await bob.get(`/api/v1/workspaces/${wsA}/projects`),
      await bob.post(`/api/v1/workspaces/${wsA}/projects`, { name: 'evil' }),
    ]) {
      expect(r.statusCode).toBe(404);
    }
    const orgs = await bob.get('/api/v1/organizations');
    expect(orgs.json().items.map((o: { id: string }) => o.id)).toEqual([B]);
    const projects = await bob.get(`/api/v1/workspaces/${wsB}/projects`);
    const body = projects.body;
    for (const id of [A, acmeApp, acmeResearch, wsA]) expect(body).not.toContain(id);
  });
});

describe('project member vs other projects', () => {
  it('arno (member of Acme Research) cannot read or modify Acme App', async () => {
    const before = await projectState(acmeApp, A);
    await expectAllNotFound(api.as('arno'), acmeApp, [SEED.projects.acmeApp.name]);
    expect(await projectState(acmeApp, A)).toEqual(before);
    // but can read its own project
    expect((await api.as('arno').get(`/api/v1/projects/${acmeResearch}`)).statusCode).toBe(200);
  });

  it('the workspace list of a plain member contains only its own projects (no directory)', async () => {
    const list = (await api.as('arno').get(`/api/v1/workspaces/${wsA}/projects`)).json();
    expect(list.items.map((p: { id: string }) => p.id)).toEqual([acmeResearch]);
    expect(list.items[0].access).toBe('member');
  });
});

describe('org member without project membership (fail closed)', () => {
  it('vera (Acme member) sees the org and workspace but no project and no project content', async () => {
    const vera = api.as('vera');
    expect(
      (await vera.get('/api/v1/organizations')).json().items.map((o: { id: string }) => o.id),
    ).toEqual([A]);
    expect((await vera.get(`/api/v1/organizations/${A}/workspaces`)).statusCode).toBe(200);
    expect((await vera.get(`/api/v1/workspaces/${wsA}/projects`)).json().items).toEqual([]);
    await expectAllNotFound(vera, acmeApp);
    await expectAllNotFound(vera, acmeResearch);
  });

  it('org_owner without project membership sees metadata only, never content', async () => {
    const alice = api.as('alice');
    const p = (
      await alice.post(`/api/v1/workspaces/${wsA}/projects`, {
        name: 'Owner Excluded',
        goal: 'secret-goal-sentinel',
      })
    ).json();
    await alice.post(`/api/v1/projects/${p.id}/members`, {
      userId: SEED.users.vera.id,
      roles: ['project_owner'],
    });
    const rev = await api
      .as('vera')
      .delete(`/api/v1/projects/${p.id}/members/${SEED.users.alice.id}`, { 'if-match': '1' });
    expect(rev.statusCode).toBe(204);

    const list = (await alice.get(`/api/v1/workspaces/${wsA}/projects?limit=200`)).json();
    const entry = list.items.find((x: { id: string }) => x.id === p.id);
    expect(entry).toMatchObject({
      id: p.id,
      name: 'Owner Excluded',
      access: 'metadata',
      myRoles: [],
    });
    expect(entry).not.toHaveProperty('goal');
    expect(JSON.stringify(list)).not.toContain('secret-goal-sentinel');
    await expectAllNotFound(alice, p.id, ['secret-goal-sentinel']);
  });
});

describe('no memberships / no or invalid authentication', () => {
  it('nina (no memberships) gets empty lists and 404 elsewhere', async () => {
    const nina = api.as('nina');
    const orgs = await nina.get('/api/v1/organizations');
    expect(orgs.statusCode).toBe(200);
    expect(orgs.json()).toEqual({ items: [], nextCursor: null });
    expect((await nina.get(`/api/v1/workspaces/${wsA}/projects`)).statusCode).toBe(404);
    await expectAllNotFound(nina, acmeApp);
  });

  it('every /api/v1 operation in the OpenAPI document rejects missing, malformed and unknown identities with 401', async () => {
    const doc = JSON.parse(
      await readFile(join(import.meta.dirname, '..', '..', 'docs', 'api', 'openapi.json'), 'utf8'),
    );
    const ops: [string, string][] = [];
    for (const [path, item] of Object.entries(
      doc.paths as Record<string, Record<string, unknown>>,
    )) {
      for (const method of Object.keys(item)) {
        const url = path
          .replace('{orgId}', A)
          .replace('{workspaceId}', wsA)
          .replace('{projectId}', acmeApp)
          .replace('{userId}', SEED.users.alice.id);
        ops.push([method.toUpperCase(), url]);
      }
    }
    expect(ops.length).toBeGreaterThanOrEqual(20);
    const identities: (Record<string, string> | undefined)[] = [
      undefined,
      { 'x-jinxed-dev-user': '' },
      { 'x-jinxed-dev-user': 'Robert"); DROP TABLE' },
      { 'x-jinxed-dev-user': 'mallory' }, // well-formed but no users row
      { authorization: 'Bearer forged.token.value' }, // OIDC not configured in dev mode
    ];
    for (const [method, url] of ops) {
      for (const headers of identities) {
        if (method === 'POST' && url === '/api/v1/worker/enroll') {
          // WP-05: the only unauthenticated route — the one-time enrollment token in the BODY is the credential
          // (ADR-0020). Without a valid body it is refused before any lookup; bad tokens are a generic 403
          // (tests/security/worker-gateway.test.ts › enrollment). It never reveals project data.
          const r = await api.app.inject({ method: 'POST', url, headers, payload: {} });
          expect(r.statusCode, `${method} ${url}`).toBe(400);
          expect(r.json().error.code).toBe('VALIDATION_ERROR');
          expect(r.body).not.toContain(SEED.projects.acmeApp.name);
          continue;
        }
        if (method === 'POST' && url.startsWith('/api/v1/webhooks/')) {
          // WP-10: provider webhooks carry no user identity; the provider signature over the raw body is the
          // credential (ADR-0024). Without a configured provider the route answers 503 GIT_NOT_CONFIGURED; with one,
          // an unsigned delivery is 401 WEBHOOK_REJECTED (tests/security/git-security.test.ts › webhooks). Identity
          // headers never change that, and nothing about a project is revealed.
          const r = await api.app.inject({ method: 'POST', url, headers, payload: {} });
          expect([401, 503], `${method} ${url}`).toContain(r.statusCode);
          expect(['WEBHOOK_REJECTED', 'GIT_NOT_CONFIGURED']).toContain(r.json().reason);
          expect(r.body).not.toContain(SEED.projects.acmeApp.name);
          continue;
        }
        const r = await api.app.inject({
          method: method as 'GET',
          url,
          headers,
          payload: method === 'GET' || method === 'DELETE' ? undefined : {},
        });
        expect(r.statusCode, `${method} ${url} ${JSON.stringify(headers)}`).toBe(401);
        expect(r.json().error.code).toBe('UNAUTHENTICATED');
        expect(r.body).not.toContain(SEED.projects.acmeApp.name);
      }
    }
    // authentication happens before validation: malformed ids do not distinguish anything for anonymous callers
    expect((await api.anonymous.get('/api/v1/projects/not-a-uuid')).statusCode).toBe(401);
  });

  it('malformed ids with valid auth → same 404 body as unknown ids, without echo', async () => {
    const r = await api.as('alice').get('/api/v1/projects/%3Cscript%3E');
    expect(r.statusCode).toBe(404);
    expect(stripRequestId(r.body)).toEqual({ error: { code: 'NOT_FOUND', message: 'not found' } });
    expect(r.body).not.toContain('script');
  });

  it('denials are logged with ids only (no names/content)', async () => {
    const before = api.logs.length;
    await api.as('bob').get(`/api/v1/projects/${acmeApp}`);
    const denied = api.logs.slice(before).filter((l) => l.msg === 'authz.denied');
    expect(denied).toHaveLength(1);
    expect(denied[0]).toMatchObject({ principalId: SEED.users.bob.id, reason: 'NOT_VISIBLE' });
    expect(JSON.stringify(denied[0])).not.toContain(SEED.projects.acmeApp.name);
  });
});

describe('forged scope in body, query or headers has no effect', () => {
  it('POST project with foreign organizationId/projectId in body and headers is created in the caller org only', async () => {
    const r = await api.as('alice').post(
      `/api/v1/workspaces/${wsA}/projects?organizationId=${B}`,
      {
        name: 'Forged Create',
        organizationId: B,
        workspaceId: wsB,
        id: globexOps,
        projectId: globexOps,
      },
      { 'x-jinxed-org-id': B, 'x-jinxed-project-ids': globexOps, 'x-organization-id': B },
    );
    expect(r.statusCode).toBe(201);
    const p = r.json();
    expect(p.organizationId).toBe(A);
    expect(p.workspaceId).toBe(wsA);
    expect(p.id).not.toBe(globexOps);
    // bob still owns his untouched project
    const g = await api.as('bob').get(`/api/v1/projects/${globexOps}`);
    expect(g.json()).toMatchObject({ organizationId: B, name: SEED.projects.globexOps.name });
  });

  it('PATCH own project with a foreign projectId/organizationId in body changes only the own project', async () => {
    const before = await projectState(globexOps, B);
    const cur = (await api.as('alice').get(`/api/v1/projects/${acmeResearch}`)).json();
    const r = await api.as('alice').patch(
      `/api/v1/projects/${acmeResearch}`,
      {
        goal: 'forged-scope-check',
        projectId: globexOps,
        organizationId: B,
        lifecycle: 'ACTIVE',
      },
      { 'if-match': `${cur.version}`, 'x-jinxed-org-id': B },
    );
    expect(r.statusCode).toBe(200);
    expect(r.json()).toMatchObject({
      id: acmeResearch,
      organizationId: A,
      goal: 'forged-scope-check',
      lifecycle: 'DRAFT',
    });
    expect(await projectState(globexOps, B)).toEqual(before);
  });

  it('adding a foreign-org user as member is rejected (DB FK + definer check)', async () => {
    const r = await api.as('alice').post(`/api/v1/projects/${acmeApp}/members`, {
      userId: SEED.users.bob.id,
      roles: ['project_owner'],
      organizationId: B,
    });
    expect(r.statusCode).toBe(400);
    expect((await api.as('bob').get(`/api/v1/projects/${acmeApp}`)).statusCode).toBe(404);
  });
});

describe('idempotency keys are scoped (no cross-principal / cross-project replay)', () => {
  it('a key replayed by another principal does not return the first response', async () => {
    const key = newKey();
    const a = await api
      .as('alice')
      .post(
        `/api/v1/workspaces/${wsA}/projects`,
        { name: 'Same Body' },
        { 'idempotency-key': key },
      );
    const b = await api
      .as('bob')
      .post(
        `/api/v1/workspaces/${wsB}/projects`,
        { name: 'Same Body' },
        { 'idempotency-key': key },
      );
    expect(a.statusCode).toBe(201);
    expect(b.statusCode).toBe(201);
    expect(b.headers['idempotent-replayed']).toBeUndefined();
    expect(b.json().id).not.toBe(a.json().id);
    expect(b.json().organizationId).toBe(B);
    // bob replaying alice's key on alice's route is denied before any idempotency lookup
    const c = await api
      .as('bob')
      .post(
        `/api/v1/workspaces/${wsA}/projects`,
        { name: 'Same Body' },
        { 'idempotency-key': key },
      );
    expect(c.statusCode).toBe(404);
    expect(c.body).not.toContain(a.json().id);
  });

  it('same principal, same key, another project → new resource; another member, same project → new resource', async () => {
    const alice = api.as('alice');
    const key = newKey();
    const body = { role: 'researcher', mode: 'DYNAMIC' };
    const r1 = await alice.post(`/api/v1/projects/${acmeApp}/agent-assignments`, body, {
      'idempotency-key': key,
    });
    const r2 = await alice.post(`/api/v1/projects/${acmeResearch}/agent-assignments`, body, {
      'idempotency-key': key,
    });
    expect(r1.statusCode).toBe(201);
    expect(r2.statusCode).toBe(201);
    expect(r2.json().projectId).toBe(acmeResearch);
    expect(r2.json().id).not.toBe(r1.json().id);

    await alice.post(`/api/v1/projects/${acmeApp}/members`, {
      userId: SEED.users.vera.id,
      roles: ['project_admin'],
    });
    const r3 = await api
      .as('vera')
      .post(`/api/v1/projects/${acmeApp}/agent-assignments`, body, { 'idempotency-key': key });
    expect(r3.statusCode).toBe(201);
    expect(r3.headers['idempotent-replayed']).toBeUndefined();
    expect(r3.json().id).not.toBe(r1.json().id);
  });

  it('after revocation, replaying an own key returns 404 instead of the stored response', async () => {
    const alice = api.as('alice');
    const p = (
      await alice.post(`/api/v1/workspaces/${wsA}/projects`, { name: 'Revoked Replay' })
    ).json();
    await alice.post(`/api/v1/projects/${p.id}/members`, {
      userId: SEED.users.arno.id,
      roles: ['project_admin'],
    });
    const key = newKey();
    const body = { role: 'qa', mode: 'DYNAMIC' };
    const first = await api
      .as('arno')
      .post(`/api/v1/projects/${p.id}/agent-assignments`, body, { 'idempotency-key': key });
    expect(first.statusCode).toBe(201);
    const ver = (await alice.get(`/api/v1/projects/${p.id}/members`))
      .json()
      .items.find((m: { userId: string }) => m.userId === SEED.users.arno.id).version;
    await alice.delete(`/api/v1/projects/${p.id}/members/${SEED.users.arno.id}`, {
      'if-match': `${ver}`,
    });
    const replay = await api
      .as('arno')
      .post(`/api/v1/projects/${p.id}/agent-assignments`, body, { 'idempotency-key': key });
    expect(replay.statusCode).toBe(404);
    expect(replay.body).not.toContain(first.json().id);
  });

  it('idempotency rows of another principal are invisible in the DB (RLS)', async () => {
    const rows = await withScope(
      api.db.appPool,
      { principalId: SEED.users.bob.id, organizationId: A, projectIds: [acmeApp] },
      async (q) => (await q.query('SELECT principal_id FROM jinxed.idempotency_keys')).rows,
    );
    expect(rows.every((r) => r.principal_id === SEED.users.bob.id)).toBe(true);
  });
});

describe('database roles and RLS for the new WP-02 tables', () => {
  it('no jinxed role has BYPASSRLS or SUPERUSER; only the runtime role can log in; runtime cannot assume definer/owner', async () => {
    const roles = (
      await api.db.appPool.query(
        // Roles created by the migrations (jinxed_admin is the local compose bootstrap superuser, used only by the
        // migration runner via JINXED_DB_ADMIN_URL, never by a runtime service).
        `SELECT rolname, rolsuper, rolbypassrls, rolcanlogin FROM pg_roles
         WHERE rolname IN ('jinxed_app', 'jinxed_owner', 'jinxed_definer') OR rolname = current_user ORDER BY rolname`,
      )
    ).rows;
    expect(roles.map((r) => r.rolname)).toEqual(['jinxed_app', 'jinxed_definer', 'jinxed_owner']);
    for (const r of roles) {
      expect(r.rolsuper, r.rolname).toBe(false);
      expect(r.rolbypassrls, r.rolname).toBe(false);
      expect(r.rolcanlogin, r.rolname).toBe(r.rolname === 'jinxed_app');
    }
    const member = (
      await api.db.appPool.query(
        `SELECT pg_has_role('jinxed_app', 'jinxed_definer', 'USAGE') AS d, pg_has_role('jinxed_app', 'jinxed_owner', 'USAGE') AS o`,
      )
    ).rows[0];
    expect(member).toEqual({ d: false, o: false });
    await expect(api.db.appPool.query('SET ROLE jinxed_definer')).rejects.toThrow(
      /permission denied/,
    );
  });

  it('runtime role has only SELECT/INSERT on append-only tables and no UPDATE on memberships', async () => {
    const priv = (
      await api.db.appPool.query(
        `SELECT t, p, has_table_privilege('jinxed_app', 'jinxed.' || t, p) AS has
         FROM unnest(ARRAY['project_events','project_audit_events','org_audit_events','idempotency_keys','orchestration_profiles','agent_assignments','teams','project_memberships','org_memberships']) t,
              unnest(ARRAY['UPDATE','DELETE','TRUNCATE']) p`,
      )
    ).rows;
    expect(priv.filter((r) => r.has)).toEqual([]);
  });

  it('injected scope cannot read foreign project rows in any WP-02 table', async () => {
    const tables = [
      'project_events',
      'project_audit_events',
      'orchestration_profiles',
      'agent_assignments',
      'idempotency_keys',
    ];
    const counts = await withScope(
      api.db.appPool,
      { principalId: SEED.users.alice.id, organizationId: A, projectIds: [globexOps] },
      async (q) => {
        const out: Record<string, number> = {};
        for (const t of tables) {
          out[t] = (
            await q.query(`SELECT count(*)::int AS n FROM jinxed.${t} WHERE project_id = $1`, [
              globexOps,
            ])
          ).rows[0].n;
        }
        return out;
      },
    );
    expect(Object.values(counts).every((n) => n === 0)).toBe(true);
    // ... and cannot write events/audit rows for a foreign project or as another actor
    await expect(
      withScope(
        api.db.appPool,
        { principalId: SEED.users.alice.id, organizationId: A, projectIds: [acmeApp] },
        (q) =>
          q.query(
            `INSERT INTO jinxed.project_events (organization_id, project_id, type, actor_id, aggregate_id, correlation_id)
           VALUES ($1, $2, 'project.updated', $3, $2, 'x')`,
            [A, acmeApp, SEED.users.bob.id],
          ),
      ),
    ).rejects.toThrow(/row-level security/);
  });

  it('org project directory function re-checks org_owner/org_admin inside the DB', async () => {
    await expect(
      withScope(api.db.appPool, { principalId: SEED.users.vera.id, organizationId: A }, (q) =>
        q.query('SELECT * FROM jinxed.org_project_directory($1, $2)', [A, wsA]),
      ),
    ).rejects.toThrow(/requires org_owner/);
    // org owner of Acme cannot list Globex via a mismatched scope
    await expect(
      withScope(api.db.appPool, { principalId: SEED.users.alice.id, organizationId: A }, (q) =>
        q.query('SELECT * FROM jinxed.org_project_directory($1, $2)', [B, wsB]),
      ),
    ).rejects.toThrow(/requires org_owner/);
    const ok = await withScope(
      api.db.appPool,
      { principalId: SEED.users.alice.id, organizationId: A },
      (q) => q.query('SELECT * FROM jinxed.org_project_directory($1, $2)', [A, wsA]),
    );
    expect(ok.rows.length).toBeGreaterThanOrEqual(2);
    expect(Object.keys(ok.rows[0])).not.toContain('goal');
  });

  it('membership definer functions refuse callers without manager role and out-of-scope projects', async () => {
    await expect(
      withScope(
        api.db.appPool,
        { principalId: SEED.users.arno.id, organizationId: A, projectIds: [acmeResearch] },
        (q) =>
          q.query('SELECT jinxed.add_project_member($1,$2,$3,$4)', [
            A,
            acmeResearch,
            SEED.users.vera.id,
            ['project_owner'],
          ]),
      ),
    ).rejects.toThrow(/requires project_owner or project_admin/);
    await expect(
      withScope(
        api.db.appPool,
        { principalId: SEED.users.alice.id, organizationId: A, projectIds: [acmeApp] },
        (q) =>
          q.query('SELECT jinxed.change_project_member($1,$2,$3,$4,1)', [
            B,
            globexOps,
            SEED.users.bob.id,
            ['viewer'],
          ]),
      ),
    ).rejects.toThrow(/not found/);
    await expect(
      api.db.appPool.query('SELECT jinxed.assert_member_manager($1,$2,$3)', [
        A,
        acmeApp,
        SEED.users.vera.id,
      ]),
    ).rejects.toThrow(/permission denied/);
  });

  it('teams are org-scoped: insert only by org_owner/org_admin, invisible across orgs', async () => {
    await withScope(api.db.appPool, { principalId: SEED.users.alice.id, organizationId: A }, (q) =>
      q.query(
        `INSERT INTO jinxed.teams (organization_id, slug, name) VALUES ($1, 'core', 'Core')`,
        [A],
      ),
    );
    await expect(
      withScope(api.db.appPool, { principalId: SEED.users.vera.id, organizationId: A }, (q) =>
        q.query(
          `INSERT INTO jinxed.teams (organization_id, slug, name) VALUES ($1, 'rogue', 'Rogue')`,
          [A],
        ),
      ),
    ).rejects.toThrow(/row-level security/);
    const seen = await withScope(
      api.db.appPool,
      { principalId: SEED.users.bob.id, organizationId: B },
      async (q) => (await q.query('SELECT count(*)::int AS n FROM jinxed.teams')).rows[0].n,
    );
    expect(seen).toBe(0);
  });
});
