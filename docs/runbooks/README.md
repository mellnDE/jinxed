# Runbooks

| Runbook                                      | Status                                                                                                  |
| -------------------------------------------- | ------------------------------------------------------------------------------------------------------- |
| [local-development.md](local-development.md) | available                                                                                               |
| [task-recovery.md](task-recovery.md)         | available (WP-04): scheduler/relay/consumer crash, lost lease holder, stuck tasks                       |
| [dead-letters.md](dead-letters.md)           | available (WP-04): DLQ triage and requeue                                                               |
| incident revoke / kill switch                | TODO (WP-13) — must exist before G12; API exists (`POST /projects/{id}/kill-switch`, WP-03)             |
| provider outage                              | TODO (WP-06/WP-12)                                                                                      |
| [live-harness-g06.md](live-harness-g06.md)   | available (WP-06): operator inputs + procedure for live G06 (currently BLOCKED)                         |
| [worker-operations.md](worker-operations.md) | available (WP-05): enrollment, drain/revoke, worker loss, orphaned sandboxes                            |
| [orchestration.md](orchestration.md)         | available (WP-07): stuck review, escalations, rejected plans, scheduler crash                           |
| [verification.md](verification.md)           | available (WP-08): blocked/escalated runs, contamination, baselines, runner/reviewer crash              |
| [git-operations.md](git-operations.md)       | available (WP-10): registration, blocked merges, uncertain merges, webhooks, revocation, refused pushes |
| [live-git-g10b.md](live-git-g10b.md)         | available (WP-10): operator inputs + missing pieces for live G10b (currently BLOCKED)                   |
| backup restore + audit verification          | TODO (WP-12); `pnpm audit:checkpoint` / `pnpm audit:verify` exist (WP-03, ADR-0017)                     |
| audit tamper alert (verify exit 1)           | TODO (WP-12)                                                                                            |
| quarantined artifact review / release        | TODO (WP-11); quarantine never served (ADR-0018)                                                        |
| secret canary hit / suspected secret leak    | TODO (WP-12)                                                                                            |
| key rotation                                 | TODO (WP-12)                                                                                            |
| rollback                                     | TODO (WP-13)                                                                                            |
