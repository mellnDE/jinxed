# PROJECT_STATE — jinxed

Working state for continuity across sessions/compactions. Verified per-WP evidence lives in
`docs/implementation-status.md`; this file says what is happening _now_ and what comes next.
Last updated: 2026-12-03 (WP-04 review round 2 APPROVE; round-2 fixes (0013) done; ci:check exit 0 at be3fbed).

## Goal and user instructions (verbatim intent)

- Implement jinxed fully as a greenfield project from `docs/JINXED_SPEC.md` (binding source of truth), WP-00 → WP-14 in
  dependency order (§18.1 DAG).
- Delegate independent WPs to agents; **separate contexts for implementation and review** (§0.1.4).
- Never skip security requirements or acceptance criteria. Mark done only after real, documented test runs.
- Missing external credentials → use fake providers, document blocked live integrations, never fake success.
- Real working software, not a visual prototype. Branch: `claude/lucid-mayer-7f91if` (push there; no PR unless asked).
- Keep `CLAUDE.md` (rules) and this file (state) separate; update this file after milestones.

## Status by work package

| WP                           | Status                      | Notes                                                                                           |
| ---------------------------- | --------------------------- | ----------------------------------------------------------------------------------------------- |
| WP-00 Bootstrap              | VERIFIED                    | review APPROVE (3 rounds); evidence `docs/evidence/ci-check-121337c0565f.json`                  |
| WP-01 Contracts + validation | VERIFIED; live PoCs BLOCKED | contracts v1 frozen (manifest + golden fixtures), ADR-0001..0013, `docs/integrations/*`         |
| WP-02 Identity/Org/Project   | VERIFIED                    | review APPROVE (2 rounds) + migration 0006 follow-up; evidence in docs/implementation-status.md |
| WP-03 Security foundation    | VERIFIED                    | review APPROVE (2 rounds); ci:check exit 0 at 6f057a8; migrations 0007–0010                     |
| WP-04 Task engine/bus/budget | REVIEW                      | round 2 APPROVE + fixes (0013) done; ci:check exit 0 at be3fbed; coordinator sets VERIFIED      |
| WP-05 … WP-14                | TODO                        | strictly after the previous gate                                                                |

## Current work in progress

- WP-04 review round 2: APPROVE for G04 with 1 MAJOR (lease starvation) + MINORs, fixed in migration 0013 (6c21df7,
  tests 8e5be11, docs bb4cd0f, be3fbed); next: coordinator sets VERIFIED, then WP-05. G05 gate obligations
  (ADR-0019): worker↔project binding; runtime consumers on a restricted NATS identity with per-consumer pull rights
  and a subject-limited control identity. Round 1 history: WP-04 review round 1 (CHANGES_REQUIRED) fixed: migration 0012 + engine (10010f1, 2b1673e), tests (b0c2bd2), docs
  (b6d2003) + evidence commit; finding → fix → test table in docs/implementation-status.md. Next: independent
  re-review of WP-04. Residual (documented): non-member agent can claim a lease via lease_acquire until WP-05 worker
  binding; runtime consumers still use the control NATS identity. Gaps for WP-05:
  worker↔project binding + lease issuance over the worker protocol; WP-08 replaces the self-reported acceptance check.
- Editing migrations 0011–0013 before review sign-off requires recreating the dev DB (drop/create, `db:migrate`, `db:seed:test`).
- Open (documented, not blocking G03; WP-05/WP-10 obligations): case-sensitive resource ids (WP-10 canonicalisation); per-task A/B zone exclusivity + runtime-bound session/zone (WP-05, ADR-0018);
  read-only denial audit is not fail-closed (logged); production KMS/WORM/scanner/secret backend (operator).
- After a container/worker restart: `dockerd &`, then `pnpm infra:up`, `pnpm db:migrate`. SeaweedFS needs
  `-volume.max=40` (compose.yaml) for two buckets.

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
- Secret scan flags secret REF NAMES in `secretName: '…'` payloads and regex sources → use constants/placeholders
  or a same-line `secret-scan:allow <reason>`; history findings need justified `.secret-scan-history-allow` entries.
- Postgres ARE regex repetition bound max is 255 (`{1,300}` fails at runtime) → use `length()` checks.
- Human governance changes through the preset matrix would lock Observe projects forever → governance path is
  separate (four-eyes approval for loosening, direct tightening; ADR-0016).

## Blockers (need operator input, spec §21)

- Live harness tests (G06): API keys for Pi/Codex/Claude (others P1). Live Git (G10b): sandbox GitHub repo + App install.
- Production: OIDC IdP, secret manager/KMS, WORM audit sink, mTLS PKI, host/region. CI on GitHub not yet observed running;
  Actions pinned by tag, not SHA.

## Environment notes

- Docker daemon must be started manually in fresh containers (`dockerd &`), then `pnpm infra:up`, `pnpm db:migrate`,
  `pnpm db:seed:test`. Ports: PG 55432, NATS 54222, S3 58333 (bound to 127.0.0.1).
- `pnpm ci:check` = all mandatory gates; report in `artifacts/test-reports/`, copy gate evidence to `docs/evidence/`.

## Next steps (in order)

1. Independent review of WP-04 (G04) → WP-05 worker + FakeHarness (G05) → WP-06 ∥ WP-07 → WP-08 → WP-09 ∥ WP-10 → …
