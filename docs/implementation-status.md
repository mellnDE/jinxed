# Implementation status

This file reports verified state only. It is not a second specification. Evidence = command, exit code,
commit SHA, report path. Status model: `TODO → READY → IN_PROGRESS → REVIEW → VERIFIED → DONE`, plus
`BLOCKED`, `FAILED`, `CANCELLED`.

| WP    | Title                                      | Status                                               | Gate                     | Evidence / notes                                                                                                    |
| ----- | ------------------------------------------ | ---------------------------------------------------- | ------------------------ | ------------------------------------------------------------------------------------------------------------------- |
| WP-00 | Bootstrap                                  | VERIFIED                                             | G00 ✔                    | see “WP-00 evidence”                                                                                                |
| WP-01 | Validation + contract freeze v1            | VERIFIED (live PoCs BLOCKED)                         | G01 ✔                    | see “WP-01 evidence”                                                                                                |
| WP-02 | Identity, Org/Workspace/Project            | VERIFIED                                             | G02 ✔                    | see “WP-02 evidence”                                                                                                |
| WP-03 | Security foundation                        | VERIFIED                                             | G03 passed               | see “WP-03 evidence”; review APPROVE (round 2)                                                                      |
| WP-04 | Durable task engine, bus, budget           | VERIFIED                                             | G04 passed               | review APPROVE (round 3); see “WP-04 evidence”                                                                      |
| WP-05 | Worker runtime + FakeHarness               | VERIFIED                                             | G05 passed               | review APPROVE (round 3); see “WP-05 evidence”                                                                      |
| WP-06 | Native harnesses                           | NON-LIVE VERIFIED; G06 BLOCKED (missing credentials) | G06 (BLOCKED)            | review APPROVE (round 2) for adapters + mock contract suite; live not run                                           |
| WP-07 | Project orchestrator & delegation          | VERIFIED                                             | G07 passed               | review APPROVE (round 2); see “WP-07 evidence”                                                                      |
| WP-08 | Verification, evidence, arbitration        | VERIFIED                                             | G08 PASS                 | independent review APPROVE (round 3); migrations 0021–0024; ci:check exit 0 at `f171502`                            |
| WP-09 | Command centers + deep inspection          | REVIEW                                               | G09 PASS (local)         | Playwright gate mandatory in ci:check; see “WP-09 evidence”; ADR-0025                                               |
| WP-10 | Git provider / issues / PRs                | VERIFIED (G10a, fake provider); G10b live BLOCKED    | G10a PASS / G10b BLOCKED | independent review APPROVE (round 2); migrations 0025–0027; ci:check exit 0 at `aadfb62`; GitHub adapter unverified |
| WP-11 | Security operations + maintenance          | TODO                                                 | G11                      |                                                                                                                     |
| WP-12 | Hybrid execution, hardening, core release  | TODO                                                 | G12                      | requires G06/G10b (live)                                                                                            |
| WP-13 | Autonomous/YOLO, release, self-maintenance | TODO                                                 | G13                      |                                                                                                                     |
| WP-14 | Interop, adapters, scaling                 | TODO                                                 | G14                      |                                                                                                                     |

## Blocked live integrations (no credentials in this environment)

None claimed. **G06 live: BLOCKED (missing credentials)** — no operator-approved Pi/Codex/Claude Code accounts or
keys; `pnpm test:live` reports BLOCKED with the exact missing inputs (runbook `docs/runbooks/live-harness-g06.md`).
**G10b live: BLOCKED** — no operator-approved GitHub App installation, sandbox repository or production secret
backend; nothing called github.com (runbook `docs/runbooks/live-git-g10b.md`). Production identity/secret manager/WORM (G12) require operator-approved accounts (spec §21).

## WP-00 evidence (G00)

- Clean clone → `pnpm install --frozen-lockfile` (exit 0) → `pnpm ci:check` (exit 0) at commit `42fdb63`:
  `docs/evidence/ci-check-42fdb63d8977.json`.
- After review fixes, `pnpm ci:check` exit 0 at `121337c` incl. `smoke:dist` (built api/scheduler/worker start):
  `docs/evidence/ci-check-121337c0565f.json`, `docs/evidence/smoke-dist-121337c0565f.json`.
- `/health/ready`: 200 with real Postgres/NATS/S3, 503 with dependencies absent (`tests/integration/bootstrap.test.ts`).
- Independent review (separate agent context, 3 rounds): round 1 APPROVE_WITH_FIXES (3 MAJOR: RLS self-enrollment,
  ineffective dependency rules, fail-open profile default), round 2 found 3 more MAJOR (built API crash, identity
  smuggling, freeze not enforced) → all fixed; round 3 **APPROVE** at `121337c`.
- Not DONE yet: CI workflow has not run on GitHub (no run evidence); Actions pinned by tag only (ADR-0002).

## WP-01 evidence (G01)

- Contracts v1 (`packages/contracts`, 15 JSON Schemas, protected manifest, golden fixtures): `pnpm test:contracts`
  21 tests passing in the ci:check above. ADRs 0001–0013.
- `docs/integrations/{capabilities,git-providers,protocols}.md`: documented/unsupported/unverified only; **no** `tested`
  cells. Review: **APPROVE**.
- **BLOCKED:** live PoCs for Pi/Codex/Claude/Gemini/OpenCode and GitHub/GitLab — missing input: operator-approved API
  keys / sandbox accounts and repo (spec §21). Smallest next step: operator provides a dedicated API key per provider and a
  sandbox GitHub repo + App installation; then run `pnpm test:live` (opt-in).

## WP-02 implementation evidence (implementation agent report; verification see “WP-02 evidence (G02)” below)

- Migration `0004_projects_wp02.sql`: teams, org/project audit hooks, project event feed (SSE outbox-lite, per-project
  sequence), orchestration profile revisions, agent assignments skeleton, scoped idempotency keys, membership soft
  revoke + version, tightened write policies with in-DB role checks, lifecycle trigger, `jinxed_definer` SECURITY
  DEFINER operations (ADR-0014, ADR-0015).
- Packages: `@jinxed/authz` (matrix, ABAC, `resolveScope`), `@jinxed/domain` (lifecycle machine, profile validity),
  `@jinxed/identity` (user resolution, OIDC contract), `@jinxed/persistence` (principal directory, membership loader).
- API `/api/v1` (Fastify + TypeBox, OpenAPI committed at `docs/api/openapi.json`, `pnpm api:openapi`), web `/global`
  and `/projects/new` (DEV identity selector, development only).
- `test:isolation` is mandatory in `pnpm ci:check` since WP-02. G02 criterion → test mapping: `docs/test-matrix.md`.
- `pnpm ci:check` (JINXED_PROFILE unset) **exit 0** at commit `a4c87cd` on a clean tree:
  `docs/evidence/ci-check-a4c87cd38be5.json`, `docs/evidence/smoke-dist-a4c87cd38be5.json`
  (unit 224, contracts 21, integration 31, isolation 31, security 3 tests passing; build + dist smoke passed;
  adversarial/chaos/load/e2e/audit:verify/live NOT_RUN as before).
- Known gaps: Workspace Admin role and workspace memberships not modelled; org membership role changes have no API;
  denial audit only in structured logs (DB audit store is WP-03); idempotency keys never expire yet; no live OIDC IdP;
  web has no automated UI test (manual verification only, WP-09);
  per-instance rate limit / SSE caps.

### WP-02 review round 1 (APPROVE_WITH_FIXES, 0 blocker/major, 6 minor) → fixes

1. Last-owner race: per-project advisory lock in `assert_member_manager` (migration 0005); 2. projects trigger now
   mirrors the authz roles per column/target state and enforces activation preconditions; 3. optional scoped
   Idempotency-Key on PATCH/DELETE (ADR-0012); 4. SSE cursor test really reuses a foreign cursor; 5. generated typed API
   client `packages/api-client` used by the web; 6. explicit EXECUTE allowlist for `jinxed_app`. Status stays REVIEW
   until re-review. `pnpm ci:check` **exit 0** at `815dd85` (clean tree):
   `docs/evidence/ci-check-815dd85f1b77.json`, `docs/evidence/smoke-dist-815dd85f1b77.json` (unit 224, contracts 24,
   integration 33, isolation 40, security 3).

## Known minor open items

- Golden fixtures cover one value per enum; protected-path review is the backstop (review round 3).
- Secret scan does not catch unquoted lowercase `password=value` assignments.
- Review is same model family (ADR-0013).

## WP-02 evidence (G02)

- Implementation (separate agent context): commits 28d429e..0899f30, review fixes 4aa6b69..e63e6ca, follow-up migration 0006.
- `pnpm ci:check` exit 0 at `815dd85` (`docs/evidence/ci-check-815dd85f1b77.json`, `smoke-dist-815dd85f1b77.json`);
  reviewer re-ran ci:check at `e63e6ca`: exit 0. Isolation suite now mandatory (41 tests incl. DB guards).
- Independent review: round 1 APPROVE_WITH_FIXES (0 blocker/major, 6 minor) → fixed; round 2 **APPROVE**; residual of #6
  (global default privileges) fixed in migration 0006 with a non-vacuous test.
- Known gaps (accepted, documented in ADR-0014/0015): no Workspace Admin role/workspace memberships yet, no API for org role
  changes, denials not yet in DB audit store (WP-03), idempotency keys do not expire, no live OIDC (BLOCKED, operator).

## WP-03 evidence (G03) — status VERIFIED (independent review APPROVE, round 2)

- Implementation (separate agent context): commits `720e088..569b737` on `claude/lucid-mayer-7f91if`; migrations
  0007 (audit chain), 0008 (policies/autonomy/kill switch/approvals/executions/fake writes/secret refs), 0009
  (contexts/memory, artifacts/versions/grants). New packages: `@jinxed/audit`, `policy-engine`, `autonomy-manager`,
  `action-broker`, `secret-broker`, `context-service`, `artifact-gateway`, `worker-runtime`. API: policy view/simulate/
  bindings, autonomy, kill switch, actions, approvals, artifacts, contexts (OpenAPI + client regenerated, in sync).
- `pnpm ci:check` **exit 0** at `569b737` (clean tree): `docs/evidence/ci-check-569b7371d7f1.json`,
  `docs/evidence/smoke-dist-569b7371d7f1.json` (unit 548, contracts 24, integration 33, isolation 56, security 39,
  adversarial 5; chaos/load/e2e/live NOT_RUN). `test:adversarial` and `audit:verify` are now mandatory in ci:check.
- `pnpm audit:verify` **exit 0** at `569b737`: `docs/evidence/audit-verify-569b7371d7f1.json`. Note: the development
  database chain was empty (0 streams); populated-chain verification and tamper detection (library + CLI exit 1) are
  proven by `tests/security/audit-tamper.test.ts` inside the ci:check run.
- G03 criterion → tests: `docs/test-matrix.md` › “WP-03 (G03) tests”. Threat model updated (✔ only where tested).
  ADRs 0016 (policy rule language, four-eyes governance), 0017 (checkpoint key custody), 0018 (artifact quarantine,
  context session/zone).
