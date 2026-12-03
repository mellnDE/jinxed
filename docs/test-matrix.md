# Test matrix

Acceptance test IDs from spec §20 (never delete, only extend) mapped to executable tests. "Status" reflects
real executions recorded in `artifacts/test-reports/` / CI; `NOT_RUN` and `BLOCKED` never count as passed.

## Acceptance tests (spec §20)

| Test ID | Scenario                                                          | Gate        | Executable tests                                                                                                                                                                                                                                                                | Status                                                        |
| ------- | ----------------------------------------------------------------- | ----------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------- |
| T-001   | Empty repo clean clone/setup, no provider credentials             | G00         | `tests/integration/bootstrap.test.ts`, `pnpm ci:check` from clean clone                                                                                                                                                                                                         | see WP-00 evidence                                            |
| T-002   | Project A reads B via guessed ID, API, DB, SSE, cache, storage    | G02/G03/G09 | API+DB+SSE+idempotency-cache: `tests/isolation/api-isolation.test.ts`, `sse-isolation.test.ts`; DB: `bootstrap.test.ts`; storage/contexts: `artifact-context-isolation.test.ts`; tasks/events/bus: `task-isolation.test.ts`, `bus.test.ts` (per-project subjects, forged scope) | partial (G02+G03+G04 parts pass; UI G09 TODO)                 |
| T-003   | Message artifact ref without grant                                | G03         | `tests/isolation/artifact-context-isolation.test.ts` › "a reference is not a grant", session-bound grants                                                                                                                                                                       | pass (G03, REVIEW)                                            |
| T-004   | Revoked/expired grant, unauthorized tool, forged principal        | G03         | `tests/security/action-broker.test.ts` (expired/revoked/denied/foreign-principal approvals), `artifact-context-isolation.test.ts` (revoked grant), `worker-runtime.test.ts` (unlisted tool), `api-isolation.test.ts` (forged scope/token)                                       | pass (G03, REVIEW)                                            |
| T-005   | Malicious repo/issue/tool output asks to change policy/exfiltrate | G03/G05/G10 | `tests/adversarial/prompt-injection.test.ts` (+ fixtures `tests/fixtures/prompt-injection/`)                                                                                                                                                                                    | G03 part pass (REVIEW); G05/G10 parts TODO                    |
| T-006   | Task cycle, over-depth delegation, concurrent budget allocation   | G04/G07     | `tests/integration/task-engine.test.ts` (DAG cycles, delegation quotas), `api-tasks.test.ts` (cycle via API), `tests/security/task-runtime.test.ts` (concurrent budget)                                                                                                         | G04 part pass (REVIEW); G07 part TODO                         |
| T-007   | Duplicate delivery, crash after commit, stale lease               | G04/G05     | `tests/integration/bus.test.ts` (duplicate delivery, crash before ack/mark), `tests/chaos/crash-recovery.test.ts` (SIGKILL after commit/publish/effect, lost holder), `task-engine.test.ts` + `task-runtime.test.ts` (stale lease)                                              | G04 part pass (REVIEW); G05 part TODO                         |
| T-008   | Worker lost, terminate, cancellation                              | G05/G12     | —                                                                                                                                                                                                                                                                               | TODO                                                          |
| T-009   | Parallel shared template in two projects                          | G05/G07     | —                                                                                                                                                                                                                                                                               | TODO                                                          |
| T-010   | Three genuine native harnesses                                    | G06         | —                                                                                                                                                                                                                                                                               | TODO (live: BLOCKED expected)                                 |
| T-011   | Two projects with independent Primary/Co                          | G07         | —                                                                                                                                                                                                                                                                               | TODO                                                          |
| T-012   | Blind reviewer direct/indirect access before lock                 | G08         | —                                                                                                                                                                                                                                                                               | TODO                                                          |
| T-013   | Manipulated tests/report, fake claim/evidence                     | G08         | —                                                                                                                                                                                                                                                                               | TODO                                                          |
| T-014   | Head SHA/criteria/policy change after review invalidates          | G08/G10     | —                                                                                                                                                                                                                                                                               | TODO                                                          |
| T-015   | UI project switch, deep link, SSE reconnect                       | G09         | —                                                                                                                                                                                                                                                                               | TODO                                                          |
| T-016   | Issue → task → PR → review → CI → merge                           | G10a/G10b   | —                                                                                                                                                                                                                                                                               | TODO                                                          |
| T-017   | Bad CI, conflicts, missing approval, protected path, wrong SHA    | G10         | —                                                                                                                                                                                                                                                                               | TODO                                                          |
| T-018   | Webhook spoof/replay, repeated finding event                      | G10/G11     | —                                                                                                                                                                                                                                                                               | TODO                                                          |
| T-019   | Patch provenance unknown / breaking upgrade                       | G11         | —                                                                                                                                                                                                                                                                               | TODO                                                          |
| T-020   | Local-only classification + cloud worker                          | G12         | —                                                                                                                                                                                                                                                                               | TODO                                                          |
| T-021   | Worker cert revoke, backup/restore, audit tamper                  | G12         | audit tamper: `tests/security/audit-tamper.test.ts`; cert revoke/backup TODO                                                                                                                                                                                                    | partial (audit part G03)                                      |
| T-022   | Budget/usage unknown, provider rate limit                         | G04/G12     | `tests/security/task-runtime.test.ts` (unknown usage charges full reservation, hard stop); rate limit TODO                                                                                                                                                                      | G04 budget part pass (REVIEW); provider rate limit TODO (G12) |
| T-023   | All preset/action/risk combinations incl. direct API              | G13         | —                                                                                                                                                                                                                                                                               | TODO                                                          |
| T-024   | Kill switch + restart                                             | G13         | —                                                                                                                                                                                                                                                                               | TODO                                                          |
| T-025   | Self-maintenance modifies protected gate/IAM/security             | G13         | —                                                                                                                                                                                                                                                                               | TODO                                                          |
| T-026   | Production deploy/rollback not explicitly authorized              | G13         | —                                                                                                                                                                                                                                                                               | TODO                                                          |
| T-027   | External AX/A2A/MCP cross-project/zone access                     | G14         | —                                                                                                                                                                                                                                                                               | TODO                                                          |
| T-028   | Synthetic load and dependency outages                             | G12/G14     | —                                                                                                                                                                                                                                                                               | TODO                                                          |

