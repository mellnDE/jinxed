# ADR register

| ADR                                                             | Title                                                                                   | Status                                     | Date       |
| --------------------------------------------------------------- | --------------------------------------------------------------------------------------- | ------------------------------------------ | ---------- |
| [0001](0001-native-core.md)                                     | Native jinxed core; AX only as optional adapter                                         | Accepted                                   | 2026-12-02 |
| [0002](0002-technical-baseline.md)                              | Technical baseline, pinned versions, deviations                                         | Accepted                                   | 2026-12-02 |
| [0003](0003-project-scoping-rls.md)                             | Project scoping: transaction-local scope + forced RLS                                   | Accepted                                   | 2026-12-02 |
| [0004](0004-event-consistency.md)                               | Event consistency: Postgres canonical + outbox/inbox + JetStream                        | Accepted                                   | 2026-12-02 |
| [0005](0005-identity.md)                                        | Identity: OIDC, dev identities non-prod only, service principals                        | Accepted (IdP open)                        | 2026-12-02 |
| [0006](0006-sandbox-tiers.md)                                   | Sandbox tiers                                                                           | Accepted                                   | 2026-12-02 |
| [0007](0007-secret-manager.md)                                  | Secret broker                                                                           | Accepted (backend open)                    | 2026-12-02 |
| [0008](0008-retention.md)                                       | Retention and classification defaults                                                   | Proposed (operator)                        | 2026-12-02 |
| [0009](0009-audit-anchor.md)                                    | Audit integrity anchor                                                                  | Accepted (WORM open)                       | 2026-12-02 |
| [0010](0010-protected-actions.md)                               | Protected actions and paths                                                             | Accepted                                   | 2026-12-02 |
| [0011](0011-verification-profiles.md)                           | Verification profiles                                                                   | Accepted                                   | 2026-12-02 |
| [0012](0012-api-schema-versioning.md)                           | API and schema versioning                                                               | Accepted                                   | 2026-12-02 |
| [0013](0013-development-review-process.md)                      | Development review process and its limits                                               | Accepted                                   | 2026-12-02 |
| [0014](0014-membership-changes.md)                              | Membership role changes via SECURITY DEFINER ops, soft revoke                           | Accepted                                   | 2026-12-02 |
| [0015](0015-org-project-directory.md)                           | WP-02 authz model; metadata-only org project directory                                  | Accepted                                   | 2026-12-02 |
| [0016](0016-policy-rule-language-governance.md)                 | Policy rule language v1; four-eyes governance path                                      | Accepted                                   | 2026-12-02 |
| [0017](0017-checkpoint-key-custody.md)                          | Audit checkpoint key custody (dev), production KMS/WORM required                        | Accepted (custody open)                    | 2026-12-02 |
| [0018](0018-artifacts-quarantine-context-zones.md)              | Content-addressed artifacts + quarantine; context session/zone                          | Accepted (scanner open)                    | 2026-12-02 |
| [0019](0019-task-engine-bus-budget.md)                          | Task engine: DB-guarded states, fenced leases, DB budgets, bus                          | Accepted                                   | 2026-12-03 |
| [0020](0020-worker-runtime-sandbox.md)                          | Worker runtime: enrollment, gateway, sandboxes, runtime zones                           | Accepted (WP-05 review)                    | 2026-12-03 |
| [0021](0021-project-orchestration-delegation.md)                | Project orchestration: Primary/Co instances, validated plans, Co review, delegation     | Accepted (WP-07 review)                    | 2026-12-04 |
| [0022](0022-native-harness-adapters.md)                         | Native harness adapters (Pi, Codex, Claude Code), capability evidence and gating        | Accepted (WP-06 REVIEW; live G06 BLOCKED)  | 2026-12-04 |
| [0023](0023-verification-evidence-arbitration.md)               | Verification, evidence, arbitration (zones B/C/D, trusted runner, independence)         | Accepted (WP-08 REVIEW)                    | 2026-12-05 |
| [0024](0024-git-lifecycle.md)                                   | Git lifecycle: provider port, brokered writes, SHA-bound merge gate, signed webhooks    | Accepted (WP-10 REVIEW; live G10b BLOCKED) | 2026-12-05 |
| [0025](0025-ui-architecture.md)                                 | Command center UI: server-rendered BFF, authorized read models, per-project live feed   | Accepted (WP-09 REVIEW)                    | 2026-12-05 |
| [0026](0026-unified-multi-agent-providers-and-subscriptions.md) | Unified multi-agent LLM hub: providers, subscription CLIs, LLM proxy, routing & council | Accepted (Track M2.5, pre-WP-11)           | 2026-12-08 |

Operator decisions (spec §21) are recorded as _open_ until an authorized operator decides; agents never
record agreement on the operator's behalf.