- Known gaps (documented): dev-only checkpoint key custody, no WORM sink/KMS (ADR-0017, production blockers); fake
  malware scanner and fake secret backend only, production fails closed (ADR-0018, ADR-0007); session/zone declared by
  the human API caller until WP-05 (ADR-0018); budget/lease stages `unavailable` until WP-04/05 (ADR-0016);
  principal-stream denials carry no organization id; S3 orphans possible when the DB transaction fails after upload; a
  consumed approval is not restored if the broker re-check then denies; no real sandbox backend (interface +
  validation only, WP-05); same-model-family review (ADR-0013).

### WP-03 review round 1 (CHANGES_REQUIRED: 2 major, 7 minor) → fixes — status stays REVIEW

Fix commits `b584e69..9db8265` (migration 0010; 0001–0009 unchanged).

1. MAJOR 1 approval binding: approvals persist classification + derived required approver roles; `approval_consume`
   (11 args) refuses higher effective risk / classification, obligations outside the approved set, and approvers who no
   longer hold the required role → `tests/security/action-broker.test.ts` › "review WP-03 MAJOR 1" (reviewer repro,
   classification variant, obligations, approver demotion).
2. MAJOR 2 canonical resource ids: engine DENY `RESOURCE_ID_NOT_CANONICAL`, segment-aware binding/prefix/scope matching,
   non-canonical targets fail closed; API schema pattern → `engine.test.ts` (table + 3000-case property),
   `action-broker.test.ts` › "MAJOR 2" (simulate + actions).
3. Cross-project consume test now non-vacuous (Q assist + scope, same principal, `APPROVAL_NOT_FOUND`).
4. `audit:verify` in ci:check runs `audit:verify:ci` (fresh DB, real flow, 3 checkpointed streams, `--min-streams=3`);
   recomputed-history test re-derives all hashes → `CHECKPOINT_HEAD_MISMATCH`, forged checkpoint →
   `CHECKPOINT_SIGNATURE_INVALID` (`audit-tamper.test.ts`).
5. A_EXECUTION/B_BLIND exclusivity per project + principal in the DB (trigger); per-task granularity is a documented
   WP-05 obligation (ADR-0018) → `artifact-context-isolation.test.ts` › "review WP-03 #5".
6. Session-bound artifact grants usable via API `sessionId`+`zone` read selector → isolation test.
7. Egress: only 2000::/3 public; 2001::/23, 3fff::/20, 5f00::/16, ::ffff:0:0:0/96, NAT64 (incl. embedded private v4),
   100::/64, 2001:db8::/32, AS112/AMT v4 blocked → `worker-runtime.test.ts`.
8. Context permission revoke matches the path's contextId → isolation test.
9. Idempotent replay compares resourceVersion; `secret_refs.purposes` enforced at the port (`resolveRegistered`);
   denial audit fails closed for mutations (503), read denials documented → `action-broker.test.ts`,
   `secret-broker.test.ts`, `tests/security/denial-audit-fail-closed.test.ts`.

Also: test-DB teardown tolerates 57P01 from `DROP DATABASE … WITH (FORCE)` (flaky uncaught error seen once).

- `pnpm ci:check` **exit 0** at `9db8265` (clean tree): `docs/evidence/ci-check-9db82654d350.json`,
  `docs/evidence/smoke-dist-9db82654d350.json` (unit 589, contracts 24, integration 33, isolation 57, security 57,
  adversarial 5; chaos/load/e2e/live NOT_RUN).
- `audit:verify` (ci step, non-vacuous) **exit 0**: 3 streams, 12 events, 3 checkpoints verified —
  `docs/evidence/audit-verify-9db82654d350.json`.

### WP-03 review round 2 — APPROVE → VERIFIED

