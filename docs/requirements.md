# Requirements register (traceability)

Extracted from `docs/JINXED_SPEC.md`. IDs are stable; never delete, only extend. Status is tracked per WP in
`implementation-status.md`; tests in `test-matrix.md`.

| ID      | Prio  | Requirement (short)                                                                                                                     | Spec                 | Work packages             | Tests                           |
| ------- | ----- | --------------------------------------------------------------------------------------------------------------------------------------- | -------------------- | ------------------------- | ------------------------------- |
| REQ-001 | P0    | General + software tasks with structured input, acceptance criteria, result artifacts                                                   | §1.1, §7.1           | WP-04, WP-07              | T-006, T-016                    |
| REQ-002 | P0    | Multiple projects with independent Primary/Co, roles, memory, sessions, task graph, policies, budgets                                   | §1.1, §5             | WP-02, WP-07              | T-002, T-009, T-011             |
| REQ-003 | P0    | Exchangeable native harnesses; ≥3 genuinely validated                                                                                   | §6                   | WP-05, WP-06              | T-010                           |
| REQ-004 | P0    | Controlled delegation, subagents, resources, communication, recovery, cost control                                                      | §7                   | WP-04, WP-07              | T-006, T-007, T-022             |
| REQ-005 | P0    | Enforced context/workspace/credential/artifact isolation; blind verification; evidence; arbitration                                     | §8, §9               | WP-03, WP-05, WP-08       | T-002–T-005, T-012–T-014        |
| REQ-006 | P0    | Global + Project Command Center, session inspection                                                                                     | §16                  | WP-09                     | T-015                           |
| REQ-007 | P0    | Repo/Issue/PR/review lifecycle with a real Git provider incl. policy-gated merge                                                        | §10                  | WP-10                     | T-016–T-018                     |
| REQ-008 | P0/P1 | Security findings, maintenance, patches, verified PRs                                                                                   | §11                  | WP-11                     | T-018, T-019                    |
| REQ-009 | P0/P1 | Observe/Assist/Supervised core; Autonomous/YOLO gated                                                                                   | §12                  | WP-03, WP-13              | T-023, T-024                    |
| REQ-010 | P0    | Local/cloud/hybrid/self-hosted with secure worker identity, audit, residency                                                            | §13                  | WP-05, WP-12              | T-020, T-021                    |
| REQ-011 | P1    | Release/rollback, guarded self-maintenance                                                                                              | §10.4, §11           | WP-13                     | T-025, T-026                    |
| REQ-012 | P1    | Interop A2A, optional AX bridge, MCP gateway, more providers                                                                            | §2, §6.2             | WP-14 (+ M2.5 bridge/A2A) | T-027                           |
| REQ-020 | P0    | Global Supervisor is no omniscient LLM; global UI aggregates permitted metadata only                                                    | §5.1                 | WP-07, WP-09              | T-011, T-015                    |
| REQ-M25 | P0    | Unified LLM Hub (Cloud APIs, Ollama/vLLM, non-prod `operator_cli_session`, `@jinxed/mcp-bridge`), `peer_review`/`council`, Zone A/B A2A | §5, §6, §9, ADR-0026 | Track M2.5                | M2.5 integration/contract suite |

## Cross-cutting security invariants (P0, never deferred)

| ID     | Invariant                                                                                                        | Spec           |
| ------ | ---------------------------------------------------------------------------------------------------------------- | -------------- |
| SEC-01 | Default deny; fail closed on missing policy service, scope or membership                                         | §8.1           |
| SEC-02 | Every project-scoped record carries org+project, composite FKs, FORCED RLS, non-owner non-BYPASSRLS runtime role | §8.1, §14      |
| SEC-03 | Dev auth impossible in production                                                                                | §3, WP-00      |
| SEC-04 | No secrets in DB plaintext, prompts, logs, Git, UI, artifacts                                                    | §8.1           |
| SEC-05 | Workers have no DB/broker-admin credentials; no shell interpolation                                              | §3, §13, WP-05 |
| SEC-06 | Artifact reference ≠ access grant; every read re-authorized                                                      | §6.3, §8.2     |
| SEC-07 | All external mutations via Action Broker bound to payload hash, resource version, policy revision, expiry        | §8.3           |
| SEC-08 | Untrusted content (repo, issue, tool output, agent output) is never a permission source                          | §4, §8.1       |
| SEC-09 | Audit append-only with hash chain and external checkpoints                                                       | §8.4           |
| SEC-10 | No agent approves its own work; protected tests/gates are protected operations                                   | §9.2           |
