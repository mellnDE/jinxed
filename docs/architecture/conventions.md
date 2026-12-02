# Implementation conventions (read before writing code)

## Packages

- One domain boundary per package in `packages/<name>` (spec §19), name `@jinxed/<name>`, `"type": "module"`,
  `"exports": { ".": "./src/index.ts" }` (TS sources; apps are bundled by esbuild, web via Next).
- Add workspace deps as `"@jinxed/x": "workspace:*"`; third-party deps pinned exactly. Run `pnpm install`.
- Unit tests live next to code (`src/**/*.test.ts`). Cross-package suites live in `tests/<suite>/`
  (`@jinxed/tests` package — add any deps it imports to `tests/package.json`).
- Imports are extensionless (`moduleResolution: Bundler`). `verbatimModuleSyntax`: use `import type`.
- Dependency rules (`.dependency-cruiser.cjs`): no cycles, packages never import apps, worker never imports
  `pg`/`@jinxed/persistence`, contracts/domain stay infrastructure-free.

## Database

- New migration = new file `packages/persistence/migrations/NNNN_name.sql` (never edit applied ones). Start with
  `SET ROLE jinxed_owner; SET search_path = jinxed;` and end with `RESET ROLE;`, grant only what the runtime needs
  to `jinxed_app` (append-only tables: `SELECT, INSERT` only).
- Project-scoped table template:
  ```sql
  CREATE TABLE jinxed.things (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    organization_id uuid NOT NULL,
    project_id uuid NOT NULL,
    ...,
    version int NOT NULL DEFAULT 1,
    created_at timestamptz NOT NULL DEFAULT now(),
    UNIQUE (organization_id, project_id, id),
    FOREIGN KEY (organization_id, project_id) REFERENCES jinxed.projects(organization_id, id)
  );
  ALTER TABLE jinxed.things ENABLE ROW LEVEL SECURITY;
  ALTER TABLE jinxed.things FORCE ROW LEVEL SECURITY;
  CREATE POLICY things_scope ON jinxed.things USING (jinxed.project_in_scope(organization_id, project_id));
  ```
  Children of project-scoped rows reference `(organization_id, project_id, parent_id)`.
- All runtime access goes through `withScope(pool, scope, fn)` from `@jinxed/persistence` with a scope derived
  server-side (principal + org + permitted project ids). Never build scope from request bodies.
- Optimistic locking: `UPDATE ... SET version = version + 1 WHERE id = $1 AND version = $2`; 0 rows → `CONFLICT`.

## API

- Fastify routes under `/api/v1`, JSON-schema validated (TypeBox), typed errors via `JinxedError` (§15). Out-of-scope or
  unknown ids → `NOT_FOUND` (same body as truly missing). Mutations accept `Idempotency-Key`; updates `If-Match`.
- Every endpoint authenticates and authorizes; no endpoint relies on UI checks.

## Tests

- Integration tests use the real compose stack: `createTestDatabase({ seed: true })` from `tests/support/db.ts` creates a
  fresh migrated DB per file; call `drop()` in `afterAll`. Seeded fictional ids are in `SEED` (`@jinxed/persistence`).
- Never skip/disable tests; suites without tests fail. Fake providers must be labeled `fake` in data and UI.
- Credential-shaped test values must be assembled at runtime (the secret scanner rejects literals).

## Evidence

- `pnpm ci:check` writes `artifacts/test-reports/ci-check-<sha>.json`; copy gate evidence to `docs/evidence/` and
  reference it from `docs/implementation-status.md`.
