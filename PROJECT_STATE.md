# PROJECT_STATE — jinxed

Working state for continuity across sessions/compactions. Verified per-WP evidence lives in
`docs/implementation-status.md`; this file says what is happening _now_ and what comes next.
Last updated: 2026-12-05 (WP-09 review round 1 fixes done locally, not pushed; back to REVIEW).

## Goal and user instructions (verbatim intent)

- Implement jinxed fully as a greenfield project from `docs/JINXED_SPEC.md` (binding source of truth), WP-00 → WP-14 in
  dependency order (§18.1 DAG).
- Delegate independent WPs to agents; **separate contexts for implementation and review** (§0.1.4).
- Never skip security requirements or acceptance criteria. Mark done only after real, documented test runs.
- Missing external credentials → use fake providers, document blocked live integrations, never fake success.
- Real working software, not a visual prototype. Branch: `claude/lucid-mayer-7f91if` (push there; no PR unless asked).
- Keep `CLAUDE.md` (rules) and this file (state) separate; update this file after milestones.

## Status by work package

| WP                             | Status                         | Notes                                                                                           |
| ------------------------------ | ------------------------------ | ----------------------------------------------------------------------------------------------- |
| WP-00 Bootstrap                | VERIFIED                       | review APPROVE (3 rounds); evidence `docs/evidence/ci-check-121337c0565f.json`                  |
| WP-01 Contracts + validation   | VERIFIED; live PoCs BLOCKED    | contracts v1 frozen (manifest + golden fixtures), ADR-0001..0013, `docs/integrations/*`         |
| WP-02 Identity/Org/Project     | VERIFIED                       | review APPROVE (2 rounds) + migration 0006 follow-up; evidence in docs/implementation-status.md |
| WP-03 Security foundation      | VERIFIED                       | review APPROVE (2 rounds); ci:check exit 0 at 6f057a8; migrations 0007–0010                     |
| WP-04 Task engine/bus/budget   | VERIFIED                       | review APPROVE (3 rounds); ci:check exit 0 at def3c82; migrations 0011–0013                     |
| WP-05 Worker + FakeHarness     | VERIFIED                       | review APPROVE (3 rounds); ci:check exit 0 at 2d2b902; migrations 0014–0015, ADR-0020           |
| WP-07 Orchestrator/delegation  | VERIFIED                       | review APPROVE (2 rounds); ci:check exit 0 at d95742c; migrations 0016–0017, ADR-0021           |
| WP-06 Native harnesses         | NON-LIVE VERIFIED; G06 BLOCKED | review APPROVE (2 rounds) non-live; migrations 0018–0020, ADR-0022; live needs operator creds   |
| WP-08 Verification/arbitration | VERIFIED                       | review APPROVE (3 rounds); ci:check exit 0 at f171502; migrations 0021–0024, ADR-0023           |
| WP-10 Git provider/issues/PRs  | VERIFIED (G10a); G10b BLOCKED  | review APPROVE (2 rounds); ci:check exit 0 at aadfb62; migrations 0025–0027, ADR-0024           |
| WP-09 Command centers          | REVIEW (round 1 fixed)         | G09 e2e gate 10 tests; ADR-0025; migrations 0028–0029; round-2 review pending                   |
| WP-11 … WP-14                  | TODO                           | strictly after the previous gate                                                                |

## Current work in progress

- WP-09 → REVIEW. 25df2cd..33c8a5f pushed by the coordinator; review round 1 (REQUEST_CHANGES) resolved in local
  commits d9c47c7..HEAD (NOT pushed): M1 approval payload preview (migration 0028), M2 inputArtifactRefs key, M3a
  blind policies on action_requests/approvals/action_executions/budget_reservations (migration 0029) +
  `tests/isolation/read-models-blind.test.ts`, M3b/M3c e2e SSE reconnect + revocation, real bug fixed: SSE/activity
  ordered by the `seq::text` alias (lexicographic) → duplicates; minors 1–9 and plausible items (see
  `docs/implementation-status.md` › WP-09 › Review round 1). Read-model API (`read-models.ts`, overview set-based),
  web (`apps/web/app/**`), G09 gate (`tests/e2e/`: `support/stack.ts` real API + loops + docker FAKE workers, control
  :4612, logs to stderr; `next dev` :4611 `JINXED_WEB_DIST_DIR=.next-e2e`; API :4610). Scratch DB `jx_wp09_ci` (never
  the `jinxed` DB). Screenshots only with `JINXED_E2E_SCREENSHOTS=1`. ci:check exit 0 at `c3dc0fd`
  (`docs/evidence/ci-check-c3dc0fd015fc.json`, e2e 10/10). Next: round-2 review of WP-09.
  Gotchas: Playwright CSS pierces the Next dev overlay's shadow root (scope selectors to `#main`); screenshots need
  `caret: 'initial'` (else hydration warnings); sr-only text inside scroll containers needs a positioned wrapper;
  long DEV identity labels widen the top-bar select (capped at 16rem); `ORDER BY x` binds to a SELECT alias `x` first
  (never alias a cast to the column name you order by);
  docker may be down after a session restart (`dockerd &`, `pnpm infra:up`).

