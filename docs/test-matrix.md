# Test matrix

Acceptance test IDs from spec §20 (never delete, only extend) mapped to executable tests. "Status" reflects
real executions recorded in `artifacts/test-reports/` / CI; `NOT_RUN` and `BLOCKED` never count as passed.

## Acceptance tests (spec §20)

| Test ID | Scenario                                                          | Gate        | Executable tests                                                        | Status                        |
| ------- | ----------------------------------------------------------------- | ----------- | ----------------------------------------------------------------------- | ----------------------------- |
| T-001   | Empty repo clean clone/setup, no provider credentials             | G00         | `tests/integration/bootstrap.test.ts`, `pnpm ci:check` from clean clone | see WP-00 evidence            |
| T-002   | Project A reads B via guessed ID, API, DB, SSE, cache, storage    | G02/G03/G09 | DB part: `bootstrap.test.ts` (scope/RLS)                                | partial                       |
| T-003   | Message artifact ref without grant                                | G03         | —                                                                       | TODO                          |
| T-004   | Revoked/expired grant, unauthorized tool, forged principal        | G03         | —                                                                       | TODO                          |
| T-005   | Malicious repo/issue/tool output asks to change policy/exfiltrate | G03/G05/G10 | —                                                                       | TODO                          |
| T-006   | Task cycle, over-depth delegation, concurrent budget allocation   | G04/G07     | —                                                                       | TODO                          |
| T-007   | Duplicate delivery, crash after commit, stale lease               | G04/G05     | —                                                                       | TODO                          |
| T-008   | Worker lost, terminate, cancellation                              | G05/G12     | —                                                                       | TODO                          |
| T-009   | Parallel shared template in two projects                          | G05/G07     | —                                                                       | TODO                          |
| T-010   | Three genuine native harnesses                                    | G06         | —                                                                       | TODO (live: BLOCKED expected) |
| T-011   | Two projects with independent Primary/Co                          | G07         | —                                                                       | TODO                          |
| T-012   | Blind reviewer direct/indirect access before lock                 | G08         | —                                                                       | TODO                          |
| T-013   | Manipulated tests/report, fake claim/evidence                     | G08         | —                                                                       | TODO                          |
| T-014   | Head SHA/criteria/policy change after review invalidates          | G08/G10     | —                                                                       | TODO                          |
| T-015   | UI project switch, deep link, SSE reconnect                       | G09         | —                                                                       | TODO                          |
| T-016   | Issue → task → PR → review → CI → merge                           | G10a/G10b   | —                                                                       | TODO                          |
| T-017   | Bad CI, conflicts, missing approval, protected path, wrong SHA    | G10         | —                                                                       | TODO                          |
| T-018   | Webhook spoof/replay, repeated finding event                      | G10/G11     | —                                                                       | TODO                          |
| T-019   | Patch provenance unknown / breaking upgrade                       | G11         | —                                                                       | TODO                          |
| T-020   | Local-only classification + cloud worker                          | G12         | —                                                                       | TODO                          |
| T-021   | Worker cert revoke, backup/restore, audit tamper                  | G12         | —                                                                       | TODO                          |
| T-022   | Budget/usage unknown, provider rate limit                         | G04/G12     | —                                                                       | TODO                          |
| T-023   | All preset/action/risk combinations incl. direct API              | G13         | —                                                                       | TODO                          |
| T-024   | Kill switch + restart                                             | G13         | —                                                                       | TODO                          |
| T-025   | Self-maintenance modifies protected gate/IAM/security             | G13         | —                                                                       | TODO                          |
| T-026   | Production deploy/rollback not explicitly authorized              | G13         | —                                                                       | TODO                          |
| T-027   | External AX/A2A/MCP cross-project/zone access                     | G14         | —                                                                       | TODO                          |
| T-028   | Synthetic load and dependency outages                             | G12/G14     | —                                                                       | TODO                          |

## Supporting tests by package (WP-00)

| Area                   | File                                        | Covers                            |
| ---------------------- | ------------------------------------------- | --------------------------------- |
| Config fail-closed     | `packages/config/src/config.test.ts`        | SEC-03, prod placeholder refusal  |
| Dev auth               | `packages/identity/src/identity.test.ts`    | SEC-03                            |
| Redaction              | `packages/observability/src/redact.test.ts` | SEC-04                            |
| Health                 | `apps/api/src/health.test.ts`               | G00 ready/not-ready, typed errors |
| Worker env             | `apps/worker/src/config.test.ts`            | SEC-05                            |
| Bootstrap (real infra) | `tests/integration/bootstrap.test.ts`       | G00, SEC-02, T-001, T-002 (DB)    |

## Suites (`pnpm test:<suite>`)

unit, integration, contracts, isolation, security, adversarial, chaos, load (vitest projects; a suite
without tests fails), e2e (Playwright; fails as NOT_IMPLEMENTED until present), live (BLOCKED unless
`JINXED_LIVE=1` with operator-approved accounts).
