import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { SEED, withScope } from '@jinxed/persistence';
import { createTestDatabase, type TestDatabase } from '../support/db';

// Regression for review finding WP-00 #1: RLS write paths must not allow self-enrollment or role escalation.
let db: TestDatabase;
beforeAll(async () => {
  db = await createTestDatabase({ seed: true });
});
afterAll(async () => {
  await db?.drop();
});

const arnoAcme = {
  principalId: SEED.users.arno.id,
  organizationId: SEED.orgs.acme.id,
  projectIds: [SEED.projects.acmeResearch.id],
};
const rlsError = /row-level security/;

describe('RLS write constraints (runtime role)', () => {
  it('cannot enroll itself into a foreign organization', async () => {
    await expect(
      withScope(db.appPool, arnoAcme, (q) =>
        q.query(
          `INSERT INTO jinxed.org_memberships (organization_id, user_id, roles) VALUES ($1,$2,'{org_owner}')`,
          [SEED.orgs.globex.id, SEED.users.arno.id],
        ),
      ),
    ).rejects.toThrow(rlsError);
  });
  it('cannot enroll itself into a foreign or out-of-scope project', async () => {
    for (const [org, project] of [
      [SEED.orgs.globex.id, SEED.projects.globexOps.id],
      [SEED.orgs.acme.id, SEED.projects.acmeApp.id],
    ] as const) {
      await expect(
        withScope(db.appPool, arnoAcme, (q) =>
          q.query(
            `INSERT INTO jinxed.project_memberships (organization_id, project_id, user_id, roles) VALUES ($1,$2,$3,'{project_owner}')`,
            [org, project, SEED.users.arno.id],
          ),
        ),
      ).rejects.toThrow(rlsError);
    }
  });
  it('cannot move a membership row to another org via UPDATE (no UPDATE privilege at all)', async () => {
    await expect(
      withScope(db.appPool, arnoAcme, (q) =>
        q.query(`UPDATE jinxed.org_memberships SET organization_id = $1 WHERE user_id = $2`, [
          SEED.orgs.globex.id,
          SEED.users.arno.id,
        ]),
      ),
    ).rejects.toThrow();
  });
  it('without org scope a principal cannot update its own membership roles', async () => {
    await expect(
      withScope(db.appPool, { principalId: SEED.users.arno.id }, (q) =>
        q.query(`UPDATE jinxed.org_memberships SET roles = '{org_owner}' WHERE user_id = $1`, [
          SEED.users.arno.id,
        ]),
      ),
    ).rejects.toThrow(/permission denied/);
  });
  it('cannot read or create rows of another org and cannot delete memberships at all', async () => {
    const orgs = await withScope(db.appPool, arnoAcme, async (q) =>
      (await q.query('SELECT id FROM jinxed.organizations')).rows.map((r) => r.id),
    );
    expect(orgs).toEqual([SEED.orgs.acme.id]);
    await expect(
      withScope(db.appPool, arnoAcme, (q) =>
        q.query(`DELETE FROM jinxed.project_memberships WHERE user_id = $1`, [SEED.users.arno.id]),
      ),
    ).rejects.toThrow(/permission denied/);
  });
  it('cannot escalate roles even for memberships inside its active scope (0003 column grants)', async () => {
    for (const sql of [
      `UPDATE jinxed.org_memberships SET roles = '{org_owner}' WHERE user_id = $1`,
      `UPDATE jinxed.project_memberships SET roles = '{project_owner}' WHERE user_id = $1`,
    ]) {
      await expect(
        withScope(db.appPool, arnoAcme, (q) => q.query(sql, [SEED.users.arno.id])),
      ).rejects.toThrow(/permission denied/);
    }
  });
  it('cannot rewrite identity-binding columns of its own user row', async () => {
    for (const col of ['issuer', 'external_subject', 'kind']) {
      await expect(
        withScope(db.appPool, arnoAcme, (q) =>
          q.query(`UPDATE jinxed.users SET ${col} = 'human' WHERE id = $1`, [SEED.users.arno.id]),
        ),
      ).rejects.toThrow(/permission denied/);
    }
    const ok = await withScope(db.appPool, arnoAcme, (q) =>
      q.query(`UPDATE jinxed.users SET display_name = 'Arno' WHERE id = $1`, [SEED.users.arno.id]),
    );
    expect(ok.rowCount).toBe(1);
  });
  it('scope functions are not executable by PUBLIC', async () => {
    const r = await db.appPool.query(
      `SELECT count(*)::int AS n FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
       WHERE n.nspname = 'jinxed' AND has_function_privilege('public', p.oid, 'EXECUTE')`,
    );
    expect(r.rows[0].n).toBe(0);
  });
});