- WP-10 VERIFIED for G10a (review APPROVE, round 2; all commits pushed through e577748; dev DB `jinxed` migrated
  through 0027). G10b BLOCKED (runbook `docs/runbooks/live-git-g10b.md`). Accepted minors with owners:
  docs/implementation-status.md › WP-10 "Review round 2" — notably: verify the merge result / require base up to
  date before any real merge (G10b), GitHub readTree symlinks/submodules + per-blob calls (G10b), runner file mode (WP-12).
- History: WP-10 implementation commits 69cf9dd..a8a3cb3.
  Migrations 0025 (registry, pushes, mirrors, merge attempts, webhook receipts, links, releases, guards, verification
  head-SHA binding) + 0026 (guard fixes; executor constraint `git.provider.*`) — 0025 is committed: fix forward only.
  Packages `@jinxed/git-provider`, `@jinxed/pull-request-manager`, `@jinxed/software-lifecycle`; broker executor
  injection; API `/projects/{id}/git/*`, `/api/v1/webhooks/{provider}`, worker `/leases/git/*`. Tests:
  `tests/integration/git-{g10a,api}.test.ts`, `tests/{security,chaos,isolation,adversarial}/git-*.test.ts`, helpers
  `tests/support/git.ts`. Gaps: docs/implementation-status.md › WP-10 evidence. ci:check exit 0 at `a77a6c8`
  (`docs/evidence/ci-check-a77a6c8b650c.json`, scratch DB `jx_wp10_ci`).
- WP-10 review round 1 (REQUEST_CHANGES: B1, M1, M2, minors 1–8) fixed in migration 0027 (0025/0026 pushed + frozen)
  and local commits (NOT pushed): the candidate is the pushed TREE (`git_pushes.tree_digest` → run
  `candidate_tree_digest`; trusted runner `gitTrees` reads + re-hashes it; gate + DB guard re-check; zone C/D read the
  pushed change via `POST /leases/git/candidate`, zone B stays blind by design); approvals only from
  write/maintain/admin (`reviewer_permission`) and never `bot_login`; merge outcome + PR/issue mirrors system-only
  (`asSystemPrincipal`); minors per docs/implementation-status.md › WP-10 "Review round 1". Tests:
  `tests/security/git-review-round1.test.ts` + updated G10a/adversarial/unit tests. Scratch DB `jx_wp10_ci` (recreated
  with 0027); the dev DB `jinxed` stays at 0026 — never touch it. Commits 16d4a25, 68434a4, aadfb62 (+ evidence
  commit); ci:check exit 0 at `aadfb62` (`docs/evidence/ci-check-aadfb62b9fd3.json`).
- WP-10 gotchas: FOR UPDATE under RLS needs the UPDATE policy → system-only tables are locked as system or by advisory
  lock (merge guard: `pg_advisory_xact_lock('jinxed.git_merge:'||pr)`); policy runs before the executor, so a
  re-merge first needs approval then gets ALREADY_MERGED; the DB merge-attempt trigger refuses agents with JX409
  before RLS; a test baseline for Git candidates must read `/workspace/candidate` (artifacts are in
  `/workspace/artifacts`); a test `TrustedRunner` needs `gitTrees` for Git runs (else they stay due).
- WP-07 VERIFIED (review APPROVE, 2 rounds; migrations 0016–0017, `@jinxed/orchestration`, ADR-0021). Accepted gaps:
  ADR-0021 › Known gaps + "Accepted gaps — review round 2" (dashless UUIDs → WP-10, lock order → WP-12, unverified
  capabilities → WP-06; leases not routed to the allocated instance).
- Dev DB: `jinxed` was recreated with the user's approval and migrated/seeded (0001–0017); `jinxed_wp07` (round-0
  ci:check DB) is left in place.
- WP-05 VERIFIED (review APPROVE, 3 rounds). Accepted MINOR gaps for WP-12 hardening: `/0` trust-proxy CIDRs, short
  session TTL vs long attempts, `hidepid` in the dead-owner proof (ADR-0020 › accepted gaps round 3).
