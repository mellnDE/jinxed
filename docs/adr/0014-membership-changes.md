# ADR-0014 — Membership role changes: SECURITY DEFINER operations with in-DB re-checks, soft revoke

- Status: Accepted · Date: 2026-12-02 · Spec refs: §8.1, §14, §15 · Supersedes nothing; implements ADR-0003 §7

## Context

Migration 0003 removed `UPDATE` on `org_memberships`/`project_memberships` from the runtime role `jinxed_app`, so a
compromised or buggy request path cannot escalate roles with a plain `UPDATE`. WP-02 still needs adding members,
changing their roles and revoking them, as explicit, authorized operations.

Options considered: (a) insert-new/soft-revoke rows only (needs a new key per grant, history in the same table, and
still a column `UPDATE` for revocation); (b) `SECURITY DEFINER` functions that re-check the caller's rights inside the
database and are owned by a NOLOGIN role.

## Decision

Option (b), implemented in migration `0004_projects_wp02.sql`:

- New role `jinxed_definer`: `NOLOGIN NOSUPERUSER NOBYPASSRLS NOINHERIT`. `jinxed_app` is **not** a member (cannot
  `SET ROLE`; tested). The definer gets only targeted grants and `TO jinxed_definer` policies (read memberships,
  update `roles/revoked_at/version/granted_by/updated_at` of project memberships in scope).
- `jinxed.add_project_member(org, project, user, roles)` and `jinxed.change_project_member(org, project, user,
roles | NULL, expected_version)`; NULL roles = soft revoke (`revoked_at`). Both run `assert_member_manager`, which
  re-derives the caller from `current_principal_id()` and requires: project in the transaction scope, an **active**
  `project_owner`/`project_admin` membership of the caller, and that the target is not the caller (no
  self-modification). Additionally: only owners may grant, change or remove `project_owner`; the last owner cannot be
  removed; the target must be a member of the same organization; optimistic version check (`JX409` on stale).
- Concurrency (migration 0005, review fix): `assert_member_manager` takes a per-project `pg_advisory_xact_lock` before
  any check and is `VOLATILE`, so all membership changes of one project serialize and every check (caller role, last
  owner, version) reads post-lock state. Two owners revoking each other in parallel leave one owner
  (`tests/isolation/db-guards.test.ts`).
- Functions use `SET search_path = jinxed, pg_temp`, raise typed SQLSTATEs (`JX403/JX404/JX409/JX422`) mapped by the
  API to `FORBIDDEN/NOT_FOUND/CONFLICT/VALIDATION_ERROR`. `assert_member_manager` itself is not executable by
  `jinxed_app`. Since 0005 `jinxed_app` holds EXECUTE only on an explicit function allowlist (no default privilege).
- Direct `INSERT` into `project_memberships` by `jinxed_app` stays possible but the policy now requires the same
  owner/admin rule, or the bootstrap case (creator inserts itself as the first `project_owner` of a project without
  members while holding `org_owner/org_admin`). `org_memberships` inserts require an `org_owner` of the org in scope or
  the bootstrap of a brand-new org.
- No hard deletes: revocation is soft; re-adding re-activates the row and bumps its version. Every change writes a
  `project_audit_events` row and a `project_events` row in the same transaction (API).
- The API checks the same rules first (`@jinxed/authz`, action `project.members.manage` with ABAC on target roles);
  the DB check is defence in depth, not the primary control.

## Consequences

- Org membership role changes have **no** API in WP-02 (only org creation bootstraps the creator as `org_owner`).
  Org-level membership management/provisioning (SCIM/manual) remains an operator decision (ADR-0005).
- Revoked membership rows remain visible to their own user via the 0002 read policy; scope resolution ignores them
  (`revoked_at IS NULL`).
- Tests: `tests/integration/api-projects.test.ts` (membership changes, last owner), `tests/isolation/api-isolation.test.ts`
  (definer refusals, role membership, forged/foreign members), `tests/integration/rls-writes.test.ts` (unchanged).
