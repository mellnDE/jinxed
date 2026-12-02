# jinxed

> Shared Infrastructure, Isolated Intelligence.

jinxed is a model- and harness-independent platform for autonomous but governed AI organizations
(see [`docs/JINXED_SPEC.md`](docs/JINXED_SPEC.md)). This repository is a greenfield build.

**Current status:** see [`docs/implementation-status.md`](docs/implementation-status.md) — it lists which
work packages are actually implemented and verified, and which are blocked (e.g. live harness and
GitHub integrations without operator-approved credentials). Nothing here is production-ready.

## Requirements

- Node.js 22 LTS (`.nvmrc`), pnpm 10 (`packageManager` field; `corepack enable`)
- Docker with Compose v2 (local Postgres 16, NATS JetStream 2.10, SeaweedFS S3)

## Quick start (local development, synthetic data only)

```bash
corepack enable
pnpm install --frozen-lockfile
cp .env.example .env            # optional; .env.example is used as fallback outside production
pnpm infra:up                   # starts dependencies and creates buckets
pnpm db:migrate
pnpm db:seed:test               # 2 fictional orgs x 2 projects, dev users alice/arno/bob/vera
pnpm dev                        # api :4000, web :3000, scheduler, worker
```

`JINXED_PROFILE` must be set explicitly for runtime processes (`pnpm dev` sets `development`; CLI
scripts default to `development`; tests use `test`). Dev authentication (`x-jinxed-dev-user` header)
is refused in the `production` profile and when `NODE_ENV=production`. As of WP-00 no `/api/v1`
route exists yet; authenticated routes arrive with WP-02.

## Checks

```bash
pnpm lint && pnpm typecheck && pnpm test:unit && pnpm test:integration
pnpm ci:check                   # evidence report in artifacts/test-reports/
```

## Layout

`apps/` (api, web, scheduler, worker), `packages/` (domain modules, see spec §19), `tests/`
(suites per category), `infrastructure/`, `docs/` (ADRs, requirements, status, test matrix, threat
model, runbooks). Working rules for contributors and agents: [`AGENTS.md`](AGENTS.md).
