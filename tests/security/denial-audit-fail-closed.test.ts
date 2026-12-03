import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createTestApi, SEED, type TestApi } from '../support/api';

// Review WP-03 #9: a denial of a state-changing request that cannot be written to the audit chain fails the request
// (503) instead of returning the denial; read-only denials keep their response (documented in the threat model).
let api: TestApi;
let admin: pg.Client;
const P = SEED.projects.acmeResearch.id; // alice owner, arno contributor

async function breakAudit(on: boolean) {
  if (on) {
    await admin.query(`CREATE OR REPLACE FUNCTION public.jx_test_fail_audit() RETURNS trigger
      LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'audit store down (test)'; END $$`);
    await admin.query(`CREATE TRIGGER jx_test_fail_audit BEFORE INSERT ON jinxed.audit_events
      FOR EACH ROW EXECUTE FUNCTION public.jx_test_fail_audit()`);
  } else {
    await admin.query('DROP TRIGGER IF EXISTS jx_test_fail_audit ON jinxed.audit_events');
  }
}

const denyBinding = () =>
  api.as('arno').post(`/api/v1/projects/${P}/policy/bindings`, {
    level: 'project',
    name: 'arno-tries',
    document: { schemaVersion: 1, rules: [] },
  });

beforeAll(async () => {
  api = await createTestApi();
  admin = new pg.Client({ connectionString: api.db.adminUrl });
  await admin.connect();
}, 60_000);
afterAll(async () => {
  await breakAudit(false).catch(() => undefined);
  await admin?.end();
  await api?.close();
});

describe('denial audit fails closed for mutations', () => {
  it('with a working audit store the denied mutation returns its denial and is audited', async () => {
    const r = await denyBinding();
    expect(r.statusCode, r.body).toBe(403);
    const rows = await admin.query(
      `SELECT count(*)::int AS n FROM jinxed.audit_events WHERE decision = 'DENY' AND actor_id = $1`,
      [SEED.users.arno.id],
    );
    expect(rows.rows[0].n).toBeGreaterThan(0);
  });

  it('when the denial cannot be audited, the mutation fails with 503; a read denial keeps its 404', async () => {
    await breakAudit(true);
    try {
      const r = await denyBinding();
      expect(r.statusCode, r.body).toBe(503);
      expect(r.json().error.code).toBe('DEPENDENCY_UNAVAILABLE');
      const read = await api.as('vera').get(`/api/v1/projects/${P}`);
      expect(read.statusCode).toBe(404);
      expect(api.rawLogs.join('\n')).toContain('audit.denial_write_failed');
    } finally {
      await breakAudit(false);
    }
    expect((await denyBinding()).statusCode).toBe(403);
  });
});
