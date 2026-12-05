# G09 end-to-end gate (Playwright)

`pnpm test:e2e` (mandatory step of `pnpm ci:check`) runs `g09.spec.ts` against:

- **`support/stack.ts`**: the real API (dev authenticator, test profile) on `127.0.0.1:4610`. It uses a fresh, migrated
  and seeded database on the compose Postgres (needs `JINXED_DB_ADMIN_URL` / `JINXED_DB_APP_URL`). It runs the
  production scheduler, verification and orchestration loops, and docker-sandboxed FAKE-harness workers that it starts
  on request. A control endpoint on `127.0.0.1:4612` (loopback only) offers `GET /ready`, `POST /workers`
  `{projectId}` and `GET /counts?user=` (database-derived totals used to cross-check the Global Command Center).
- **`next dev`** on `127.0.0.1:4611`. Dev identities exist only outside production builds. It builds into
  `apps/web/.next-e2e` so it never clashes with `next build`. `support/teardown.ts` restores `next-env.d.ts`.

Nothing between the browser and the database is mocked. The NATS outbox relay is not running.

Requirements: docker (sandbox image `node:22.12.0-alpine`) and `pnpm infra:up`. The pre-installed Chromium at
`/opt/pw-browsers/chromium` is used when present; this repository never runs `playwright install`.

- Every test fails on any uncaught page error or console error. The only exception is the expected document 404 of
  an unauthorized deep link.
- Accessibility is checked with `@axe-core/playwright` (WCAG 2.x A/AA); serious and critical violations fail.
- Set `JINXED_E2E_SCREENSHOTS=1` to rewrite the evidence screenshots in `docs/evidence/wp09/` (deviceScaleFactor 2).
