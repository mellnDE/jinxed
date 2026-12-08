# jinxed

> Shared Infrastructure, Isolated Intelligence.

jinxed is a model- and harness-independent platform for autonomous, multi-agent AI orchestration and verification
(see [`docs/JINXED_SPEC.md`](docs/JINXED_SPEC.md) and
[ADR-0026](docs/adr/0026-unified-multi-agent-providers-and-subscriptions.md)).

**Current status:** see [`docs/implementation-status.md`](docs/implementation-status.md) — it lists which
work packages (WP-00 through WP-10 and Track M2.5) are implemented and verified, and which external live
integration gates remain `BLOCKED` without operator-approved credentials (e.g. live G06 / G10b). Nothing here is
production-ready.

## Supported Agent & Model Integrations (Track M2.5 / ADR-0026)

- **Central LLM & Subscription Hub (`/global/providers`):** manage organization provider connections across Cloud APIs
  (`anthropic-api`, `openai-api`, `gemini-api`), local/self-hosted inference (`ollama`, `vllm`, `openai-compat`),
  operator subscription CLIs (`claude-code`, `codex`, `antigravity`, `gemini-cli`, `pi`, `opencode` via
  `operator_cli_session` in non-production profiles), interactive IDE/CLI agents (`@jinxed/mcp-bridge`), and
  deterministic `FakeHarness` simulators.
- **Credential-Injecting LLM Proxy (`/api/v1/worker/llm/*`):** encrypted write-only API key custody (`SecretBroker`),
  project grants, SSRF checks, output secret redaction, and token metering — workers never receive raw API keys, DB,
  NATS, or S3 credentials.
- **Multi-Agent Collaboration & Blind Isolation:** `(co-)orchestration`, Zone-isolated verification (`standard`,
  `critical`, `peer_review` with structured `reworkFeedback`, `council` 3-seat 2-of-3 consensus), Co-Orchestrator
  arbitration, and Zone A/B-guarded worker A2A messaging (`403 ZONE_BLIND_DENIED` on blind Zone B tasks).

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
pnpm dev                        # api :4000 (/api/v1), web :3000 (/global/providers), scheduler, worker
```

`JINXED_PROFILE` must be set explicitly for runtime processes (`pnpm dev` sets `development`; CLI
scripts default to `development`; tests use `test`). Dev authentication (`x-jinxed-dev-user` header)
is refused in the `production` profile and when `NODE_ENV=production`; `operator_cli_session` subscription
mode is likewise restricted to non-production profiles with explicit `operatorTermsAck`.

## Checks

```bash
pnpm lint && pnpm typecheck && pnpm test:unit && pnpm test:integration
pnpm ci:check                   # evidence report in artifacts/test-reports/
```

## Layout

`apps/` (`api`, `web`, `scheduler`, `worker`), `packages/` (domain modules incl. `harness-adapters`,
`mcp-bridge`, `orchestration`, `verification`, see spec §19), `scripts/` (`worker-pool.mjs`, `live-preflight.mjs`),
`tests/` (suites per category), `infrastructure/`, `docs/` (ADRs, requirements, status, test matrix, threat model,
runbooks). Working rules for contributors and agents: [`AGENTS.md`](AGENTS.md).