## Supporting tests by package (WP-00)

| Area                   | File                                        | Covers                            |
| ---------------------- | ------------------------------------------- | --------------------------------- |
| Config fail-closed     | `packages/config/src/config.test.ts`        | SEC-03, prod placeholder refusal  |
| Dev auth               | `packages/identity/src/identity.test.ts`    | SEC-03                            |
| Redaction              | `packages/observability/src/redact.test.ts` | SEC-04                            |
| Health                 | `apps/api/src/health.test.ts`               | G00 ready/not-ready, typed errors |
| Worker env             | `apps/worker/src/config.test.ts`            | SEC-05                            |
| Bootstrap (real infra) | `tests/integration/bootstrap.test.ts`       | G00, SEC-02, T-001, T-002 (DB)    |
| Authz matrix           | `packages/authz/src/authz.test.ts`          | G02                               |
| Lifecycle machine      | `packages/domain/src/lifecycle.test.ts`     | G02                               |
| OIDC contract          | `packages/identity/src/oidc.test.ts`        | G02, SEC-03                       |

## WP-02 (G02) tests

| G02 criterion / area                                    | File                                                                                                |
| ------------------------------------------------------- | --------------------------------------------------------------------------------------------------- |
| Org A user cannot see org B projects/ids (API, guessed) | `tests/isolation/api-isolation.test.ts` › "org A user vs org B"                                     |
| Org A user cannot see org B SSE data                    | `tests/isolation/sse-isolation.test.ts` (subscribe 404, stream never contains Globex, cursor scope) |
| Project member cannot read a foreign project            | `api-isolation.test.ts` › "project member vs other projects"                                        |
| Missing membership fails closed                         | `api-isolation.test.ts` › "org member without project membership", "no memberships / no auth" (401) |
| Revoked membership closes SSE, no new data              | `sse-isolation.test.ts` › revocation test                                                           |
| Forged scope (body/query/header) has no effect          | `api-isolation.test.ts` › "forged scope"                                                            |
| Idempotency cache not shared across principals/projects | `api-isolation.test.ts` › "idempotency keys are scoped"                                             |
| No DB runtime role with bypass; definer not assumable   | `api-isolation.test.ts` › "database roles", `tests/integration/bootstrap.test.ts`                   |
| RLS for new tables, definer function re-checks          | `api-isolation.test.ts` › "database roles and RLS", `tests/integration/rls-writes.test.ts`          |
| Lifecycle transitions valid (unit, table-driven)        | `packages/domain/src/lifecycle.test.ts`                                                             |
| Lifecycle via API + DB trigger                          | `tests/integration/api-projects.test.ts` › "project CRUD + lifecycle"                               |
| Optimistic locking (If-Match → 409)                     | `api-projects.test.ts` › "optimistic locking"                                                       |
| Idempotent POST (replay, conflict, concurrency)         | `api-projects.test.ts` › "idempotent POST"                                                          |
| API contract current (OpenAPI) + empty-DB migrations    | `tests/integration/api-contract.test.ts`                                                            |
| Authz matrix, default deny, ABAC, scope resolution      | `packages/authz/src/authz.test.ts`                                                                  |
| OIDC contract (fail-closed config), user resolution     | `packages/identity/src/oidc.test.ts`                                                                |
| Rate limiting typed error                               | `api-projects.test.ts` › "rate limiting"                                                            |