- Independent reviewer (separate context) re-ran the round-1 repros on the real API/DB at `6f057a8`: MAJOR 1
  (medium→critical, high→critical, internal→confidential, demoted approver) all 403; MAJOR 2 (`..`, `//`, `/./`,
  trailing `/`, `%2e%2e`, `%2F`, `\`, `%00`, non-ASCII, `fake:sinkX` prefix) rejected/denied. Regression checks passed:
  0010 definer functions (owner `jinxed_definer`, pinned search_path, EXECUTE allowlist, old `approval_consume` dropped),
  zone trigger under concurrency, 503 path, non-vacuous `audit:verify:ci`, teardown change, new allow entry.
- `pnpm ci:check` **exit 0** at `6f057a8` (reviewer run; same counts as above). All G03 criteria proven by non-vacuous
  tests on the real path.
- Accepted follow-ups (MINOR, not blocking G03):
  1. Resource-id matching is case-sensitive; `secret.`/`...` segments distinct → provider-specific canonicalisation
     (e.g. case folding for GitHub names) is a **WP-10 obligation** before any real executor.
  2. A pending lower-risk approval for the same key/payload/revision is returned on a higher-risk re-request (fails
     closed at consume, but requires revoke/expiry) → fix in WP-04/WP-13 approval UX.
  3. A/B zone exclusivity per project only and session/zone caller-declared → **WP-05 obligation** (ADR-0018).

## WP-06 evidence (G06) — non-live part VERIFIED (review APPROVE, round 2); G06 live: BLOCKED (missing credentials)

Not VERIFIED: independent review pending, and live G06 cannot run without operator-approved accounts.

- Adapters (`@jinxed/harness-adapters`, ADR-0022): Pi RPC, Codex exec JSONL, Claude Code stream-json on a shared base;
  capability matrix `fake | unverified` (nothing `validated`); sensitive-task gate; fail-closed worker selection.
- Migration `0018_harness_capability_gate.sql`: Primary/Co/reviewer instances and sensitive tasks only on evidenced
  (fake) definitions; `lease_acquire` gives non-fake workers non-sensitive tasks only (closes the ADR-0021 gap).
  Migration `0019` revokes the 0018 helpers from `jinxed_app`; migration `0020` (round 1) makes the operator's grant
  the single source of truth for the worker harness.
- Worker: per-task gate before the harness starts, sensitivity attributes in the lease brief (OpenAPI + client
  regenerated), session terminated after each result, `JINXED_WORKER_HARNESS` (real kinds refuse to start).
- Contract suite `tests/support/harness-contract.ts` against MOCK protocol simulators (89 tests, 3 adapters) — this is
  NOT live evidence; test map in `docs/test-matrix.md` › WP-06.
- Live: `pnpm test:live` → preflight BLOCKED (exit 3), report `artifacts/test-reports/live-g06-preflight.json`. Missing:
  `JINXED_LIVE=1`, `JINXED_LIVE_ACCOUNT_APPROVAL`, `JINXED_LIVE_CREDENTIALS_FILE` (0600, keys for pi / codex /
  claude-code), `JINXED_LIVE_PI_BIN`, `JINXED_LIVE_CODEX_BIN`, `JINXED_LIVE_CLAUDE_CODE_BIN`.
- Accepted gaps: ADR-0022 › Accepted gaps 1–10 (local native mode only, provider key visible to the agent process —
  encoded/split forms now redacted, other transformations not, unmediated native tools / unverified isolation,
  `setsid` escape, estimated usage, instance-bound checkpoints, protocol details to confirm live, same-uid local mode;
  gap 9 "self-declared worker harness" CLOSED in round 1 by migration 0020).
- ci:check: `pnpm ci:check` exit 0 at `1d66f94` (clean tree), report `docs/evidence/ci-check-1d66f94f5f9b.json`
  (test:live NOT_RUN — BLOCKED; live preflight `docs/evidence/live-g06-preflight-1d66f94f5f9b.json`, status BLOCKED).
  Migrations 0018–0019 applied to the dev DB `jinxed` (no recreate needed).

### WP-06 review round 1 fixes (CHANGES_REQUIRED → fixed; still REVIEW, G06 live BLOCKED)

Commits `69a12f2`, `5cec64a`, `cf588a3`, `39f9250`, `b444e77` and the docs/evidence commits after them. Migration
`0020_harness_grant_source_of_truth.sql` (new; 0018/0019 untouched).

| Finding                                                                                                  | Fix                                                                                                                                                                                                                                                                                                                                                                                                                                                       | Test                                                                                                                                                                                                                                  |
| -------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| MAJOR 1 — key written unscrubbed to `out/harness-final-message.txt` after a non-zero exit, then uploaded | The session `Redactor` lives until dispose (never cleared on exit); pending workspace writes settle before it is dropped; single scrub sink for event values (deep), result strings and the final-message file; `finalText` scrubbed before clipping. Worker: `outputSecretScan` detector taken before terminate, every collected `out/` file scanned before upload; a hit or a missing detector → nothing uploaded, `POLICY_DENIED` / `SECRET_IN_OUTPUT` | contract suite (×3 adapters): exact repro `leak-crash`, `leak-hang` (timeout), terminate, detector; `tests/integration/worker-output-secret-scan.test.ts` (canary scan of every uploaded artifact; out/ leak → no upload)             |
| MAJOR 2 — adapter writes through agent-planted symlinks                                                  | `writeFileInRoot` / `openDirInRoot` (worker-runtime): descriptor walk with O_DIRECTORY\|O_NOFOLLOW + same device, non-regular target refused, O_EXCL\|O_NOFOLLOW temp + rename. Used for `task.json` (refusal → `UNSAFE_WORKSPACE`, session failed `policy_denied`), the final message (refusal → status event), `writeWorkspaceFile`; `SessionHomes` create/open/remove walk descriptors                                                                 | contract suite: link at `out/harness-final-message.txt`, `out/` as link, link at `task.json`, symlinked workspace; `worker-runtime.test.ts` (file / parent / root links, hard link, FIFO, dir)                                        |
| MAJOR 3 — gate and provenance disagree about the harness                                                 | Migration 0020: token grant `harness` ∈ fake / pi / codex / claude-code (owner/admin only, audited) → `workers.harness`; `worker_enroll` refuses a declaration ≠ grant; `lease_acquire` gates on the grant and refuses a declaration ≠ grant; provenance from the grant                                                                                                                                                                                   | `harness-capability-gate-db.test.ts` (mismatches refused at enroll and lease; real grant kept from Primary/Co and sensitive tasks; token validation + audit); `worker-harness-gate.test.ts` (provenance `{harness:'pi', fake:false}`) |
| MINOR 4 — Claude frames accepted before `system/init`                                                    | `assistant`/`user`/`result` before a valid init (dontAsk, no disallowed tool) → `malformed_output` `PROTOCOL_NO_INIT`                                                                                                                                                                                                                                                                                                                                     | contract suite (claude-code) › init gating                                                                                                                                                                                            |
| MINOR 5 — provider session id into argv                                                                  | per-adapter pattern (UUID for Claude/Codex, `[A-Za-z0-9_][A-Za-z0-9_-]{0,127}` for Pi); Codex `resume -- <id>`; allowlist validators require the id to equal the bound one                                                                                                                                                                                                                                                                                | contract suite › hostile `--add-dir=/` session id; allowlist resume forms                                                                                                                                                             |
| MINOR 6 — bypass denylist incomplete                                                                     | per-adapter launch ALLOWLIST (exact options, validated values, positional shape) before every spawn + extended denylist (`--full-auto`, `--add-dir`, `--mcp-config`, `--agents`, `--settings`, `--continue`, `--api-key`, `--search`, `--approval-mode`, …)                                                                                                                                                                                               | contract suite › allowlist and denylist cases                                                                                                                                                                                         |
| MINOR 7 — encodings and chunk-split values                                                               | `Redactor`: raw, JSON, URL (both cases), hex (both cases), base64 (3 alignments), base64url; `StreamScrubber` rolling buffer for streamed text; key prefix at clip boundary masked. Residual risk documented (ADR-0022 gap 3)                                                                                                                                                                                                                             | contract suite › `leak-encoded`, `leak-split`; `native.test.ts` › Redactor / StreamScrubber                                                                                                                                           |
| MINOR 8 — orphaned session trees; Pi key name in the live suite                                          | owner record per session tree; `reapOrphans` removes only provably dead owners (`ownerLiveness`), once per adapter before its first session; `JINXED_LIVE_PI_KEY_ENV` (ANTHROPIC_API_KEY default / OPENAI_API_KEY), validated by the preflight, runbook updated                                                                                                                                                                                           | `native.test.ts` › orphan reaping; contract suite (pi) › configurable key variable; `live-harness-preflight.test.ts`                                                                                                                  |

ci:check after round 1: `pnpm ci:check` **exit 0** at `03e29e2` (clean tree, dev DB `jinxed` migrated to 0020), report
`docs/evidence/ci-check-03e29e2813d0.json` (+ `smoke-dist-03e29e2813d0.json`, `audit-verify-03e29e2813d0.json`; unit
789, contracts 171, integration 115, isolation 65, security 166, adversarial 29, chaos 8; load/e2e/live NOT_RUN).
Live preflight at the same commit: BLOCKED (`docs/evidence/live-g06-preflight-03e29e2813d0.json`). A first run at
`a836502` failed one security invariant (`no-real-integrations`: the reviewed adapter file list lacked the new
`redact.ts`); fixed in `03e29e2`.

Not done / limits (honest): the live suite still cannot run (G06 BLOCKED); redaction does not detect compression,
line-wrapped base64, base32 or paraphrase; reaping applies only to trees created by this code (older trees have no
owner record and are kept); no production worker wiring of a native adapter exists yet (gap 2), so the worker-side
scan is exercised through the WorkerAgent option in the integration test.

## WP-09 evidence (G09) — status REVIEW (independent review pending)

- Implementation: commits `25df2cd..HEAD` on `claude/lucid-mayer-7f91if` (not pushed). No migration (0001–0027
  unchanged). API additive read models (`apps/api/src/v1/routes/read-models.ts`): `/global/{overview, activity,
sessions}`, `/projects/{id}/{sessions, sessions/{sid}, task-graph, audit/events}`; authz actions
  `project.sessions.read`, `project.audit.read`; OpenAPI + client regenerated. Web (`apps/web`): design-system
  primitives, shell, Global Command Center (7 pages), Project Command Center (overview, orchestration, agents & roles,
  task graph + table, task detail, sessions, Deep Inspection with 7 tabs, verification + run detail, repositories,
  issues & PRs, security, autonomy & policies, settings), server actions, SSE proxy. Design: ADR-0025.
- G09 criterion → tests (`docs/test-matrix.md` › “WP-09 (G09) tests”): `tests/e2e/g09.spec.ts` (8 tests, real API +
  Postgres + docker-sandboxed FAKE workers, `next dev`), `tests/integration/read-models-wp09.test.ts` (8 tests).
  Screenshots (deviceScaleFactor 2): `docs/evidence/wp09/{global-dashboard, project-overview, session-inspector,
mobile-approval}.png`.
- `pnpm ci:check` **exit 0** at `b0d7b44` (clean tree, scratch DB `jx_wp09_ci`): `docs/evidence/ci-check-b0d7b44db540.json`,
  `smoke-dist-b0d7b44db540.json`, `audit-verify-b0d7b44db540.json`, `junit-e2e-b0d7b44db540.xml` (unit 968, contracts
  186, integration 140, isolation 77, security 195, adversarial 47, chaos 16, **e2e 8**; 0 failed, 0 skipped;
  load/live NOT_RUN). `test:e2e` is a mandatory step. The first run at `b157145` failed only in `build`
  (`app/lib/page.ts` was taken as a route by `next build`). It was fixed in `b0d7b44` by renaming it to `lib/params.ts`.
- Known gaps (honest unavailable states in the UI): security findings/scans and audit checkpoint status (WP-11);
  provider price table and model context usage unknown; message bodies / tool parameters withheld; memory entries not
  readable (session-bound RLS); git unavailable without a provider (503 `GIT_NOT_CONFIGURED`; G10b BLOCKED); org
  users/teams/policy editing, notifications, maintenance windows not editable; native harnesses disabled (G06
  BLOCKED); no production sign-in in the web app (dev identities only outside production; WP-12); the e2e stack runs
  the scheduler without the NATS outbox relay; the e2e gate runs `next dev`, not the production build; task graph
  capped at 500 nodes.

## WP-10 evidence (G10a) — status VERIFIED (independent review APPROVE, round 2); G10b BLOCKED

- Implementation: commits `69cf9dd..HEAD` on `claude/lucid-mayer-7f91if`; migrations 0025 (git registry,
  installations, repositories, pushes, mirrors, merge attempts, webhook receipts, issue links, releases, guards,
  verification head-SHA binding) and 0026 (guard fixes, executor id constraint); 0001–0024 unchanged. Packages
  `@jinxed/git-provider` (port, `FakeGitProvider`, `GitHubProvider` **unverified**), `@jinxed/pull-request-manager`
  (merge gate), `@jinxed/software-lifecycle` (registry, executors, two-phase merge, reconciliation, webhooks, releases);
  Action Broker executor injection (`BrokerDeps.executors`). API `/projects/{id}/git/{installations, repositories,
reconcile, issues, pull-requests, merge-eligibility, merge, merge-attempts, releases}`, `POST /api/v1/webhooks/{provider}`
  (raw body, signature, dedup), worker gateway `/leases/git/{snapshot, push, pull-request}`. OpenAPI + client
  regenerated (additive). Design: ADR-0024; runbooks `git-operations.md`, `live-git-g10b.md`.
- G10a criterion → tests (`docs/test-matrix.md` › “WP-10 (G10a) tests”): the end-to-end flow
  `tests/integration/git-g10a.test.ts` (issue → task → branch push → PR → independent verification with the real
  trusted runner → CI → human approval → four-eyes merge → task COMPLETED); blockers in the security, chaos, isolation
  and adversarial suites (CI fail, stale SHA, missing approval, protected path, webhook replay/spoof, revoked scope,
  provider timeout, uncertain merge, T-005).
- `pnpm ci:check` **exit 0** at `a77a6c8` (clean tree, scratch DB `jx_wp10_ci`): `docs/evidence/ci-check-a77a6c8b650c.json`,
  `smoke-dist-a77a6c8b650c.json`, `audit-verify-a77a6c8b650c.json` (unit 941, contracts 186, integration 132, isolation
  77, security 180, adversarial 46, chaos 16; 0 skipped; load/e2e/live NOT_RUN). The first run at `da0e24d` failed
  (format, secret scan of secret REF names, and two isolation sweeps: the anonymous-identity sweep did not know the
  signature-authenticated webhook route; the no-link-property sweep caught `linkedTaskId`) — fixed in `a77a6c8`
  (webhook exemption asserts 401/503 without project data; field renamed `workTaskId`; no assertion relaxed).
- Protected changes: new SECURITY DEFINER functions owned by `jinxed_definer` in the EXECUTE allowlist
  (`tests/isolation/db-guards.test.ts`); `action_executions.executor` constraint widened to `git.provider.*`;
  verification candidate binds `candidate_head_sha` from `git_pushes` (closes ADR-0023's Git gap; T-014 SHA part).
- Known gaps: GitHub adapter unverified (mock transport only; G10b BLOCKED); `apps/api/src/main.ts` configures no
  provider (routes answer 503 `GIT_NOT_CONFIGURED`) and the scheduler has no polling loop (poll via
  `POST …/git/reconcile` or `GitLifecycleService.tickOnce`); no outbox for non-merge provider writes (uncertain
  outcomes are refused as `PROVIDER_OUTCOME_UNCERTAIN` and detected by polling / `BRANCH_DIVERGED`); the generic
  `/actions` `pr.merge` is refused since review round 1 (`USE_GIT_MERGE_ROUTE`); issue dedup is title-based; installation-level webhooks ignored; the worker `ReportOutput` has no `git`
  claim field (engine level only); GitLab not implemented.

### Review round 1 (REQUEST_CHANGES) — resolutions

Migration 0027 (`0027_git_review_round1.sql`; 0025/0026 frozen, unchanged). Regression tests:
`tests/security/git-review-round1.test.ts` (new), `tests/adversarial/git-adversarial.test.ts` › "B1: …",
`tests/integration/git-g10a.test.ts`, `packages/pull-request-manager/src/index.test.ts`,
`packages/git-provider/src/{github,fake}.test.ts`.

| Finding                                                         | Resolution                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   | Tests                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| --------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| B1 BLOCKER — verification only labelled with the head SHA       | Fixed. Push executor reads the tree at the new head (provider, system read) and records `git_pushes.tree_digest` (`treeDigest`, domain-separated SHA-256 over sorted path/mode/content-hash entries); the run trigger derives `candidate_tree_digest`; a push without a digest blocks freeze (`CANDIDATE_GIT_TREE_UNAVAILABLE`). The trusted runner reads the tree at `candidate_head_sha` (`gitTrees` → `GitLifecycleService.candidateTree`), re-hashes it (mismatch/truncation/unsafe path → integrity failure) and runs the protected baseline against `/workspace/candidate` (artifacts at `/workspace/artifacts`); no reader → the run stays due. Gate re-hashes the LIVE tree (`VERIFICATION_TREE_MISMATCH` / `TREE_UNAVAILABLE`); DB guard requires a push record with `new_sha = head` and `tree_digest = candidate_tree_digest`. Zone C/D reviewers read the pushed change (`POST /leases/git/candidate`, definer `zone_candidate_git`, re-hashed, audited); zone B stays blind by design (ADR-0023 — deliberate deviation). ADR-0024 §7 corrected. | G10a now pushes the real fix; the baseline reads `/workspace/candidate/src/index.js` and asserts run digest = pushed-tree digest = push record; adversarial "B1: harmless artifacts + a pushed tree that fails the baseline → not ACCEPTED, merge blocked" (exit 1, 403, no provider merge); round-1 suite B1 ×3 (reviewer zone C reads / zone B NOT_FOUND `ZONE_ACCESS_DENIED`; runner without reader leaves the run due; forged push digest → `MERGE_GATE: VERIFICATION_TREE_MISMATCH`) |
| M1 MAJOR — any provider login's approval counts                 | Fixed. `ReviewInfo.reviewerPermission` (GitHub `/collaborators/{login}/permission`, `role_name`; 404 → `none`), mirrored in `git_pr_reviews.reviewer_permission`; only `write`/`maintain`/`admin` count (TS gate and DB guard); `git_installations.bot_login` (`botLogin` on registration) is passed into `botLogins` and excluded in the guard together with `[bot]` and the author; report lists `approvals.ignored`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      | round-1 suite M1 ×2 (drive-by stranger + read-only collaborator → `APPROVALS_MISSING` in gate, DB guard and merge route, no provider merge; installation bot login never approves); fake + mock GitHub tests                                                                                                                                                                                                                                                                              |
| M2 MAJOR — requester forges `merged`; writers rewrite PR mirror | Fixed. 0027: `git_merge_attempts` UPDATE and `git_pull_requests` / `git_issues` INSERT+UPDATE policies are system-only; `merged` requires `merge_sha`; executors write provider results via `asSystemPrincipal`; the merge route runs phase 2 as system (`performMerge` refuses any other actor); the guard serialises per PR (advisory lock) and refuses a second open attempt (`MERGE_IN_PROGRESS`).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       | round-1 suite M2 ×2 (appPool + withScope: requester UPDATE → 0 rows, attempt unchanged, second intent refused; contributor, owner and lease holder UPDATE PR/issue mirror → 0 rows, agent INSERT → 42501)                                                                                                                                                                                                                                                                                 |
| m1 same-name checks / pagination                                | Fixed. Checks keyed by (name, source) (`run:<app id>` / `status`); every source of a name must be green at its latest result; GitHub check runs (`filter=latest`), statuses and reviews paginated (100/page, >10 pages → refused).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           | round-1 suite m1; PR-manager unit tests; GitHub mock pagination tests                                                                                                                                                                                                                                                                                                                                                                                                                     |
| m2 installation in several projects                             | Fixed. Unique active (provider, external_id); `409 INSTALLATION_ALREADY_REGISTERED`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         | round-1 suite m2                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| m3 `revoke()` local only                                        | Fixed. `GitProvider.revokeToken`: GitHub `DELETE /installation/token` (best effort), fake revokes server-side; `withRepoToken` revokes after every use.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      | round-1 suite m3 (`liveTokenCount() = 0`); GitHub mock test                                                                                                                                                                                                                                                                                                                                                                                                                               |
| m4 unsigned delivery id                                         | Fixed + documented. Receipts also UNIQUE (provider, repository, body SHA-256): a captured body under a new delivery id is a duplicate. T-018 stated honestly (ADR-0024 §10, threat model): no signed timestamp on GitHub; replay is bounded because the payload is never trusted.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            | round-1 suite m4                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| m5 401 timing / audit spam                                      | Fixed (cheap part). Unknown routes compute a decoy HMAC (equal work); DENY audits coalesced per (repository, reason, 60 s) with `rejections` count. Not proven constant-time end to end; window per process (documented gap, G10b/WP-12).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    | round-1 suite m5 (5 bad signatures → 1 audit row)                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| m6 older CHANGES_REQUESTED ignored                              | Fixed. Latest decisive review per reviewer at any SHA; CHANGES_REQUESTED blocks until that reviewer approves / dismisses (TS and DB).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        | round-1 suite m6; PR-manager unit tests                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| m7 target branch checked against mirror only                    | Fixed. Live `baseBranch` must equal the mirror (`BASE_BRANCH_CHANGED`) and be allowed.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       | round-1 suite m7; PR-manager unit tests                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| m8 `pr.merge` via `/actions` leaves an intent                   | Fixed. Refused with `403 POLICY_DENIED` `USE_GIT_MERGE_ROUTE` (DENY audited, so injected merges stay visible in the audit chain); no attempt row.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            | round-1 suite m8                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |

`pnpm ci:check` **exit 0** at `aadfb62` (clean tree, scratch DB `jx_wp10_ci` recreated with 0027):
`docs/evidence/ci-check-aadfb62b9fd3.json`, `smoke-dist-aadfb62b9fd3.json`, `audit-verify-aadfb62b9fd3.json` (unit 954,
contracts 186, integration 132, isolation 77, security 195, adversarial 47, chaos 16; 0 skipped; load/e2e/live
NOT_RUN). The first round-1 run at `68434a4` failed two tests (T-005 prompt-injection expected the injected `pr.merge`
on `/actions` to be a DENY-audited 403, not a 400; the git-provider file-list sweep did not know `tree.ts`) — fixed in
`aadfb62` (m8 refusal is now `403 POLICY_DENIED USE_GIT_MERGE_ROUTE`, audited; file list extended; no assertion
relaxed).

Remaining (owner G10b / WP-12, ADR-0024 Consequences): GitHub permission/pagination/revoke endpoints mock-tested only;
production scheduler runner has no Git tree reader until a provider is configured (runs stay due); coalescing and
timing per process; reviewer permission read at mirror time.

### Review round 2 — APPROVE → VERIFIED (G10a)

Independent reviewer (separate context) re-reviewed `a8a3cb3..e577748` (migration 0027) with five adversarial
reproductions on throwaway databases, all blocked: a stranger approval leaves `APPROVALS_MISSING` (merge 403); the
requester's forged `git_merge_attempts`/`git_pull_requests` updates affect 0 rows; the same tree under a new SHA
gives `VERIFICATION_NOT_AT_HEAD`; truncated/unreadable trees give a NULL digest and block; `zone_candidate_git` /
`POST /leases/git/candidate` return the change only to the caller's own ACTIVE zone-C/D attempt (forged project id
→ nothing, uniform audited 404). Blind (zone B) reviewers not seeing the candidate is accepted (WP-08 blind-lock
design). No assertion was relaxed in `aadfb62` (the one test edit is stricter: 403 `POLICY_DENIED` instead of 400).
Evidence `docs/evidence/ci-check-aadfb62b9fd3.json` consistent (clean tree, PASSED; load/e2e/live NOT_RUN).

Accepted minor findings (non-blocking for G10a, owners named):

1. Merge result is never verified: if the base branch moves after verification the gate stays eligible (confirmed;
   the combined base+head tree is untested). Obligation before any real merge (G10b): require the provider's
   "branch up to date" (`behindBy == 0`) or verify the merge result.
2. GitHub `readTree` silently skips symlinks, submodules and unsafe paths without marking the tree truncated
   (plausible, base-branch content only) → G10b: include them in the digest or refuse such trees.
3. GitHub `readTree` costs one API call per blob (plausible) → G10b: archive download or cache by tree SHA.
4. The runner writes candidate files with mode 0644 (`runner.ts:385`), dropping the executable bit the digest
   covers (confirmed by reading) → WP-12: honour the file mode.

Deferred (ADR-0024 Consequences): GitHub calls tested against a mock only; production runner has no tree reader until
a provider is configured (fails closed); audit coalescing/decoy check per process; permission downgrades reach the
mirror at the next reconcile (the live gate reads them at merge time).

## WP-08 evidence (G08) — status VERIFIED (independent review APPROVE, round 3)

- Implementation: commits `41d5b5b..5e8887a` on `claude/lucid-mayer-7f91if`; migrations 0021 (verification runs,
  reviews/locks, runner reports, evidence/claims, arbitration decisions, test baselines, blind isolation, model
  families) and 0022 (server-derived Independence Profile + bundle guard); 0001–0020 unchanged. Contracts: additive
  v1 blind/adversarial review reports, arbitration verdict, runner report, claim, evidence. Packages
  `@jinxed/verification` (service, loop, trusted runner, profiles), `@jinxed/evidence` (claim derivation,
  independence gate), `@jinxed/arbitration` (gates, combine). API `/projects/{id}/verification/{runs, runs/{runId},
runs/{runId}/claims, runs/{runId}/evidence, runs/{runId}/reviewers, runs/{runId}/decision, reviews/{reviewId}/brief,
reviews/{reviewId}/report, test-baselines}`; worker gateway `/leases/artifacts/read` (zone C/D after the lock);
  verification loop + trusted runner in `apps/scheduler`. The WP-04 self-reported acceptance is replaced
  (`tasks_acceptance_guard`). OpenAPI + client regenerated (additive). Design: ADR-0023; runbook `verification.md`.
- G08 criterion → tests: `docs/test-matrix.md` › “WP-08 (G08) tests” and T-012/T-013/T-014 (real Postgres, API,
  scheduler ticks, enrolled FakeHarness reviewer workers or in-process fake reviewers, trusted runner in the docker
  sandbox, chaos SIGKILL of real processes).
- `pnpm ci:check` **exit 0** at `5e8887a` (clean tree, scratch DB `jx_wp08_ci`):
  `docs/evidence/ci-check-5e8887a50b6d.json`, `smoke-dist-5e8887a50b6d.json`, `audit-verify-5e8887a50b6d.json`
  (unit 840, contracts 186, integration 128, isolation 69, security 166, adversarial 36, chaos 10; load/e2e/live
  NOT_RUN). The first run at `b86e23f` failed (`orchestration-g07.test.ts` ×2, `orchestration-crash.test.ts` ×1):
  pre-existing since the WP-08 verification became mandatory (reproduced at `684ad48`) — the WP-07 suites had too
  few independent workers for step verification; fixed in `5e8887a` by enrolling two reviewer workers per project
  (no assertion relaxed).
- Protected changes: new SECURITY DEFINER functions in the EXECUTE allowlist (`tests/isolation/db-guards.test.ts`;
  0022 adds `verification_independence` (system only) and the pure `verification_independent`); RESTRICTIVE blind
  read policies on the execution tree and on project event/audit streams; `VERIFYING → ACCEPTED` guarded by the DB.
- Known gaps (ADR-0023 › Known gaps): the zone-D task is not routed to the allocated Co instance, so an adversarial
  reviewer can also arbitrate its run (fake reviewers only; WP-12 before real reviewers); candidate binding is result
  digest + artifact hashes, not a Git head SHA (WP-10; T-014 SHA part TODO); no lean profile; baseline changes not
  four-eyes; `independentSources` never attested; content-marker contamination check heuristic; only fake model
  families exist here (live harnesses BLOCKED, G06).
- Dev DB: the coordinator migrated `jinxed` (it picked up a draft of 0023; checksum reconciliation by the coordinator).

### Review round 1 (REQUEST_CHANGES) — resolutions

Commits `4009642..HEAD`; migration 0023 (0021/0022 frozen, unchanged). `pnpm ci:check` exit 0 at `1d53088`
(clean tree, scratch DB `jx_wp08_ci`): `docs/evidence/ci-check-1d53088d7c15.json`, `smoke-dist-1d53088d7c15.json`,
`audit-verify-1d53088d7c15.json` (unit 840, contracts 186, integration 128, isolation 70, security 166, adversarial 39, chaos 10; load/e2e/live NOT_RUN. A first run at `7bf8447`+docs failed `orchestration-g07` ×2: P1 starved of independent reviewers under the stricter tree rules (lease-order dependent); fixed in `1d53088` by enrolling five reviewer workers for P1 (four in the orchestration chaos suite), no assertion relaxed).

| Finding                                                           | Resolution                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| ----------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| BLOCKER 1 — zone conflicts only on the subject task               | Fixed (0023 `principal_zone_conflict`, `subject_tree`, `subject_descendants`). B/C/D now conflict with any attempt on any task of the subject's `root_task_id` tree (parent/child/sibling executors, the Primary of the request). B also: non-B verification work about any tree task (except the Co's own plan-review/arbitration work), verification work about a descendant of the subject (its brief is the subject's plan), zone-A contexts of the tree, output reads and plan/question exposures. C also: arbitration of the subject, verification of descendants. D: blind or adversarial review of the subject. The Independence Profile (`review_independence_internal`) is re-derived over the tree (tree attempts before the cutoff → `sawExecutionPlan` and not `independentSession`; workspace vs every tree executor). Tests: `verification-adversarial.test.ts` › "BLOCKER 1 …" (exact repro: child executor refused as blind reviewer of the parent, parent executor of the child; B/C/D conflicts true both ways; both complete only through independent reviewers + Co, zero attempts by X/Y). |
| MAJOR 2 — adversarial reviewer may arbitrate; Co is any worker    | Fixed. Operator Co-Orchestrator role grant: `servesRole: co_orchestrator` on the enrollment token (API, 8-arg `worker_enrollment_token_create`), copied to `workers.serves_role` at enrollment, immutable (triggers). `lease_acquire`: Co tasks (plan reviews, arbitration) only to Co workers, Co workers take nothing else. D conflicts with C (and C with D); `arbitration_decisions_guard` refuses a Co decision whose attempt holder is not a Co worker or is in zone conflict (`ARBITER_NOT_INDEPENDENT`); adversarial `independentSession` counts D sessions; `verification_family_available` ignores Co workers. Not done: binding to the specific Co _agent instance_ (no worker↔instance relation exists; WP-12) — ADR-0023 known gaps updated. Tests: `verification-adversarial.test.ts` › "MAJOR 2 …" (C holder, blind reviewer, executor cannot lease D; C holder D-conflict; Co worker cannot lease ordinary work; system-held arbitration attempt cannot record a Co decision); `verification-g08.test.ts` › role grant copied + immutable.                                                       |
| MAJOR 3 — software criterion verified on green checks alone       | Fixed. `deriveClaims`: verified only when every baseline check passed AND the adversarial review has a `supported` finding for that criterion; `insufficient` or missing finding → `insufficient`. DB `claims_guard` (0023): `verified`/`supported` require that finding in the run's submitted adversarial review of the candidate; `verified` also a passing runner report of every baseline check on the candidate. Tests: `packages/evidence/src/index.test.ts`; `verification-adversarial.test.ts` › "review round 1 (MAJOR 3) …" (insufficient finding and missing finding → claims insufficient, gates fail, DB refuses a forged verified claim, an accepting arbiter never gets ACCEPTED).                                                                                                                                                                                                                                                                                                                                                                                                               |
| MAJOR 4 — unaudited plan / question reads                         | Fixed. GET plans, plan detail and questions audit `orchestration.plan_read` / `orchestration.question_read` with resource `task:<request id>` (one per request). `principals_read_tree_plan_before` (also human plan decisions, question answers, and result reads of Co/C/D work about the tree) feeds `principal_read_subject_output` (lease, assignment and lock rule) and `sawExecutionPlan`. Test: `verification-blind.test.ts` › "a member who read the orchestration plan / questions …" (both readers refused as human blind reviewer, audited, control assignment succeeds).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| Minor a — duplicate candidate artifact names                      | Fixed: freeze blocks `CANDIDATE_ARTIFACT_DUPLICATE_NAME`; the runner itself refuses duplicates (`candidate_integrity_failure`).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| Minor b — runner gated on the default sandbox image               | Fixed: the scheduler starts the runner when a container runtime is reachable and the runner checks each run's pinned `test_baselines.runner_image` (`imageAvailable`); missing image → run waits (fail closed), `runner.image_unavailable` logged.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| Minor c — blind `*_for` helpers lack an org check                 | Fixed: all five refuse `p_org ≠ current_org_id()` (JX404), same bodies.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| Minor d — runner report authenticity is the principal GUC only    | Accepted, documented (ADR-0023 known gaps): a dedicated DB role for the runner is a WP-13 hardening item; the GUC is tx-local and set only by the runner process with the runtime role, and the report trigger binds every report to the run's candidate/baseline/artifact hashes.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| Minor e — candidate code can `process.exit(0)` inside the harness | Documented as a baseline requirement (runbook, ADR): checks must run candidate code in a child process and judge it in the harness. A sentinel was not added: in-process candidate code can print any sentinel the harness can.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |

Test-support consequences (no assertion relaxed): every project with verification now enrolls a Co worker
(`startReviewers` / `startCoWorker`, in-process `coAgentFor`); nested trees need additional independent reviewers
(`orchestration-g07` P1: 5, `orchestration-crash`: 4, `budget-settlement`: 3, BLOCKER 1 test: 4) because a reviewer of a child is never a
blind/adversarial reviewer of its parent.

### Review round 2 (REQUEST_CHANGES) — resolutions

Commits `6f0d384..f171502` (+ this docs commit); migration 0024 (0023 frozen, unchanged). `pnpm ci:check` exit 0 at
`f171502` (clean tree, scratch DB `jx_wp08_ci` recreated): `docs/evidence/ci-check-f171502275cd.json`,
`smoke-dist-f171502275cd.json`, `audit-verify-f171502275cd.json` (unit 840, contracts 186, integration 128,
isolation 70, security 166, adversarial 42, chaos 10; load/e2e/live NOT_RUN). A first run at `614fd69` failed only
`secrets-scan` (test constant named `SECRET` holding a marker string); renamed in `f171502`, history entry
allow-listed with justification in `.secret-scan-history-allow`.

| Finding                                                                                           | Resolution                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| ------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| MAJOR — reading a C/D verification task's input exposes execution output, unaudited and uncounted | Fixed both ways. (1) Redaction (`apps/api/src/v1/routes/tasks.ts`): `input` of every verification task (B/C/D, `verification_role` set) and every Co-Orchestrator task is replaced by `{ goal, redacted: 'VERIFICATION_INPUT' }` in task detail, list and create/update/cancel responses, except for the principal holding the current ACTIVE attempt. (2) Audit + counting (0024): every input the API does return for such a task is audited `task.input_read` (`task:<id>`); `principals_read_subject_output_before` counts `task.input_read` of C/D tasks about any task of the subject's tree (excluding the actor's own attempts) and `principals_read_tree_plan_before` counts `task.result_read`/`task.input_read` of tree verification/Co work, so the lease, assignment and lock rules and the Independence Profile see it. Other input paths checked: task events and SSE payloads carry no input; the worker gateway hands input only to the lease holder. Tests: `verification-adversarial.test.ts` › "review round 2: a verification task input is never readable through the task API; an audited input read contaminates" (exact repro: Arno reads the child's pending adversarial task → redacted, no contamination; cross-round variant with an audited input read → Arno conflicted for the parent, assignment 409 `REVIEWER_CONTAMINATED`; Vera conflicted for the child). |
| MINOR — 7-arg `worker_enrollment_token_create` + GUC smuggling                                    | Fixed (0024): `EXECUTE` on the 7-arg form revoked from `jinxed_app` (db-guards allowlist updated); `worker_enrollment_tokens_role` reads `jinxed.serves_role_grant` only when `current_user = 'jinxed_definer'` (i.e. inside the 8-arg definer wrapper), else `serves_role` is NULL; immutable on UPDATE. Test: "review round 2 (MINOR): the Co role grant cannot be smuggled in through the grant setting" (7-arg call refused 42501; 8-arg with NULL role → token without role; direct INSERT refused).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| Plausible — no Co worker                                                                          | Fixed: before creating the arbitration task the service checks `jinxed.verification_co_available(org, project)` (definer, 0024); none → run ESCALATED with `CO_UNAVAILABLE` (logged `verification.co_unavailable`, code `NO_CO_WORKER`), no arbiter task. Test: "review round 2: with no Co-Orchestrator worker enrolled the run escalates (CO_UNAVAILABLE) …".                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| Plausible — no baseline runner image                                                              | Decision (ADR-0023 item 11): the run waits fail-closed (`runner.image_unavailable` logged, runbook row); an image can be pulled without changing the run, so escalation would discard recoverable work.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| Decision — a sibling's blind reviewer blind-reviewing the subject                                 | Decision recorded in ADR-0023 item 11: allowed. A blind brief is the sibling's frozen input (written by the parent's plan) with no execution output and no plan of the subject; the subject's own blind reviewer gets the subject's input anyway. Blind work about a descendant, non-blind verification work about the tree and any work in the tree stay excluded.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |

### Review round 3 — APPROVE → VERIFIED

Independent reviewer (separate context) re-reviewed `2cc218d..d4485fc` (migration 0024) and re-ran its round-1/2
reproductions on throwaway `jinxed_test_*` databases: verification-task input is redacted for non-holders (detail and
list), audited `task.input_read` and counted (assignment of a contaminated reader → 409 `REVIEWER_CONTAMINATED`); no
remaining input path (worker gateway lease-holder only, events/outbox ids+states only, verification views without
report bodies, contexts/artifacts permission-gated and audited, error bodies reason codes only). The Co role grant
cannot be smuggled from `jinxed_app` (no role membership, `SET ROLE`/`SET SESSION AUTHORIZATION` refused, 6/7-arg
token create and direct INSERT refused). `verification-g08`, `verification-blind`, `verification-adversarial`,
`db-guards` 38/38 at HEAD; evidence `docs/evidence/ci-check-f171502275cd.json` consistent (d4485fc is docs/evidence
only). The `.secret-scan-history-allow` entry for `13dfb46` was checked: its only hit is the test marker
`'CHILD-SOLUTION-TEXT-7f3a'`, not a credential. No WP-07 assertion was weakened.

Accepted minor findings (non-blocking, owners named):

- Free-text decision comments (`GET /verification/runs/:id` › `decisions[].comment`, ≤2000 chars) are returned
  unaudited and not counted as exposure; the arbiter sees only the bundle, so risk is low → WP-12 hardening (audit
  like a result read, or omit from the view).
- A non-holder reading a submitted adversarial report (`task.result_read`) is classified as `sawExecutionPlan`, not
  `sawExecutionSolution`; the reader is still excluded as blind reviewer, only the profile classification differs →
  WP-12.
- Carried over and documented in ADR-0023 › Known gaps: runner reports authenticated by the session principal only
  (WP-13), runner trusts the check process exit code (baseline requirement), Co binding per worker not per instance
  (WP-12), Git SHA binding (WP-10).

## WP-07 evidence (G07) — status VERIFIED (independent review APPROVE, round 2)

- Implementation: commits `4ac7162..HEAD` on `claude/lucid-mayer-7f91if`; migration 0016 (0001–0015 unchanged).
  Contracts: additive v1 `PlanProposal` / `CoReviewVerdict` (manifest + golden fixtures). New package
  `@jinxed/orchestration` (plan parsing/validation, allocation, Co review binding, materialisation via the task engine,
  `GlobalSupervisor`, `OrchestrationLoop` wired into `apps/scheduler`). Worker protocol additive (`role`, `answers`,
  `output.proposal`); FakeHarness `plan` / `co-review` scenarios (fake, labelled). Runtime API
  `/projects/{id}/orchestration/{requests,plans,plans/{planId}/decision,questions,questions/{qid}/answer,instances}`
  and `/orgs/{orgId}/agent-definitions`; authz matrix extended; OpenAPI + client regenerated (additive). Design:
  ADR-0021; runbook `orchestration.md`.
- G07 criterion → tests: `docs/test-matrix.md` › “WP-07 (G07) tests” (real Postgres, NATS, API, scheduler tick,
  enrolled workers with FakeHarness sandboxes, production orchestration loop; chaos SIGKILLs a real child process).
- `pnpm ci:check` **exit 0** at `bf8500d` (clean tree, DB `jinxed_wp07`): `docs/evidence/ci-check-bf8500dd99ef.json`,
  `smoke-dist-bf8500dd99ef.json`, `audit-verify-bf8500dd99ef.json` (unit 763, contracts 36, integration 100,
  isolation 65, security 146, adversarial 28, chaos 8; load/e2e/live NOT_RUN).
- Protected changes: migration 0016 replaces the `project_events_insert` policy (runtime role can no longer write
  `orchestration.*` / `session.started` events); task-engine tick skips VERIFYING Primary/Co tasks (the orchestration
  loop settles them); 7 new SECURITY DEFINER functions in the EXECUTE allowlist (`tests/isolation/db-guards.test.ts`).
- Known gaps (ADR-0021 › Known gaps): leases not routed to the allocated instance (any project worker; fake harness
  only); orchestration events on SSE/audit, not the NATS outbox; Co review needs ≥ 2 workers per project; capability
  status always `fake`; no human global overview; profile change mid-flight rejects the proposal; escalations can time
  out at the deadline; no dedicated concurrent negative test for the DB-side quota/DEDICATED re-check.
- Dev DB: the round-0 ci:check above ran against `jinxed_wp07` (env overrides); the dev database `jinxed` was then
  recreated with the user's approval and migrated/seeded (0001–0017) for round 1.

### WP-07 review round 1 (CHANGES_REQUIRED: 3 MAJOR + MINOR) → fixes — status stays REVIEW

Migration 0017 (0001–0016 unchanged), commits `5a05af9` (fixes) and `20c7b02` (tests). Design: ADR-0021 › Round 1
amendments, Known gaps 3, 4, 6, 8–10.

| Finding                                                     | Fix                                                                                                                                                                                                                                                                                     | Regression test                                                                                                                                                                                                                                                                                                                                                                                                 |
| ----------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| MAJOR 1 trust floor bypass (plan-controlled classification) | effective classification/risk = max(request, parent step, step, action) in allocation, policy check and the persisted child (`plan.ts`, `service.ts`); task engine never lowers a delegated risk class                                                                                  | `tests/integration/orchestration-review-fixes.test.ts` › "a restricted request with an unclassified step is NOT allocated …", "a step declaring `public` does not skip the classification rule …" (real policy: DENY `CLASSIFICATION_EXCEEDS_ACTION` vs control REQUIRE_APPROVAL), "materialised children carry the effective … classification and risk class"; `plan.test.ts` › "classification / risk floors" |
| MAJOR 2 stale Co approval after a profile change            | `plan_reviews_bind`: Co instance ACTIVE on the plan revision and that revision current; plan guard: APPROVED/MATERIALIZED only on the current revision; service validates against the CURRENT revision and the sweep cancels outdated plans (request FAILED `PROFILE_REVISION_CHANGED`) | `orchestration-review-fixes.test.ts` › "UNDER_REVIEW → profile change …" (direct system bind → JX409, nothing materialised), "ESCALATED → profile change …" (human approve → 409)                                                                                                                                                                                                                               |
| MAJOR 3 DEDICATED/quota race                                | `agent_instances_guard` trigger (per-definition lock, counts after the lock), exclusion constraint `agent_instances_dedicated_one_project`, ensure locks definitions after the project (same order as allocate)                                                                         | `tests/security/orchestration-review-fixes-db.test.ts` › two concurrent ensure transactions (second blocks, then JX409), two concurrent allocations, exclusion constraint with triggers disabled (23P01)                                                                                                                                                                                                        |
| MINOR starvation                                            | waiting requests excluded (`orchestration_request_waiting`), least recently processed first; due projects round robin (`orchestration_project_ticks`)                                                                                                                                   | `orchestration-review-fixes.test.ts` › "more than 20 waiting (NEEDS_INPUT) requests do not starve a new request", "due projects rotate …"                                                                                                                                                                                                                                                                       |
| MINOR item retried every tick                               | `orchestration_work` failure counter + exponential backoff; request FAILED (`INTERNAL`, audited `orchestration.request_failed`) after 5 failures                                                                                                                                        | "a failing request backs off and is failed (audited) …"                                                                                                                                                                                                                                                                                                                                                         |
| MINOR Co task left VERIFYING                                | sweep cancels open plans of settled requests and open Co tasks whose plan is no longer under review                                                                                                                                                                                     | "a Co task whose request was settled is cancelled …"                                                                                                                                                                                                                                                                                                                                                            |
| MINOR task guard                                            | routed roles system-only and only from a plan; Primary revision = instance revision                                                                                                                                                                                                     | `orchestration-review-fixes-db.test.ts` › "a human task writer cannot create routed-role tasks …"                                                                                                                                                                                                                                                                                                               |
| MINOR harness / unverified capabilities                     | ensure checks binding harness = definition harness; allocator rule CAPABILITY_UNVERIFIED (ADR-0021 gap 4)                                                                                                                                                                               | "the profile binding harness must match …"; `plan.test.ts` › "unverified capabilities serve only …"                                                                                                                                                                                                                                                                                                             |
| MINOR definition retirement                                 | definer `agent_definition_retire` + `POST /orgs/{orgId}/agent-definitions/{id}/retire` (owner/admin, If-Match, audited)                                                                                                                                                                 | "agent definitions can be retired by an org owner/admin only …"                                                                                                                                                                                                                                                                                                                                                 |
| MINOR cross-project ids                                     | any `project:`/`org:` prefix and every UUID must be own project/org or an own-project entity; broker stays the authority (ADR-0021 gap 9)                                                                                                                                               | `tests/adversarial/orchestration-plans.test.ts` › "rejects cross-project targeting …", "own-project and own-org references are not flagged"; `plan.test.ts` › "cross-project references …"                                                                                                                                                                                                                      |

Also fixed: a G07 test flake (both P1 workers had planned a re-planned request, so none could review) — P1 now has
three workers; the operational requirement is documented (ADR-0021 gap 3, runbook).

- `pnpm ci:check` **exit 0** at `ade1aa1` (clean tree), default configuration against the recreated dev database
  `jinxed` (no `JINXED_DB_*` overrides; `pnpm db:migrate` 0001–0017 and `pnpm db:seed:test` ran before, both exit 0):
  `docs/evidence/ci-check-ade1aa12fcd3.json`, `smoke-dist-ade1aa12fcd3.json`, `audit-verify-ade1aa12fcd3.json`.
  `test:load`, `test:e2e`, `test:live` NOT_RUN (not mandatory gates, as before). The round-0 "Known gaps" bullet above
  is superseded by ADR-0021 › Known gaps (round 1). `jinxed_wp07` is left in place.

## WP-05 evidence (G05) — status VERIFIED (independent review APPROVE, round 3)

- Implementation: commits `246761b..c1790ce` on `claude/lucid-mayer-7f91if`; migration 0014 (0001–0013 unchanged).
  New packages `@jinxed/worker-runtime` (protocol, gateway client, WorkerAgent, workspace, Container/Process
  sandboxes) and `@jinxed/harness-adapters` (FakeHarness only); worker gateway `apps/api/src/worker/gateway.ts`
  (`/api/v1/worker/*`); worker admin routes (enrollment tokens, org worker list/status, project removal); `apps/worker`
  enrolls and runs FakeHarness in a sandbox. NATS dev config: restricted `jinxed_consumer` / `jinxed_control`. OpenAPI
  - client regenerated (additive). Design: ADR-0020; runbook `worker-operations.md`.
- `pnpm ci:check` **exit 0** at `c1790ce` (clean tree): `docs/evidence/ci-check-c1790ceb00d2.json`,
  `smoke-dist-c1790ceb00d2.json`, `audit-verify-c1790ceb00d2.json` (unit 679, contracts 24, integration 91,
  isolation 65, security 122, adversarial 13, chaos 6; load/e2e/live NOT_RUN).
- G05 criterion / obligation → tests: `docs/test-matrix.md` › “WP-05 (G05) tests” (real Postgres, NATS, S3, docker
  sandboxes; the chaos test SIGKILLs the real `apps/worker` process).
- Obligations closed (pending review): ADR-0019 MINOR 5 (worker binding), MINOR 7 (NATS identities), round 3
  (attempt limit in `lease_acquire`); ADR-0018 #5 (per-subject A/B exclusivity, runtime-bound worker session/zone;
  human API behaviour unchanged and documented).
- Known gaps (ADR-0020 “Known gaps”): no VM tier / shared kernel; docker socket on worker hosts; process tier without
  filesystem isolation; no in-sandbox egress proxy (fake `net.fetch` only); consumer pull rights per durable name (any
  stream); app-level `checkLease` ignores the session (DB guard refuses; report after enrollment revoke is an error,
  not quarantined); enrollment tier not attested; human sessions/zones caller-declared; worker protocol has no
  Idempotency-Key (artifact retry may store an unreferenced duplicate in the same attempt); memory/pids/cpu limits
  set but not load-tested; acceptance check still the WP-04 placeholder (WP-08).

### WP-05 review round 1 fixes (CHANGES_REQUIRED → fixed; status stays REVIEW pending re-review)

Commits `0dc1faa..HEAD`; new migration **0015** (`0015_wp05_review_fixes.sql`; 0001–0014 unchanged); ADR-0020
"Amendments — review round 1"; runbook `worker-operations.md` (token list/revoke, kill switch, session loss, bus
provisioning).

| Finding                                           | Fix                                                                                                                                                                                                                                                                                                                                                       | Regression test                                                                                           |
| ------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------- |
| BLOCKER 1 NATS restriction bypass                 | per-identity inbox prefixes (`_INBOX_JXCTL` / `_INBOX_JXCON`, client `inboxPrefix`), nobody subscribes `_INBOX.>`; control: publish events + INFO only (no consumer create at all); consumer: INFO/MSG.NEXT/ACK of its two durables; stream + pull durables by `jinxed_admin` (`pnpm bus:provision`); distinct passwords generated into gitignored `.env` | `tests/security/nats-identities.test.ts` (real NATS)                                                      |
| MINOR 12 "pulls own durable"                      | asserts a real publish → pull → ack of the message                                                                                                                                                                                                                                                                                                        | `nats-identities.test.ts`                                                                                 |
| MAJOR 2 worker report output trusted              | gateway builds the result: `trust: untrusted`, provenance from the enrolled worker record (harness granted by the token), reserved keys rejected (audited `REPORT_RESERVED_KEY`), refs only of this attempt (`attempt_output_artifacts`, audited `ARTIFACT_REF_NOT_OF_ATTEMPT`), usage floor `worker-usage-floor-v1`                                      | `tests/security/worker-review-r1.test.ts` › MAJOR 2; `worker-e2e.test.ts`; `worker-crash.test.ts`         |
| MAJOR 3 kill switch not enforced on worker writes | gateway refuses every lease-bound call (409, audited `KILL_SWITCH_ENGAGED`); DB triggers refuse lease extension and worker artifact inserts; engagement fences running attempts → agent stops its sandbox                                                                                                                                                 | `worker-review-r1.test.ts` › MAJOR 3                                                                      |
| MAJOR 4 tokens not revocable/listable             | `GET`/`DELETE /projects/{id}/worker-enrollment-tokens[/{tokenId}]` (owner/admin, If-Match, audited); `worker_enroll` re-checks the issuer's org membership + project owner/admin at redemption                                                                                                                                                            | `worker-review-r1.test.ts` › MAJOR 4                                                                      |
| MINOR 5 env deny-list                             | prefix denies (`JINXED_NATS_*`, `NATS_*`, `JINXED_S3_*`, `AWS_*`) + credential-shaped names, allowlist = own enrollment token                                                                                                                                                                                                                             | `apps/worker/src/config.test.ts`                                                                          |
| MINOR 6 no session rotation                       | `rotateIfDue` before each attempt; 401 = lost lease (sandbox stopped) and lost session (`run()` ends, exit 2)                                                                                                                                                                                                                                             | `worker-review-r1.test.ts` › MINOR 6                                                                      |
| MINOR 7 orphan reaping by name                    | labels worker id + random instance + owner process identity; reap only provably dead owners (same boot/pidns/host); bound before run                                                                                                                                                                                                                      | `tests/security/sandbox-reaping.test.ts` (real docker); `worker-backends.test.ts`; `worker-crash.test.ts` |
| MINOR 8 workspace size / host `/tmp`              | per-attempt tmpfs (`size=`, nosuid/nodev/noexec, fail closed), `--ulimit fsize`, base dir `/var/lib/jinxed-worker/workspaces`, shared tmp refused                                                                                                                                                                                                         | `worker-backends.test.ts` › workspace size limit, fsize; `config.test.ts`                                 |
| MINOR 9 process tier                              | `--nproc`, fresh per-run uid, kill all processes of that uid after/at cancel (setsid escapees), fd-anchored `collectOutputs` (O_DIRECTORY/O_NOFOLLOW + dev/ino)                                                                                                                                                                                           | `worker-backends.test.ts` › ProcessSandbox, TOCTOU, FIFO                                                  |
| MINOR 10 unauthenticated audit amplification      | per-IP window: first 5 audited, rest counted → one aggregated audit event per window, 429 after 30 (no DB work)                                                                                                                                                                                                                                           | `worker-review-r1.test.ts` › MINOR 10                                                                     |
| MINOR 11 token redaction / http URL               | `jxe_`/`jxw_` value redaction; http only to loopback in development/test                                                                                                                                                                                                                                                                                  | `packages/observability/src/redact.test.ts`; `config.test.ts`                                             |

Round-1 `pnpm ci:check` **exit 0** at `61197f3` (clean tree): `docs/evidence/ci-check-61197f32e726.json`,
`smoke-dist-61197f32e726.json`, `audit-verify-61197f32e726.json` (unit 708, contracts 24, integration 91, isolation
65, security 138, adversarial 13, chaos 6; new step `bus:provision`; load/e2e/live NOT_RUN).

### WP-05 review round 2 fixes (CHANGES_REQUIRED, 1 MAJOR → fixed; status stays REVIEW pending re-review)

All round-1 items were confirmed fixed by the reviewer. No new migration (0015 unchanged); ADR-0020 "Amendments —
review round 2".

| Finding                                                        | Fix                                                                                                                                                                                                                                                              | Regression test                                                                                                                                         |
| -------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------- |
| MAJOR anonymous flooder locks out workers on the same IP (429) | the per-IP block is consulted only for requests WITHOUT a valid session (missing/malformed token and enroll before DB work; a well-formed token is looked up first and only an invalid one is refused/counted); client IP via validated `JINXED_API_TRUST_PROXY` | `tests/security/worker-review-r1.test.ts` › "review round 2 (MAJOR)" (real tight limits, shared IP); `packages/config/src/config.test.ts` › trust proxy |
| MINOR test default hid the MAJOR                               | dedicated test env with real tight limits (flooder + authenticated worker on 127.0.0.1); the round-1 MINOR 10 test is kept                                                                                                                                       | same                                                                                                                                                    |
| MINOR unreadable `/proc/<pid>/stat` treated as dead            | only ENOENT/ESRCH or a start-time mismatch prove death; EACCES (hidepid), EPERM, I/O, garbage → unknown → never reaped (injectable reader)                                                                                                                       | `packages/worker-runtime/src/worker-backends.test.ts` › "unreadable /proc/<pid>/stat"                                                                   |
| MINOR counter scope undocumented                               | ADR-0020 round 2 §3 and threat model: in memory per process, lost on restart/crash, multiplied per replica (accepted gap)                                                                                                                                        | docs                                                                                                                                                    |
| MINOR provisioning password reachable by runtime services      | `loadEnv` drops `JINXED_NATS_ADMIN_PASSWORD` from `.env` unless `{ provisioning: true }` (bus:provision, test harness); api and scheduler refuse it in env (`assertRuntimeEnv`)                                                                                  | `packages/config/src/config.test.ts` › "provisioning-only credentials"                                                                                  |
| Rotation on every poll (found by the round-2 ci:check)         | `rotateIfDue` headroom capped at 2/3 of the session lifetime: at most one rotation per third of the lifetime; the MINOR 6 test raced that and now asserts exactly one rotation                                                                                   | `worker-review-r1.test.ts` › MINOR 6                                                                                                                    |

Round-2 `pnpm ci:check` **exit 0** at `49d75e5` (clean tree): `docs/evidence/ci-check-49d75e5e89ab.json`,
`smoke-dist-49d75e5e89ab.json`, `audit-verify-49d75e5e89ab.json` (unit 711, contracts 24, integration 91, isolation
65, security 139, adversarial 13, chaos 6; load/e2e/live NOT_RUN). A first round-2 run at `bbe2fc8` failed
(`test:security`, the rotation race fixed in `8f335ce`); its report is not used as evidence.

## WP-04 evidence (G04) — status VERIFIED (independent review APPROVE, round 3)

- Implementation (separate agent context): commits `3fb793e..cefe09f` on `claude/lucid-mayer-7f91if`; migration 0011
  (0001–0010 unchanged). New packages `@jinxed/task-engine`, `@jinxed/communication` (nats 2.29.3); scheduler app
  rewritten (outbox relay, inbox consumers, tick loop). API: `GET/PUT /projects/{id}/budget`,
  `GET/POST /projects/{id}/tasks`, `GET …/tasks/{taskId}`, `POST …/delegate|cancel|retry|dependencies` (OpenAPI +
  client regenerated, in sync). Design: ADR-0019; runbooks `task-recovery.md`, `dead-letters.md`.
- `pnpm ci:check` **exit 0** at `cefe09f` (clean tree): `docs/evidence/ci-check-cefe09f530ae.json`,
  `smoke-dist-cefe09f530ae.json`, `audit-verify-cefe09f530ae.json` (unit 629, contracts 24, integration 67,
  isolation 65, security 66, adversarial 5, **chaos 4 — now mandatory**; load/e2e/live NOT_RUN).
- G04 criterion → tests: `docs/test-matrix.md` › “WP-04 (G04) tests” (all against the compose Postgres + NATS;
  chaos tests SIGKILL real child processes).
- ADR-0016 wired: the policy `BUDGET_LEASE` stage sees the real budget and lease state (broker + simulate).
- WP-03 follow-up 2 fixed: a pending approval is reused only when risk, classification and obligations match
  (`tests/security/task-runtime.test.ts`).
- Known gaps (documented in ADR-0019): worker↔project binding and lease issuance over a worker protocol (WP-05);
  acceptance check is a self-reported placeholder (WP-08); `budget.exceeded` event rolled back with a refused broker
  call (denial still audited); fake cost 0 (WP-06); no retention for inbox/dead letters (ADR-0008); single scheduler
  instance tested, no load test; no DLQ API/alerting (WP-09/WP-12).

### WP-04 review round 1 fixes (CHANGES_REQUIRED → fixed; status stays REVIEW pending re-review)

Commits `10010f1..HEAD` (see below); new migration **0012** (`0012_wp04_review_fixes.sql`; 0001–0011 unchanged);
ADR-0019 "Amendments — review round 1".

| Finding                                     | Fix                                                                                                                                                                                                                                                                                                                                   | Test                                                                                                      |
| ------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------- |
| BLOCKER 1 root overspent via optional child | settled states call `jinxed.task_settle()`: open descendants (optional too) cancelled + fenced, budgets closed bottom-up before the parent funding reservation is charged; DB invariants: no CLOSE with RESERVED reservations / open child budgets / unsettled task, funding reservation never settles while the child budget is open | `tests/integration/budget-settlement.test.ts` (exact repro, definer-path invariants, randomized property) |
| MAJOR 2a budgets_update                     | runtime role updates root only, as human owner/admin; child status + EXHAUSTED only on the definer path; guarded transitions in `budgets_guard`                                                                                                                                                                                       | `tests/security/task-engine-db-exploits.test.ts` › a                                                      |
| MAJOR 2b reservations                       | USAGE only by system or current lease holder on its task budget; CHILD_BUDGET by system/writer; settlement by creator/system (USAGE) or definer (CHILD_BUDGET)                                                                                                                                                                        | `task-engine-db-exploits.test.ts` › b                                                                     |
| MAJOR 2c task_transitions jam               | history written only by definer trigger (no app INSERT); tick items in savepoints; relay independent of tick                                                                                                                                                                                                                          | `task-engine-db-exploits.test.ts` › c; `budget-settlement.test.ts` › poisoned task                        |
| MAJOR 2d task_attempts insert               | no app INSERT; `jinxed.lease_acquire()` (worker/system, DB-generated token); non-holders only close fenced attempts                                                                                                                                                                                                                   | `task-engine-db-exploits.test.ts` › d                                                                     |
| MAJOR 2e outbox forgery                     | outbox + engine SSE events only from definer triggers; consumer `TYPE_STREAM_MISMATCH`; projection applies only canonical transitions                                                                                                                                                                                                 | `task-engine-db-exploits.test.ts` › e; `tests/integration/bus.test.ts` › round 1 (MAJOR 2e)               |
| MAJOR 2f tasks_update                       | `tasks_guard`: engine/system, current lease holder (fixed transitions, no fencing/accounting columns), writers (submit/cancel/retry)                                                                                                                                                                                                  | `task-engine-db-exploits.test.ts` › f                                                                     |
| MAJOR 2g usage/quarantine/messages/receipts | usage record = one per own COMMITTED reservation with matching amounts (overrun → definer marks EXHAUSTED); quarantine with own identity + true token; message sender = caller with a valid lease; receipts by trigger; updates by system/recipient holder                                                                            | `task-engine-db-exploits.test.ts` › g                                                                     |
| MINOR 3 cost limit                          | `budgetUsable` (tokens AND cost) in `budgetState` and `lease_acquire`; tick fails QUEUED tasks with unusable budgets                                                                                                                                                                                                                  | `budget-settlement.test.ts` › MINOR 3                                                                     |
| MINOR 4 `fenced.rows[0]!` / SKIP LOCKED     | missing row → left for next tick; step 1 claims attempt + task with SKIP LOCKED; step 4 SKIP LOCKED                                                                                                                                                                                                                                   | `budget-settlement.test.ts` › two concurrent ticks                                                        |
| MINOR 5 FAILED/TIMED_OUT budget             | settle on every settled state; retry re-funds a fresh budget (guarded)                                                                                                                                                                                                                                                                | `budget-settlement.test.ts` › MINOR 5                                                                     |
| MINOR 6 NATS identities / inbox scope       | dev config: `jinxed_consumer` (pull + ack only) vs control/relay; inbox PK incl. org/project                                                                                                                                                                                                                                          | `bus.test.ts` › round 1 (MINOR 6) ×2                                                                      |
| MINOR 7 allowlist                           | whole-file entry → the single JetStream fetch line, counted exactly once                                                                                                                                                                                                                                                              | `tests/security/no-real-integrations.test.ts`                                                             |

Round-1 `pnpm ci:check` **exit 0** at `b6d2003` (clean tree): `docs/evidence/ci-check-b6d2003e9637.json`,
`smoke-dist-b6d2003e9637.json`, `audit-verify-b6d2003e9637.json` (unit 629, contracts 24, integration 79, isolation 65,
security 79, adversarial 5, chaos 4; load/e2e/live NOT_RUN). Commits: `10010f1` (0012 + engine), `2b1673e` (0012
grant), `b0c2bd2` (tests + NATS dev identities), `b6d2003` (docs).

### WP-04 review round 2 (APPROVE for G04 with 1 MAJOR + MINORs) → fixed; VERIFIED pending the coordinator

New migration **0013** (`0013_wp04_review_round2.sql`; 0001–0012 unchanged); ADR-0019 "Amendments — review round 2"
and "G05 gate obligations".

| Finding                                                                                                      | Fix                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       | Test                                                                                 |
| ------------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------ |
| MAJOR 1 holder blocks lease-taking (requeue with ACTIVE attempt + 59-min extensions; VERIFYING keeps a slot) | trigger `tasks_after_state` ends the ACTIVE attempt whenever a task leaves ASSIGNED/RUNNING (SUCCEEDED with result / FAILED / CANCELLED / TIMED_OUT / LOST); attempt writes refused once the task no longer runs, no self-close of an unfenced attempt, total lease lifetime ≤ attempt start + task timeout and ≤ deadline; holder RECOVERING → QUEUED only in the transaction that ended its attempt; `lease_acquire` skips tasks with an ACTIVE attempt and counts `max_parallel` over running tasks; tick ends orphaned attempts LOST (`orphanedAttempts`), scheduler sees them as due | `tests/security/lease-starvation.test.ts` › repro A (4), repro B, legacy orphans     |
| MINOR 2 direct DB cancel bypasses settle                                                                     | the same trigger settles the subtree on every entry into a settled state; CANCELLED/TIMED_OUT always bump the epoch                                                                                                                                                                                                                                                                                                                                                                                                                                                                       | `lease-starvation.test.ts` › MINOR 2                                                 |
| MINOR 3 direct FAILED(BUSINESS_ERROR) → READY                                                                | `tasks_guard` enforces retry eligibility (retryable kind, attempt limit, deadline, kind cleared) for every caller                                                                                                                                                                                                                                                                                                                                                                                                                                                                         | `lease-starvation.test.ts` › MINOR 3                                                 |
| MINOR 4 `catch {}` in tick savepoint                                                                         | logged through the redacting logger (`task_engine.tick_item_failed`: step, task id, error code), counted in `skipped`; no auto dead-letter (documented decision: ADR-0019, runbook; WP-12)                                                                                                                                                                                                                                                                                                                                                                                                | `tests/integration/budget-settlement.test.ts` › poisoned task (asserts the log line) |
| MINOR 5 worker ↔ project binding                                                                             | documented as a **G05 gate obligation** (ADR-0019, test matrix, threat model)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             | WP-05                                                                                |
| MINOR 6 property test holds by construction                                                                  | spends on a random RUNNING leased task and right after each acquire; asserts committed usage > 0 in ≥ 3 of 4 rounds; end-of-round equality kept                                                                                                                                                                                                                                                                                                                                                                                                                                           | `budget-settlement.test.ts` › property                                               |
| MINOR 7 NATS control identity / consumer pull rights                                                         | documented as a **G05 gate obligation**                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   | WP-05                                                                                |

Round-2 `pnpm ci:check` **exit 0** at `be3fbed` (clean tree): `docs/evidence/ci-check-be3fbed96c5c.json`,
`smoke-dist-be3fbed96c5c.json`, `audit-verify-be3fbed96c5c.json` (unit 629, contracts 24, integration 79, isolation 65,
security 87, adversarial 5, chaos 4; load/e2e/live NOT_RUN). Commits: `6c21df7` (0013 + engine), `8e5be11` (tests),
`bb4cd0f` (docs), `be3fbed` (format).

### WP-04 review round 3 — APPROVE → VERIFIED

- Independent reviewer (separate context) re-ran the round-2 repros on real Postgres at `def3c82`: MAJOR 1 repro A
  (RECOVERING→QUEUED jam) and repro B (VERIFYING hog), MINOR 2 (direct cancel → subtree cancelled, budgets closed, epoch
  bumped, late report quarantined) and MINOR 3 (direct BUSINESS_ERROR retry refused) — all fixed. Regression checks:
  no unbounded recursion / double settlement effect, no new lock cycle, `tasks_after_state` definer hygiene, engine
  success/failure/retry/cancel paths intact.
- `pnpm ci:check` **exit 0** at `def3c82` (reviewer run); implementer run at `be3fbed`:
  `docs/evidence/ci-check-be3fbed96c5c.json`. All G04 criteria proven on real Postgres/NATS.
- Accepted follow-ups → **G05 gate obligations** (ADR-0019): worker↔project binding; restricted NATS identities;
  holder self-requeue past the retry limit (check attempt limit in `lease_acquire` or remove the holder edge).

### WP-05 review round 3 — APPROVE → VERIFIED

- Independent reviewer (separate context) at `2d2b902`: round-2 MAJOR reproduced as fixed (40 mixed bad-token
  requests from one IP → 30×401 then 429, a valid worker on the same IP keeps heartbeating, 0 audit rows while
  blocked); unknown-token path bounded (one indexed hash lookup, no audit once suppressed); trust proxy default off and
  validated; session rotation fix correct; dead-owner proof treats EACCES/unparsable as unknown; admin password refused
  by api/scheduler.
- `pnpm ci:check` **exit 0** at `2d2b902` (reviewer run); implementer run at `49d75e5`:
  `docs/evidence/ci-check-49d75e5e89ab.json`. G05 obligations #1–#4 closed and tested; all G05 criteria met on real
  Postgres/NATS/S3/docker.
- Accepted MINOR gaps (ADR-0020 › "Accepted gaps — review round 3", hardening in WP-12): `/0` trust-proxy CIDRs,
  short session TTL vs long attempts, `hidepid` ENOENT in the dead-owner proof, enrollment delay behind a shared
  flooding IP.

### WP-07 review round 2 — APPROVE → VERIFIED

- Independent reviewer (separate context) at `d95742c` re-ran all round-1 MAJOR repros on the real worker path:
  trust floor (restricted request + step without/with `public` classification → `NO_ELIGIBLE_AGENT`, no tasks); stale
  Co approval after a profile change (UNDER_REVIEW → plan CANCELLED `PROFILE_REVISION_CHANGED`; ESCALATED → human
  approve 409, plan cancelled); DEDICATED/quota race (second transaction blocks on the per-definition lock, then
  refused; one ACTIVE instance). Regression checks on 0017 definers/triggers, retire authz + If-Match, backoff fairness
  and the third G07 test worker passed.
- `pnpm ci:check` **exit 0** at `d95742c` on the default (recreated) `jinxed` database (reviewer run); implementer run
  at `ade1aa1`: `docs/evidence/ci-check-ade1aa12fcd3.json`. Extra `test:chaos` run 8/8. All G07 criteria PASS
  ("separate sessions" at DB level; leases not yet routed to instances, ADR-0021 gap 2).
- Accepted MINOR gaps: ADR-0021 › "Accepted gaps — review round 2" (dashless UUIDs in the cross-project check →
  WP-10; lock order in `#materialize` → WP-12; fail-closed refusal of other own-project UUIDs; unverified capabilities
  → WP-06).

### WP-06 review round 2 — APPROVE (non-live part); G06 remains BLOCKED

- Independent reviewer (separate context) at `43f17ac` re-ran all round-1 repros with real adapters + real transport
  against its own simulators: key leak after exit 3 → final-message file redacted (also split, base64, hex); symlinked
  final-message file / `out/` / `task.json` / workspace all refused (fd-pinned parent, O_EXCL|O_NOFOLLOW temp file,
  rename relative to the pinned dir); declared≠granted harness refused at enrollment, provenance = grant
  (`{harness:"pi", fake:false}`), sensitive task not leased; Claude `result` without `init` → `malformed_output`;
  hostile session id `--add-dir=/` → `PROVIDER_SESSION_ID_INVALID`. 0020 definer/grant hygiene checked.
- `pnpm ci:check` **exit 0** at `43f17ac` (reviewer run; implementer run at `03e29e2`:
  `docs/evidence/ci-check-03e29e2813d0.json`). `pnpm test:live` → **BLOCKED** (exit 3, every missing input listed; not
  run, not passed; no provider called).
- **Gate G06 is NOT passed**: it requires three live-validated real harnesses. Status: adapters, capability gate and
  mock contract suite verified; live validation BLOCKED until the operator provides the inputs in
  `docs/runbooks/live-harness-g06.md`. All capabilities stay `unverified`; real adapters stay locked out of Primary/Co
  and sensitive work.
- Latent MINOR obligations before any production worker wires a native adapter: ADR-0022 › "Obligations before any
  production worker wires a native adapter" (abort path, `prefixArgs` allowlist bypass, mandatory output scan).
