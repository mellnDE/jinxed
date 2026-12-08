import { describe, expect, it } from 'vitest';
import {
  ACTIONS,
  ACTION_MATRIX,
  PROJECT_ROLES,
  authorize,
  buildPrincipal,
  resolveScope,
  type Action,
  type AuthzPrincipal,
  type OrgRole,
  type ProjectRole,
} from './index';

const ORG_A = '00000000-0000-4000-8000-00000000a001';
const ORG_B = '00000000-0000-4000-8000-00000000b001';
const P_A1 = '00000000-0000-4000-8000-00000000a201';
const P_A2 = '00000000-0000-4000-8000-00000000a202';
const P_B1 = '00000000-0000-4000-8000-00000000b201';
const ME = '00000000-0000-4000-8000-0000000000a1';
const OTHER = '00000000-0000-4000-8000-0000000000a2';

function principal(
  orgRoles: OrgRole[],
  projectRoles: ProjectRole[] = [],
  kind: AuthzPrincipal['kind'] = 'human',
): AuthzPrincipal {
  return buildPrincipal({
    id: ME,
    kind,
    orgMemberships: orgRoles.length ? [{ organizationId: ORG_A, roles: orgRoles }] : [],
    projectMemberships: projectRoles.length
      ? [{ organizationId: ORG_A, projectId: P_A1, roles: projectRoles }]
      : [],
  });
}
const projA1 = { organizationId: ORG_A, projectId: P_A1, lifecycle: 'ACTIVE' as const };

// Expected project-role → action matrix (independent restatement of the spec decision, not derived from code).
const PROJECT_EXPECTED: Record<string, ProjectRole[]> = {
  'project.read': [...PROJECT_ROLES],
  'project.members.read': [...PROJECT_ROLES],
  'project.orchestration.read': [...PROJECT_ROLES],
  'project.assignments.read': [...PROJECT_ROLES],
  'project.events.subscribe': [...PROJECT_ROLES],
  'project.update': ['project_owner', 'project_admin'],
  'project.activate': ['project_owner', 'project_admin'],
  'project.resume': ['project_owner', 'project_admin'],
  'project.pause': ['project_owner', 'project_admin', 'operator'],
  'project.archive': ['project_owner'],
  'project.orchestration.update': ['project_owner', 'project_admin'],
  'project.assignments.create': ['project_owner', 'project_admin'],
  'project.members.manage': ['project_owner', 'project_admin'],
  'project.policy.read': [...PROJECT_ROLES],
  'project.policy.manage': ['project_owner', 'project_admin'],
  'project.autonomy.read': [...PROJECT_ROLES],
  'project.autonomy.update': ['project_owner', 'project_admin'],
  'project.killswitch.engage': ['project_owner', 'project_admin', 'operator'],
  'project.killswitch.release': ['project_owner', 'project_admin'],
  'project.actions.submit': [...PROJECT_ROLES],
  'project.approvals.read': [...PROJECT_ROLES],
  'project.approvals.decide': ['project_owner', 'project_admin', 'reviewer'],
  'project.approvals.revoke': [
    'project_owner',
    'project_admin',
    'operator',
    'contributor',
    'reviewer',
  ],
  'project.artifacts.read': [...PROJECT_ROLES],
  'project.artifacts.write': ['project_owner', 'project_admin', 'operator', 'contributor'],
  'project.artifacts.grant': ['project_owner', 'project_admin', 'operator', 'contributor'],
  'project.contexts.read': [...PROJECT_ROLES],
  'project.contexts.write': ['project_owner', 'project_admin', 'operator', 'contributor'],
  'project.contexts.manage': ['project_owner', 'project_admin'],
  'project.tasks.read': [...PROJECT_ROLES],
  'project.tasks.write': ['project_owner', 'project_admin', 'operator', 'contributor'],
  'project.tasks.cancel': ['project_owner', 'project_admin', 'operator', 'contributor'],
  'project.budget.read': [...PROJECT_ROLES],
  'project.budget.manage': ['project_owner', 'project_admin'],
  'project.workers.enroll': ['project_owner', 'project_admin'],
  'project.workers.manage': ['project_owner', 'project_admin'],
  'project.orchestration.request': ['project_owner', 'project_admin', 'operator', 'contributor'],
  'project.orchestration.decide': ['project_owner', 'project_admin'],
  'project.orchestration.answer': ['project_owner', 'project_admin', 'operator', 'contributor'],
  'project.verification.read': [...PROJECT_ROLES],
  'project.verification.manage': ['project_owner', 'project_admin'],
  'project.reviews.submit': [...PROJECT_ROLES],
  'project.test_baselines.write': ['project_owner', 'project_admin'],
  'project.git.read': [...PROJECT_ROLES],
  'project.git.manage': ['project_owner', 'project_admin'],
  'project.git.write': ['project_owner', 'project_admin', 'operator', 'contributor'],
  'project.git.review': ['project_owner', 'project_admin', 'operator', 'contributor', 'reviewer'],
  'project.git.merge': ['project_owner', 'project_admin', 'operator'],
  'project.git.reconcile': ['project_owner', 'project_admin', 'operator'],
  'project.sessions.read': [...PROJECT_ROLES],
  'project.audit.read': ['project_owner', 'project_admin', 'auditor'],
  'project.providers.read': [...PROJECT_ROLES],
  'project.providers.manage': ['project_owner', 'project_admin'],
};
const ORG_EXPECTED: Record<string, OrgRole[]> = {
  'organization.read': ['org_owner', 'org_admin', 'operator', 'auditor', 'member'],
  'workspace.read': ['org_owner', 'org_admin', 'operator', 'auditor', 'member'],
  'workspace.create': ['org_owner', 'org_admin'],
  'project.directory.read': ['org_owner', 'org_admin'],
  'project.create': ['org_owner', 'org_admin'],
  'organization.workers.read': ['org_owner', 'org_admin'],
  'organization.workers.manage': ['org_owner', 'org_admin'],
  'organization.agents.read': ['org_owner', 'org_admin', 'operator', 'auditor', 'member'],
  'organization.agents.manage': ['org_owner', 'org_admin'],
  'organization.providers.read': ['org_owner', 'org_admin', 'operator', 'auditor', 'member'],
  'organization.providers.manage': ['org_owner', 'org_admin'],
};

