import type pg from 'pg';
import { withScope } from './db';

export interface DirectoryUser {
  id: string;
  kind: 'human' | 'service' | 'agent';
  displayName: string;
}

/**
 * (issuer, subject) → users row through the SECURITY DEFINER function jinxed.resolve_principal (migration 0004).
 * The runtime role cannot otherwise read user rows before it knows the principal id (RLS on users).
 */
export function createPrincipalDirectory(pool: pg.Pool) {
  return {
    async findByIssuerSubject(issuer: string, subject: string): Promise<DirectoryUser | null> {
      if (issuer.length > 500 || subject.length > 500) return null;
      const r = await pool.query<{ id: string; kind: DirectoryUser['kind']; display_name: string }>(
        'SELECT id, kind, display_name FROM jinxed.resolve_principal($1, $2)',
        [issuer, subject],
      );
      const row = r.rows[0];
      return row ? { id: row.id, kind: row.kind, displayName: row.display_name } : null;
    },
  };
}

export interface MembershipRows {
  orgMemberships: { organizationId: string; roles: string[] }[];
  projectMemberships: { organizationId: string; projectId: string; roles: string[] }[];
}

/**
 * Loads the principal's own ACTIVE memberships with a principal-only scope (RLS exposes only own rows).
 * This is the sole source of authorization scope; request payloads never contribute.
 */
export async function loadMemberships(pool: pg.Pool, principalId: string): Promise<MembershipRows> {
  return withScope(pool, { principalId }, async (q) => {
    const orgs = await q.query<{ organization_id: string; roles: string[] }>(
      `SELECT m.organization_id, m.roles FROM jinxed.org_memberships m
       JOIN jinxed.organizations o ON o.id = m.organization_id AND o.status = 'ACTIVE'
       WHERE m.user_id = $1`,
      [principalId],
    );
    const projects = await q.query<{
      organization_id: string;
      project_id: string;
      roles: string[];
    }>(
      `SELECT organization_id, project_id, roles FROM jinxed.project_memberships
       WHERE user_id = $1 AND revoked_at IS NULL`,
      [principalId],
    );
    return {
      orgMemberships: orgs.rows.map((r) => ({ organizationId: r.organization_id, roles: r.roles })),
      projectMemberships: projects.rows.map((r) => ({
        organizationId: r.organization_id,
        projectId: r.project_id,
        roles: r.roles,
      })),
    };
  });
}