- WP-06: adapters (Pi/Codex/Claude Code), capability gate (0018–0020) and mock contract suite VERIFIED by review
  (2 rounds); **G06 BLOCKED** until the operator provides `docs/runbooks/live-harness-g06.md` inputs (dedicated
  accounts approval, 0600 credentials file, three binaries, `JINXED_LIVE=1`). Latent obligations before wiring a native
  adapter into a production worker: ADR-0022 › "Obligations before any production worker wires a native adapter".
  Dev DB `jinxed` migrated through 0020.
- WP-08 → REVIEW, review round 1 (REQUEST_CHANGES) fixed: migration 0023 (0021/0022 frozen — pushed through
  e610525) adds tree-wide zone exclusivity (`principal_zone_conflict`, profile re-derived over the tree, descendants'
  verification = saw the plan), operator Co-Orchestrator role grant (token `servesRole` → `workers.serves_role`,
  Co work only to Co workers and nothing else to them; Co decisions need a non-conflicted Co worker), criterion-specific
  `claims_guard`, plan/question read audits counted as plan exposure, blind `*_for` org checks. TS: `deriveClaims`
  needs a supported finding, duplicate artifact names blocked, runner gated on the baseline's pinned image. Commits
  4009642..2cc218d pushed. Evidence `docs/evidence/ci-check-1d53088d7c15.json`;
  resolutions table in docs/implementation-status.md › "Review round 1".
- WP-08 review round 2 (REQUEST_CHANGES) fixed: migration 0024 (0023 frozen/pushed). Verification/Co task `input`
  redacted in the task API except for the current attempt holder; returned inputs audited `task.input_read` and
  counted as output/plan exposure; 7-arg token create revoked from `jinxed_app`, role-grant GUC honoured only under
  `jinxed_definer`; no Co worker → ESCALATED `CO_UNAVAILABLE`; ADR-0023 item 11 decisions (runner image absent →
  waits; sibling blind reviewer allowed). Commits 6f0d384..d4485fc pushed. Evidence
  `docs/evidence/ci-check-f171502275cd.json`.
- WP-08 VERIFIED: review round 3 APPROVE. Accepted minors (decision comments unaudited; adversarial-report reads
  classified as plan exposure) → WP-12; see docs/implementation-status.md › WP-08 "Review round 3". Dev DB `jinxed`
  migrated through 0024.
- Test consequence: every verified project needs a Co worker (`startReviewers` adds one, `startCoWorker`,
  in-process `coAgentFor` auto-added by `driveVerification`) and nested trees need more independent reviewers
  (a reviewer of a child never reviews its parent; lease order decides zones → be generous).
- Dev DB `jinxed`: migrated by the coordinator (picked up a draft 0023; coordinator reconciles the checksum). Never
  touch it; ci:check runs on scratch DB `jx_wp08_ci` (env overrides `JINXED_DB_ADMIN_URL` / `JINXED_DB_APP_URL`).
- Runtime services never load `JINXED_NATS_ADMIN_PASSWORD` (`loadEnv(cwd, { provisioning: true })` only for
  bus:provision and the test harness); behind a proxy set `JINXED_API_TRUST_PROXY`.
- NATS dev identities: `jinxed_control` / `jinxed_consumer` (restricted, own inbox prefixes) and `jinxed_admin`
  (provisioning + test harness). Passwords are generated into the gitignored `.env` (`pnpm infra:secrets`, part of
  `pnpm infra:up`); after a fresh checkout run `pnpm infra:up` (also `pnpm bus:provision`) before tests.
- WP-05 known gaps (ADR-0020): no VM tier, docker socket on worker hosts, process tier without fs isolation, no
  in-sandbox egress proxy, report after enrollment revoke refused by the DB (not quarantined), tier not attested.
- Editing migration 0014/0015 before review sign-off requires recreating the dev DB (drop/create database `jinxed` in
  the postgres container, then `db:migrate`, `db:seed:test`).
- Open (documented, not blocking G03; WP-05/WP-10 obligations): case-sensitive resource ids (WP-10 canonicalisation); human API sessions/zones stay caller-declared (ADR-0018/0020);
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

- WP-06 r1: clearing the scrub list on process exit (before fail()/finish() wrote the final-message file) leaked the
  key; plain `fs.writeFile` into the workspace followed agent-planted symlinks; trusting the worker's harness
  self-declaration for the lease gate let gate and provenance disagree. `O_DIRECTORY|O_NOFOLLOW` on a symlink returns
  ENOTDIR (not ELOOP) on Linux — classify with lstat.
- MinIO images (Docker Hub denied, quay.io blocked). Python string-replace on Prettier-aligned markdown tables silently
  fails → edit table rows by line or regex and verify.