describe('authz action matrix', () => {
  it('every action in the matrix has an expectation in this test (no untested action)', () => {
    const expected = new Set([
      ...Object.keys(PROJECT_EXPECTED),
      ...Object.keys(ORG_EXPECTED),
      'organization.create',
    ]);
    expect(new Set(ACTIONS)).toEqual(expected);
  });

  for (const [action, allowed] of Object.entries(PROJECT_EXPECTED)) {
    for (const role of PROJECT_ROLES) {
      const want = allowed.includes(role);
      it(`${action} with project role ${role} → ${want ? 'allow' : 'deny'}`, () => {
        const d = authorize(principal(['member'], [role]), action, {
          ...projA1,
          targetUserId: OTHER,
          requestedRoles: ['viewer'],
        });
        expect(d.allow).toBe(want);
        if (!want) expect(d).toEqual({ allow: false, reason: 'ROLE_REQUIRED' });
      });
    }
  }

  for (const [action, allowed] of Object.entries(ORG_EXPECTED)) {
    for (const role of ['org_owner', 'org_admin', 'operator', 'auditor', 'member'] as OrgRole[]) {
      const want = allowed.includes(role);
      it(`${action} with org role ${role} → ${want ? 'allow' : 'deny'}`, () => {
        expect(authorize(principal([role]), action, { organizationId: ORG_A }).allow).toBe(want);
      });
    }
  }

  it('organization.create is allowed for any authenticated human only', () => {
    expect(authorize(principal([]), 'organization.create').allow).toBe(true);
    expect(authorize(principal([], [], 'agent'), 'organization.create')).toEqual({
      allow: false,
      reason: 'PRINCIPAL_KIND',
    });
  });
});

describe('default deny and visibility', () => {
  it('unknown actions and prototype keys are denied', () => {
    const p = principal(['org_owner'], ['project_owner']);
    for (const a of ['project.delete', 'toString', '__proto__', 'constructor', '']) {
      expect(authorize(p, a, projA1)).toEqual({ allow: false, reason: 'UNKNOWN_ACTION' });
    }
  });

  it('management role alone does not grant project content (org_owner without membership)', () => {
    const owner = principal(['org_owner']);
    for (const action of Object.keys(PROJECT_EXPECTED)) {
      expect(authorize(owner, action, projA1)).toEqual({ allow: false, reason: 'NOT_VISIBLE' });
    }
    // ...but it may read the metadata directory of its own org
    expect(authorize(owner, 'project.directory.read', { organizationId: ORG_A }).allow).toBe(true);
  });

  it('a member of project A1 cannot act on A2 or on a project of another org', () => {
    const p = principal(['member'], ['project_owner']);
    for (const action of Object.keys(PROJECT_EXPECTED)) {
      expect(authorize(p, action, { ...projA1, projectId: P_A2 }).allow).toBe(false);
      expect(authorize(p, action, { organizationId: ORG_B, projectId: P_B1 }).allow).toBe(false);
    }
  });

  it('a forged organizationId for a known project id is NOT_VISIBLE', () => {
    const p = principal(['member'], ['project_owner']);
    expect(authorize(p, 'project.read', { organizationId: ORG_B, projectId: P_A1 })).toEqual({
      allow: false,
      reason: 'NOT_VISIBLE',
    });
  });

  it('org actions on a foreign org are NOT_VISIBLE; missing resource attributes are INVALID_RESOURCE', () => {
    const p = principal(['org_owner']);
    expect(authorize(p, 'workspace.read', { organizationId: ORG_B })).toEqual({
      allow: false,
      reason: 'NOT_VISIBLE',
    });
    expect(authorize(p, 'workspace.read', {})).toEqual({
      allow: false,
      reason: 'INVALID_RESOURCE',
    });
    expect(authorize(p, 'project.read', { projectId: P_A1 })).toEqual({
      allow: false,
      reason: 'INVALID_RESOURCE',
    });
  });

  it('non-human principals are denied every action', () => {
    for (const kind of ['agent', 'service', 'worker'] as const) {
      const p = principal(['org_owner'], ['project_owner'], kind);
      for (const a of ACTIONS) expect(authorize(p, a, projA1).allow).toBe(false);
    }
  });
});

