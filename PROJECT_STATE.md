# PROJECT_STATE — jinxed

Working state for continuity across sessions/compactions. Verified per-WP evidence lives in
`docs/implementation-status.md`; this file says what is happening _now_ and what comes next.
Last updated: 2026-12-02 (after WP-02 implementation, before WP-02 review).

## Goal and user instructions (verbatim intent)

- Implement jinxed fully as a greenfield project from `docs/JINXED_SPEC.md` (binding source of truth), WP-00 → WP-14 in
  dependency order (§18.1 DAG).
- Delegate independent WPs to agents; **separate contexts for implementation and review** (§0.1.4).
- Never skip security requirements or acceptance criteria. Mark done only after real, documented test runs.
- Missing external credentials → use fake providers, document blocked live integrations, never fake success.
- Real working software, not a visual prototype. Branch: `claude/lucid-mayer-7f91if` (push there; no PR unless asked).
- Keep `CLAUDE.md` (rules) and this file (state) separate; update this file after milestones.

## Status by work package

| WP                           | Status                      | Notes                                                                                                                                                                                            |
| ---------------------------- | --------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| WP-00 Bootstrap              | VERIFIED                    | review APPROVE (3 rounds); evidence `docs/evidence/ci-check-121337c0565f.json`                                                                                                                   |
| WP-01 Contracts + validation | VERIFIED; live PoCs BLOCKED | contracts v1 frozen (manifest + golden fixtures), ADR-0001..0013, `docs/integrations/*`                                                                                                          |
| WP-02 Identity/Org/Project   | REVIEW                      | implemented by agent (commits 28d429e..0899f30); ci:check exit 0 at `a4c87cd`; review APPROVE_WITH_FIXES (0 blocker/major, 6 minor) → fixes in progress by implementation agent (migration 0005) |
| WP-03 … WP-14                | TODO                        | strictly after the previous gate                                                                                                                                                                 |

## Current work in progress

- WP-02 review findings being fixed: (1) last-owner rule race → advisory lock; (2) DB trigger/policy role checks + activation
  preconditions mirror authz; (3) Idempotency-Key on PATCH/DELETE; (4) SSE cross-project cursor test; (5) generated API
  client; (6) per-function EXECUTE grants + allowlist test. Then: same reviewer re-verifies → mark VERIFIED.
- Dev DB contains one manual "Wizard Smoke" project (harmless synthetic data; `docker compose down -v` resets).

## Key decisions (details in docs/adr)

- Native core, AX optional (ADR-0001). Stack pinned (ADR-0002): Node 22, pnpm 10.28, TS 5.9, Fastify 5, Next 15, PG 16,
  NATS 2.10, **SeaweedFS** for S3 (MinIO not pullable → no Object Lock; WORM sink = production blocker).
- RLS: tx-local `set_config` scope, FORCE RLS, non-owner `jinxed_app`, per-command policies, no runtime UPDATE on
  memberships; role changes via SECURITY DEFINER functions owned by NOLOGIN `jinxed_definer` (ADR-0003, ADR-0014).
- AuthZ: default deny; org owners without membership see project metadata only (ADR-0015).
- `JINXED_PROFILE` must be explicit (no fail-open default); dev auth refused in production / NODE_ENV=production.
- Agents submit `AgentMessageDraft` (no identity fields); gateway sets identity.
- Apps bundled by esbuild; only declared deps external; `smoke:dist` starts each built app in ci:check.
- Review is same model family (ADR-0013) — documented limitation.

## Failed / rejected approaches (do not repeat)

- MinIO images (Docker Hub denied, quay.io blocked). Python string-replace on Prettier-aligned markdown tables silently
  fails → edit table rows by line or regex and verify.
- `.pnpm` excluded in depcruise made node_modules rules dead; unsafe-regex in depcruise rules is rejected (use simple paths).
- Credential-shaped literals in tests trip the secret scanner → assemble at runtime; regex sources need
  `secret-scan:allow <reason>` on the same line.

## Blockers (need operator input, spec §21)

- Live harness tests (G06): API keys for Pi/Codex/Claude (others P1). Live Git (G10b): sandbox GitHub repo + App install.
- Production: OIDC IdP, secret manager/KMS, WORM audit sink, mTLS PKI, host/region. CI on GitHub not yet observed running;
  Actions pinned by tag, not SHA.

## Environment notes

- Docker daemon must be started manually in fresh containers (`dockerd &`), then `pnpm infra:up`, `pnpm db:migrate`,
  `pnpm db:seed:test`. Ports: PG 55432, NATS 54222, S3 58333 (bound to 127.0.0.1).
- `pnpm ci:check` = all mandatory gates; report in `artifacts/test-reports/`, copy gate evidence to `docs/evidence/`.

## Next steps (in order)

1. WP-02 independent review → fixes → VERIFIED.
2. WP-03 security foundation (policy engine, action broker, approvals, secret broker fake, context/artifact gateway,
   audit hash chain + checkpoints + `audit:verify`, sandbox/egress interface, path guard, prompt-injection fixtures; G03).
3. WP-04 task engine/outbox/NATS/budget/leases (G04) → WP-05 worker + FakeHarness (G05) → WP-06 ∥ WP-07 → WP-08 → WP-09 ∥ WP-10 → …