- `.pnpm` excluded in depcruise made node_modules rules dead; unsafe-regex in depcruise rules is rejected (use simple paths).
- Credential-shaped literals in tests trip the secret scanner → assemble at runtime; regex sources need
  `secret-scan:allow <reason>` on the same line.
- Secret scan flags secret REF NAMES in `secretName: '…'` payloads and regex sources → use constants/placeholders
  or a same-line `secret-scan:allow <reason>`; history findings need justified `.secret-scan-history-allow` entries.
- Never mass-remove docker containers (`docker ps -q | xargs docker rm -f` kills the infra); remove sandbox
  containers by label (`jinxed.sandbox.group=…` / `jinxed.sandbox.worker=…`) or by name only.
- Definer functions using `project_in_scope` return nothing from the admin connection (no GUCs) → test them via the
  runtime path (e.g. `lease_acquire`), not directly.
- Definer functions reading tables need explicit `GRANT SELECT` + a `TO jinxed_definer` read policy, else 42501 (API
  403). ArtifactGateway refs are `artifact:<VERSION id>`, not the artifact id. A trigger that must see a row whatever
  the session scope cannot use a `project_in_scope`-filtered policy (it silently reads nothing) → unscoped internal
  function not executable by the app role (0015 `kill_switch_engaged_internal`).
- Test-support defaults that relax a security control hide regressions of it → every relaxed control needs one test
  with the real (tight) setting (round 2 MAJOR was only visible with tight limits).
- Fastify's default Ajv strips unknown properties (removeAdditional) → reject reserved keys explicitly
  (`preValidation`) when silently dropping them would hide a forgery attempt.
- util-linux `kill -s KILL -- -1` is rejected; use `kill -9 -1`. Zombies of killed sandbox processes stay until reaped
  (PID 1 here does not reap) — count only live processes.
- Harness simulators: a scenario that must keep the process alive has to return a never-settling promise (`forever()`),
  otherwise the stream-json simulator exits after stdin ends (looked like NO_RESULT). Admin test inserts into tables
  with 0018 triggers need `set_config('jinxed.org_id', …)` in the same transaction, else the definer read sees nothing
  and the gate refuses even fake definitions (fail closed).
- Postgres ARE regex repetition bound max is 255 (`{1,300}` fails at runtime) → use `length()` checks.
- WP-08: counting arbitration sessions in the adversarial `independentSession` only works with Co-only D routing
  (done in 0023); without it one fake reviewer did C and D and the replay test failed.
- Calling definer functions (e.g. `principal_zone_conflict`) as admin without the scope GUCs returns false (definer
  RLS sees nothing) — set `jinxed.principal_id/org_id/project_ids` in the same transaction.
- A runner "sentinel" against `process.exit(0)` in candidate code was rejected: in-process code can print it too
  (documented baseline requirement instead).
- Human governance changes through the preset matrix would lock Observe projects forever → governance path is
  separate (four-eyes approval for loosening, direct tightening; ADR-0016).

## Blockers (need operator input, spec §21)

- **G06 live: BLOCKED (missing credentials).** Operator must provide (runbook `docs/runbooks/live-harness-g06.md`):
  `JINXED_LIVE=1`, `JINXED_LIVE_ACCOUNT_APPROVAL`, a 0600 `JINXED_LIVE_CREDENTIALS_FILE` with dedicated keys for pi /
  codex / claude-code, and absolute `JINXED_LIVE_{PI,CODEX,CLAUDE_CODE}_BIN`, on a dedicated host with provider egress
  (optional `JINXED_LIVE_PI_KEY_ENV=OPENAI_API_KEY` for Pi on the OpenAI path).
- **Live Git (G10b): BLOCKED** — operator inputs in `docs/runbooks/live-git-g10b.md` (approved GitHub App on a
  sandbox repo, secret backend, webhook ingress) plus product pieces (provider config in main.ts, polling loop, live suite).
- Production: OIDC IdP, secret manager/KMS, WORM audit sink, mTLS PKI, host/region. CI on GitHub not yet observed running;
  Actions pinned by tag, not SHA.

## Environment notes

- Docker daemon must be started manually in fresh containers (`dockerd &`), then `pnpm infra:up`, `pnpm db:migrate`,
  `pnpm db:seed:test`. Ports: PG 55432, NATS 54222, S3 58333 (bound to 127.0.0.1).
- `pnpm ci:check` = all mandatory gates; report in `artifacts/test-reports/`, copy gate evidence to `docs/evidence/`.

## Next steps (in order)

1. WP-09 (UI) → WP-11 → WP-12 (needs G06 for full pass) → WP-13 → WP-14. G06 live stays BLOCKED until
   operator inputs exist.