describe('ABAC rules', () => {
  const owner = principal(['member'], ['project_owner']);
  const admin = principal(['member'], ['project_admin']);

  it('content mutations are denied on read-only lifecycles and when lifecycle is unknown', () => {
    const mutations: Action[] = [
      'project.update',
      'project.orchestration.update',
      'project.assignments.create',
      'project.members.manage',
      'project.tasks.write',
      'project.budget.manage',
      'project.providers.manage',
    ];
    for (const a of mutations) {
      for (const lifecycle of ['ARCHIVED', 'DELETING', 'DELETED', undefined] as const) {
        expect(
          authorize(owner, a, {
            ...projA1,
            lifecycle,
            targetUserId: OTHER,
            requestedRoles: ['viewer'],
          }),
        ).toEqual({ allow: false, reason: 'RESOURCE_READ_ONLY' });
      }
    }
    // reads stay allowed on archived projects
    expect(authorize(owner, 'project.read', { ...projA1, lifecycle: 'ARCHIVED' }).allow).toBe(true);
  });

  it('membership management: no self modification, owner role only by owners', () => {
    expect(
      authorize(owner, 'project.members.manage', {
        ...projA1,
        targetUserId: ME,
        requestedRoles: ['viewer'],
      }),
    ).toEqual({ allow: false, reason: 'SELF_MODIFICATION' });
    expect(
      authorize(admin, 'project.members.manage', {
        ...projA1,
        targetUserId: OTHER,
        requestedRoles: ['project_owner'],
      }),
    ).toEqual({ allow: false, reason: 'OWNER_ROLE_REQUIRES_OWNER' });
    expect(
      authorize(admin, 'project.members.manage', {
        ...projA1,
        targetUserId: OTHER,
        targetCurrentRoles: ['project_owner'],
      }),
    ).toEqual({ allow: false, reason: 'OWNER_ROLE_REQUIRES_OWNER' });
    expect(
      authorize(owner, 'project.members.manage', {
        ...projA1,
        targetUserId: OTHER,
        requestedRoles: ['project_owner'],
      }).allow,
    ).toBe(true);
    expect(authorize(owner, 'project.members.manage', projA1)).toEqual({
      allow: false,
      reason: 'INVALID_RESOURCE',
    });
  });

  it('matrix rules are frozen at type level and contain no wildcard roles', () => {
    for (const rule of Object.values(ACTION_MATRIX)) {
      expect(JSON.stringify(rule)).not.toContain('*');
    }
  });
});

describe('scope resolution', () => {
  it('derives project ids of the requested org only, sorted', () => {
    const p = buildPrincipal({
      id: ME,
      kind: 'human',
      orgMemberships: [
        { organizationId: ORG_A, roles: ['member'] },
        { organizationId: ORG_B, roles: ['org_owner'] },
      ],
      projectMemberships: [
        { organizationId: ORG_A, projectId: P_A2, roles: ['viewer'] },
        { organizationId: ORG_A, projectId: P_A1, roles: ['contributor'] },
        { organizationId: ORG_B, projectId: P_B1, roles: ['project_owner'] },
      ],
    });
    expect(resolveScope(p, ORG_A)).toEqual({
      principalId: ME,
      organizationId: ORG_A,
      projectIds: [P_A1, P_A2],
    });
    expect(resolveScope(p, ORG_B)?.projectIds).toEqual([P_B1]);
  });

  it('fails closed without org membership and drops unknown roles / orphan project memberships', () => {
    const p = buildPrincipal({
      id: ME,
      kind: 'human',
      orgMemberships: [{ organizationId: ORG_A, roles: ['superuser'] }],
      projectMemberships: [{ organizationId: ORG_A, projectId: P_A1, roles: ['project_owner'] }],
    });
    expect(p.orgRoles.size).toBe(0);
    expect(p.projects.size).toBe(0);
    expect(resolveScope(p, ORG_A)).toBeNull();
    expect(resolveScope(principal([]), ORG_A)).toBeNull();
    const q = buildPrincipal({
      id: ME,
      kind: 'human',
      orgMemberships: [{ organizationId: ORG_A, roles: ['member'] }],
      projectMemberships: [{ organizationId: ORG_A, projectId: P_A1, roles: ['god'] }],
    });
    expect(resolveScope(q, ORG_A)?.projectIds).toEqual([]);
  });
});