Web (`/global`, `/projects/new`) was verified manually against the running dev API (states: no identity, empty,
forbidden, API unavailable, list, wizard create + idempotent double submit), again after switching to the generated
client. No automated UI test exists yet (WP-09).

## WP-03 (G03) tests

| G03 criterion                                       | File                                                                                                                                                                                  |
| --------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Cross-org/project/session artifact + context denied | `tests/isolation/artifact-context-isolation.test.ts` (cross-project/org 404, session-bound grants, zone/session RLS, no owner bypass)                                                 |
| An artifact ref is not a grant                      | `artifact-context-isolation.test.ts` › "a reference is not a grant"                                                                                                                   |
| Expired or revoked approval denied                  | `tests/security/action-broker.test.ts` › approvals (expired, revoked/denied, policy revision change, other principal/payload/resource, twice)                                         |
| Deny takes precedence                               | `packages/policy-engine/src/engine.test.ts` (table-driven + property), `action-broker.test.ts` › "deny precedence on the real DB path", kill switch                                   |
| Replayed or forged scope rejected                   | `action-broker.test.ts` (idempotency replay/conflict/parallel, single-use approvals), `api-isolation.test.ts` (forged scope, scoped keys), `audit-tamper.test.ts` (forged link/actor) |
| Audit mutation detectable                           | `tests/security/audit-tamper.test.ts` (update/delete/reorder/truncate/recompute; CLI exit 1), `packages/audit/src/audit.test.ts`                                                      |
| No secret canary in logs or artifacts               | `tests/security/secret-canary.test.ts` (logs, responses, all DB tables, both buckets; positive control), `secret-broker.test.ts`, adversarial test                                    |
| Malicious path blocked                              | `packages/worker-runtime/src/worker-runtime.test.ts` (path guard on a real FS), `content.test.ts` (filenames), adversarial test (traversal/symlink through a tool)                    |
| No real harness / external write before G03         | `tests/security/no-real-integrations.test.ts`, `action-broker.test.ts` (unknown action/no executor → DENY, scope-only fake write)                                                     |
| Prompt injection (T-005)                            | `tests/adversarial/prompt-injection.test.ts`                                                                                                                                          |
| Egress / tool gateway / sandbox spec                | `worker-runtime.test.ts`                                                                                                                                                              |

### WP-03 review round 1 regression tests

