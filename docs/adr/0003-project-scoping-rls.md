# ADR-0003 — Project scoping: transaction-local scope + forced RLS + service AuthZ

- Status: Accepted · Date: 2026-12-02 · Spec refs: §8.1, §14

## Decision

1. **Roles.** Migrations run with an admin connection and create objects owned by `jinxed_owner`
   (NOLOGIN). Services connect as `jinxed_app`: `LOGIN NOSUPERUSER NOBYPASSRLS NOINHERIT`, not owner of any
   table. Verified by `tests/integration/bootstrap.test.ts`.
2. **Forced RLS everywhere.** Every table in schema `jinxed` has `ENABLE` and `FORCE ROW LEVEL SECURITY`.
   An integration test fails if any table lacks either flag.
3. **Transaction-local scope.** Trusted service code calls `withScope(pool, scope, fn)` which runs
   `BEGIN; set_config('jinxed.principal_id'|'jinxed.org_id'|'jinxed.project_ids', …, true)`. The values
   are derived server-side from the authenticated principal and memberships — never from client payloads or
   agent output. `is_local = true` guarantees reset at COMMIT/ROLLBACK, so pooled connections cannot leak
   scope. Without scope, protected tables return zero rows (fail closed).
4. **Policies.** Project-scoped rows use `jinxed.project_in_scope(organization_id, project_id)`, which
   requires _both_ the org match and project membership in the scope list (a project id from another org is
   invisible even if injected into the list). Org-scoped rows use `organization_id = jinxed.current_org_id()`.
5. **Composite FKs.** Children reference `(organization_id, project_id)` so a row can never point at a parent
   in another org/project (e.g. `projects(organization_id, workspace_id) → workspaces(organization_id, id)`).
6. **RLS is defence in depth, not the only control.** The API performs RBAC/ABAC checks first (WP-02) and
   returns `NOT_FOUND` for out-of-scope ids (no enumeration).

7. **Writes.** Policies are split per command: SELECT may include the principal's own membership rows; INSERT/UPDATE
   are only allowed inside the active trusted scope (migration 0002). The runtime role has **no** UPDATE privilege on
   memberships and may only update `users.display_name/email` (migration 0003) — role changes are an explicit,
   authorized operation implemented in WP-02, never a plain UPDATE. No DELETE grants on identity tables.

## Consequences

New tables must follow the pattern; reviewers reject migrations without composite FKs and forced RLS.
Cross-project system jobs (scheduler) operate per project scope; a dedicated, audited system path will be
specified by ADR when needed (no BYPASSRLS role).

Update (WP-02): the authorized membership operations and the org project directory are specified in ADR-0014 and
ADR-0015 (migration 0004 tightens the write policies of 0001/0002 with in-DB role checks).
