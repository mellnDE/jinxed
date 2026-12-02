import pg from 'pg';

/**
 * Deterministic, fully fictional test fixtures (never production).
 * Two organizations, one workspace each, two projects each, and dev users.
 */
export const SEED = {
  issuer: 'jinxed-dev',
  orgs: {
    acme: {
      id: '00000000-0000-4000-8000-00000000a001',
      slug: 'acme-fictional',
      name: 'Acme (fictional)',
    },
    globex: {
      id: '00000000-0000-4000-8000-00000000b001',
      slug: 'globex-fictional',
      name: 'Globex (fictional)',
    },
  },
  workspaces: {
    acme: { id: '00000000-0000-4000-8000-00000000a101', slug: 'main', name: 'Acme Main' },
    globex: { id: '00000000-0000-4000-8000-00000000b101', slug: 'main', name: 'Globex Main' },
  },
  projects: {
    acmeResearch: {
      id: '00000000-0000-4000-8000-00000000a201',
      org: 'acme',
      slug: 'research',
      name: 'Acme Research',
    },
    acmeApp: {
      id: '00000000-0000-4000-8000-00000000a202',
      org: 'acme',
      slug: 'app',
      name: 'Acme App',
    },
    globexOps: {
      id: '00000000-0000-4000-8000-00000000b201',
      org: 'globex',
      slug: 'ops',
      name: 'Globex Ops',
    },
    globexWeb: {
      id: '00000000-0000-4000-8000-00000000b202',
      org: 'globex',
      slug: 'web',
      name: 'Globex Web',
    },
  },
  users: {
    alice: {
      id: '00000000-0000-4000-8000-0000000000a1',
      subject: 'alice',
      name: 'Alice (Acme owner, fictional)',
    },
    arno: {
      id: '00000000-0000-4000-8000-0000000000a2',
      subject: 'arno',
      name: 'Arno (Acme Research contributor, fictional)',
    },
    bob: {
      id: '00000000-0000-4000-8000-0000000000b1',
      subject: 'bob',
      name: 'Bob (Globex owner, fictional)',
    },
    vera: {
      id: '00000000-0000-4000-8000-0000000000c1',
      subject: 'vera',
      name: 'Vera (Acme viewer, no project, fictional)',
    },
    nina: {
      id: '00000000-0000-4000-8000-0000000000d1',
      subject: 'nina',
      name: 'Nina (no memberships at all, fictional)',
    },
  },
} as const;

export async function seedTestData(adminUrl: string, profile: string): Promise<void> {
  if (profile === 'production') throw new Error('refusing to seed synthetic data in production');
  const c = new pg.Client({ connectionString: adminUrl });
  await c.connect();
  try {
    await c.query('BEGIN');
    for (const o of Object.values(SEED.orgs)) {
      await c.query(
        `INSERT INTO jinxed.organizations (id, slug, name) VALUES ($1,$2,$3) ON CONFLICT (id) DO NOTHING`,
        [o.id, o.slug, o.name],
      );
    }
    for (const [k, w] of Object.entries(SEED.workspaces)) {
      const org = SEED.orgs[k as keyof typeof SEED.orgs];
      await c.query(
        `INSERT INTO jinxed.workspaces (id, organization_id, slug, name) VALUES ($1,$2,$3,$4) ON CONFLICT (id) DO NOTHING`,
        [w.id, org.id, w.slug, w.name],
      );
    }
    for (const p of Object.values(SEED.projects)) {
      const org = SEED.orgs[p.org];
      const ws = SEED.workspaces[p.org];
      await c.query(
        `INSERT INTO jinxed.projects (id, organization_id, workspace_id, slug, name, goal)
         VALUES ($1,$2,$3,$4,$5,'Synthetic fixture project') ON CONFLICT (id) DO NOTHING`,
        [p.id, org.id, ws.id, p.slug, p.name],
      );
    }
    for (const u of Object.values(SEED.users)) {
      await c.query(
        `INSERT INTO jinxed.users (id, issuer, external_subject, display_name) VALUES ($1,$2,$3,$4)
         ON CONFLICT (id) DO NOTHING`,
        [u.id, SEED.issuer, u.subject, u.name],
      );
    }
    const om: [string, string, string[]][] = [
      [SEED.orgs.acme.id, SEED.users.alice.id, ['org_owner']],
      [SEED.orgs.acme.id, SEED.users.arno.id, ['member']],
      [SEED.orgs.acme.id, SEED.users.vera.id, ['member']],
      [SEED.orgs.globex.id, SEED.users.bob.id, ['org_owner']],
    ];
    for (const [org, user, roles] of om) {
      await c.query(
        `INSERT INTO jinxed.org_memberships (organization_id, user_id, roles) VALUES ($1,$2,$3) ON CONFLICT DO NOTHING`,
        [org, user, roles],
      );
    }
    const pm: [string, string, string, string[]][] = [
      [SEED.orgs.acme.id, SEED.projects.acmeResearch.id, SEED.users.alice.id, ['project_owner']],
      [SEED.orgs.acme.id, SEED.projects.acmeApp.id, SEED.users.alice.id, ['project_owner']],
      [SEED.orgs.acme.id, SEED.projects.acmeResearch.id, SEED.users.arno.id, ['contributor']],
      [SEED.orgs.globex.id, SEED.projects.globexOps.id, SEED.users.bob.id, ['project_owner']],
      [SEED.orgs.globex.id, SEED.projects.globexWeb.id, SEED.users.bob.id, ['project_owner']],
    ];
    for (const [org, project, user, roles] of pm) {
      await c.query(
        `INSERT INTO jinxed.project_memberships (organization_id, project_id, user_id, roles)
         VALUES ($1,$2,$3,$4) ON CONFLICT DO NOTHING`,
        [org, project, user, roles],
      );
    }
    await c.query('COMMIT');
  } catch (e) {
    await c.query('ROLLBACK');
    throw e;
  } finally {
    await c.end();
  }
}
