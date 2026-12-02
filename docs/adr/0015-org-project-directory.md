# ADR-0015 — Authorization model for WP-02 and the metadata-only org project directory

- Status: Accepted · Date: 2026-12-02 · Spec refs: §5.1 (REQ-020), §5.2, §8.1, §15

## Decision

1. **Default deny matrix.** `@jinxed/authz` (`ACTION_MATRIX`) lists every action with the org or project roles that may
   perform it; anything not listed is denied. Visibility of project content comes **only** from an active project
   membership in the same organization. Denials that would reveal existence map to `NOT_FOUND` (identical body to a
   missing id); a visible project with insufficient role gets `FORBIDDEN`; mutations on read-only lifecycles
   (`ARCHIVED`, `DELETING`, `DELETED`) get `CONFLICT`.
2. **Management role ≠ content access.** `org_owner`/`org_admin` without a project membership see a project only
   through `GET /workspaces/{id}/projects` entries with `access: "metadata"`: id, slug, name, lifecycle, workspace,
   version, timestamps — never `goal`, members, orchestration, assignments, events or audit. In the DB this is the
   `SECURITY DEFINER` function `jinxed.org_project_directory(org, workspace)` (owner `jinxed_definer`, see ADR-0014)
   which re-checks `org_owner/org_admin` of the org in scope and returns only those columns. All other project
   endpoints return 404 for them. Other org roles (`operator`, `auditor`, `member`) get no directory.
3. **Who may create.** Organizations: any authenticated **human** principal (becomes `org_owner`); workspaces and
   projects: `org_owner`/`org_admin` (project creator becomes `project_owner`). The spec's _Workspace Admin_ role is
   not modelled yet (no workspace memberships table) — gap, see implementation status.
4. **Lifecycle permissions.** activate/resume: owner/admin; pause: owner/admin/operator; archive: owner only. The pure
   lifecycle machine lives in `packages/domain` (infrastructure-free per dependency rules, reusable by scheduler/UI);
   the DB trigger `projects_lifecycle_guard` (migration 0005) enforces the same transition set, the same roles per
   target state and per content column (name/goal → owner/admin, archive → owner, pause → owner/admin/operator), and
   the activation preconditions (valid current profile, active owner). Activation requires an active project owner,
   the actor's membership and a valid orchestration profile (Primary + Co configured), §5.2. `ACTIVE` must be paused
   before archiving.
5. **Principal kinds.** `service`, `agent` and `worker` principals are denied every WP-02 action; they will receive
   dedicated short-lived scopes (spec §8.1), never user management rights.
6. **Scope derivation.** `resolveScope(principal, organizationId)` builds `{principalId, organizationId, projectIds}`
   from memberships loaded server-side (`loadMemberships`, principal-only RLS scope). Request bodies, query strings
   and headers never contribute; unknown body fields are stripped by schema validation (tested with forged ids).
7. **SSE.** Authorized on subscribe like any project read; memberships are re-loaded from the DB on every poll and the
   event query re-checks the caller's active membership in the same SQL statement, so events committed together with
   a revocation never reach the revoked user. Cursors are per-project sequences.

## DB enforcement scope

The database re-checks the role rules listed in `DB_ENFORCEMENT` in `packages/authz/src/index.ts`. Two rules are
API-only today: the read-only rule for child rows of an ARCHIVED project (profiles, assignments, memberships) and the
principal-kind rule (no service/agent principals exist yet).

## Consequences

The org project directory is the only path by which non-members learn that a project exists, and only for org
owners/admins of that org. Global aggregates (spec §16.2) must reuse it rather than widening RLS.