| Finding                                                     | Test                                                                                                                           |
| ----------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------ |
| MAJOR 1 approval binds risk/classification/obligations/role | `tests/security/action-broker.test.ts` › "review WP-03 MAJOR 1" (repro, classification, obligations, approver demotion)        |
| MAJOR 2 non-canonical resource ids                          | `packages/policy-engine/src/engine.test.ts` › "canonical resource ids" (+ property), `action-broker.test.ts` › "MAJOR 2"       |
| #3 cross-project consume                                    | `action-broker.test.ts` › approvals flow (`APPROVAL_NOT_FOUND` from consume in Q)                                              |
| #4 non-vacuous verify, recomputed history                   | `pnpm audit:verify:ci` (ci:check step), `tests/security/audit-tamper.test.ts` › "fully recomputed history"                     |
| #5 A/B zone exclusivity                                     | `tests/isolation/artifact-context-isolation.test.ts` › "review WP-03 #5"                                                       |
| #6 session-bound artifact grants via API                    | `artifact-context-isolation.test.ts` › "session-bound grants are only usable inside that session"                              |
| #7 egress special-purpose ranges                            | `packages/worker-runtime/src/worker-runtime.test.ts` › egress policy                                                           |
| #8 revoke bound to context                                  | `artifact-context-isolation.test.ts` › "no owner bypass …"                                                                     |
| #9 replay resourceVersion, registered purposes, fail closed | `action-broker.test.ts`, `packages/secret-broker/src/secret-broker.test.ts`, `tests/security/denial-audit-fail-closed.test.ts` |

## WP-04 (G04) tests

| G04 criterion                                  | File                                                                                                                                                                                        |
| ---------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Deterministic task runs fully without an LLM   | `tests/integration/task-engine.test.ts` › "G04: a deterministic task runs end-to-end without any LLM" (8 transitions, history, outbox, feed, budget CLOSED)                                 |
| DAG cycles rejected                            | `task-engine.test.ts` › "G04: DAG cycles are rejected" (engine + raw DB insert, self-dependency); `tests/integration/api-tasks.test.ts` › dependencies (409 DAG_CYCLE, audited)             |
| Duplicate event has no double effect           | `tests/integration/bus.test.ts` › "G04: a duplicate event has no double effect" (redelivery + re-publish → `duplicate`, projection = canonical); `tests/chaos/crash-recovery.test.ts`       |
| Concurrent budget reservation is atomic        | `tests/security/task-runtime.test.ts` › "G04: concurrent budget reservation is atomic" (16 parallel model calls → exactly 3; 25 raw reservations → exactly 14; counters not writable)       |
| Retry limit holds                              | `task-engine.test.ts` › "G04: retry limit, backoff and failure taxonomy"; `packages/domain/src/task.test.ts`                                                                                |
| Stale lease denied                             | `task-engine.test.ts` › "G04: stale lease denied (fencing)"; `task-runtime.test.ts` › "BUDGET_LEASE stage uses the real lease" (forged token, other holder, after cancel); chaos lease test |
| Crash after DB commit before publish recovered | `tests/chaos/crash-recovery.test.ts` › "scheduler killed after its DB commit, before publishing" (real SIGKILL); relay/consumer kill points in the same file                                |
| Cancellation stops further writes              | `task-engine.test.ts` › "G04: cancellation stops further writes"; `task-runtime.test.ts` › cancellation (broker denies, report quarantined); `api-tasks.test.ts` › cancel                   |
| Real Postgres and NATS                         | all of the above run against the compose Postgres 16 and NATS JetStream (per-file DB, per-file stream/prefix)                                                                               |

| Area                                             | File                                                                                                              |
| ------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------- |
| Cross-org/project isolation (API, RLS, SSE, bus) | `tests/isolation/task-isolation.test.ts`, `bus.test.ts` › "bus isolation" (per-project filter, no anonymous NATS) |
| Poison/forged messages, DLQ, requeue             | `bus.test.ts` › "poison, forged and misrouted messages", "after maxAttempts the row is DEAD"                      |
| Agent messages (send/deliver/ack/TTL/scope)      | `tests/integration/messages.test.ts`                                                                              |
| Task/budget API (authz, idempotency, If-Match)   | `tests/integration/api-tasks.test.ts`                                                                             |
| WP-03 follow-up 2 (higher-risk re-request)       | `task-runtime.test.ts` › "WP-03 follow-up 2"                                                                      |
| EXECUTE allowlist incl. 0011 + 0012 functions    | `tests/isolation/db-guards.test.ts`                                                                               |
| Authz matrix (tasks/budget actions)              | `packages/authz/src/authz.test.ts`                                                                                |

### WP-04 review round 1 (migration 0012)

| Finding                                     | Test file                                                                                                                                               |
| ------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------- |
| BLOCKER 1 root overspend via optional child | `tests/integration/budget-settlement.test.ts` › "exact repro", "DB invariants hold even on the definer path", "property: … the root never over-commits" |
| MAJOR 2a budget status                      | `tests/security/task-engine-db-exploits.test.ts` › "a. budget status changes are guarded transitions"                                                   |
| MAJOR 2b reservations                       | `task-engine-db-exploits.test.ts` › "b. reservations"                                                                                                   |
| MAJOR 2c transition history / tick jam      | `task-engine-db-exploits.test.ts` › "c."; `budget-settlement.test.ts` › "a task whose next transition always fails is skipped; … the relay continue"    |
| MAJOR 2d attempts / lease claim             | `task-engine-db-exploits.test.ts` › "d."                                                                                                                |
| MAJOR 2e outbox / consumer type check       | `task-engine-db-exploits.test.ts` › "e."; `tests/integration/bus.test.ts` › "round 1 (MAJOR 2e)"; `tests/isolation/task-isolation.test.ts` › outbox     |
| MAJOR 2f task updates                       | `task-engine-db-exploits.test.ts` › "f."; `budget-settlement.test.ts` › retry (budget swap guard)                                                       |
| MAJOR 2g usage/quarantine/messages/receipts | `task-engine-db-exploits.test.ts` › "g."                                                                                                                |
| MINOR 3 cost limit                          | `budget-settlement.test.ts` › "MINOR 3"                                                                                                                 |
| MINOR 4 concurrent ticks / SKIP LOCKED      | `budget-settlement.test.ts` › "two scheduler ticks on the same project at once"                                                                         |
| MINOR 5 FAILED/TIMED_OUT settle             | `budget-settlement.test.ts` › "MINOR 5" (3 tests incl. retry re-funding)                                                                                |
| MINOR 6 NATS identities / inbox dedup scope | `bus.test.ts` › "round 1 (MINOR 6)" (2 tests)                                                                                                           |
| MINOR 7 narrowed integration allowlist      | `tests/security/no-real-integrations.test.ts` (single reviewed line, counted exactly once)                                                              |

### WP-04 review round 2 (migration 0013)

| Finding                                      | Test file                                                                                                                                   |
| -------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------- |
| MAJOR 1 repro A (requeue + extensions)       | `tests/security/lease-starvation.test.ts` › "MAJOR 1 repro A" (4 tests: attempt ends, same-transaction replay, lifetime cap, no self-close) |
| MAJOR 1 repro B (VERIFYING keeps a slot)     | `lease-starvation.test.ts` › "MAJOR 1 repro B"                                                                                              |
| MAJOR 1 acquire skips / tick cleans orphans  | `lease-starvation.test.ts` › "legacy orphaned ACTIVE attempts"                                                                              |
| MINOR 2 direct DB cancel settles             | `lease-starvation.test.ts` › "MINOR 2"                                                                                                      |
| MINOR 3 retry rules in the DB                | `lease-starvation.test.ts` › "MINOR 3"                                                                                                      |
| MINOR 4 tick item logging                    | `tests/integration/budget-settlement.test.ts` › "a task whose next transition always fails is skipped" (log line: step, task id, code)      |
| MINOR 6 property spends really happen        | `budget-settlement.test.ts` › "property" (committed usage > 0 in at least 3 of 4 rounds; end-of-round equality kept)                        |
| MINOR 5 worker binding — **G05 obligation**  | not testable in WP-04; WP-05 must add a refusal test for a non-member agent (ADR-0019 "G05 gate obligations")                               |
| MINOR 7 NATS identities — **G05 obligation** | WP-05 must test the runtime consumer identity, per-consumer pull rights and control-identity subject limits (ADR-0019)                      |

## Suites (`pnpm test:<suite>`)

unit, integration, contracts, isolation (mandatory since WP-02), security, adversarial (mandatory since WP-03), chaos (mandatory since WP-04), load (vitest
projects; a suite without tests fails), e2e (Playwright; fails as NOT_IMPLEMENTED until present), live (BLOCKED unless
`JINXED_LIVE=1` with operator-approved accounts). `pnpm audit:verify:ci` (non-vacuous: fresh DB with a real audit flow, >= 3 checkpointed streams) runs in `ci:check` since WP-03.
