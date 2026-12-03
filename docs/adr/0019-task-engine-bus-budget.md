# ADR-0019 — Durable task engine: DB-guarded state machine, attempt leases with fencing, DB-owned budgets, outbox bus

- Status: Accepted (acceptance check is a WP-08 placeholder) · Date: 2026-12-03 · Spec refs: §6.3, §7.1, §7.2, §8.3,
  §14, §18 WP-04/G04; ADR-0003, ADR-0004, ADR-0016

## Decision

1. **State machine owned by the database.** `jinxed.task_state_transitions` (seeded, a test keeps it identical to
   `@jinxed/domain` `TASK_TRANSITIONS`) and the `tasks_guard` trigger refuse any edge that is not listed, any version
   that is not `+1`, changes to identity/input columns, decreasing `lease_epoch`/`attempt_count`, and any write to a
   terminal task. The engine adds a compare-and-set on version + from-state. Every transition writes history
   (`task_transitions`), an audit entry, an SSE feed row and an outbox row in the same transaction.
2. **DAG.** `task_dependencies` uses composite same-project FKs; the `task_dependencies_acyclic` trigger serializes per
   project (advisory lock) and rejects cycles with a recursive CTE (`JX409`, engine reason `DAG_CYCLE`).
3. **Leases live on attempts; fencing token = `tasks.lease_epoch`.** Acquire (per-project advisory lock, `SKIP LOCKED`,
   `max_parallel` backpressure, project must be ACTIVE with the kill switch released) bumps the epoch and creates
   one ACTIVE attempt (partial unique index). Cancel, expiry and timeout bump the epoch again. The
   `task_attempts_guard` trigger refuses writes from a token that is not the task's current epoch. A stale holder's
   late result is stored in `quarantined_results` and never applied. Agent capabilities in the policy engine's
   `BUDGET_LEASE` stage come only from a VALID lease's granted actions (ADR-0016 stage now wired).
4. **Budgets are accounted by the database.** `budgets` has `CHECK (reserved + consumed <= limit)`; reservations,
   commits and releases are applied by definer triggers owned by `jinxed_definer` (`jinxed_app` has no UPDATE on the
   counters). A reservation that does not fit raises `JX402` → `BUDGET_EXCEEDED` (hard stop, atomic under
   concurrency). A child task's budget must be funded by a matching `CHILD_BUDGET` reservation on the parent's
   budget. Unknown usage charges the full reservation; an overrun charges the reservation and marks the budget
   EXHAUSTED. Limits/quotas change only on the root budget by a human project owner/admin.
5. **Retry and failure taxonomy (§7.1).** `TRANSIENT` and `LEASE_LOST` retry automatically with deterministic
   exponential backoff, at most `max_retries` (default 2 → 3 attempts), then `RETRY_LIMIT_EXCEEDED`.
   `POLICY_DENIED`/`PERMISSION_DENIED` → `BLOCKED`; everything else → `FAILED`. Manual retry only for retryable kinds.
6. **Delegation quotas (§7.2).** Depth ≤ 3, ≤ 5 subtasks per root, `max_parallel` 4, capabilities ⊆ parent,
   classification ≥ parent, deadline ≤ parent (engine); depth and subtask count are re-checked by the
   `delegations_guard` trigger.
7. **System scheduler principal** (`00000000-…-f001`, kind `service`, issuer `jinxed:system`, no memberships, never
   resolvable through the API). Cross-project discovery is ONE definer function, `scheduler_due_projects()`, which
   returns ids only and refuses every other caller (`JX403`); all work then runs in that project's RLS scope.
8. **Bus (implements ADR-0004).** `OutboxRelay` publishes with `Nats-Msg-Id = outbox.id`; `InboxConsumer` validates
   subject ↔ envelope scope ↔ msg id, then inserts `inbox_dedup` and runs the effect in one transaction, acks after
   commit. Poison/forged messages and give-ups go to `dead_letters`. Inbox rows, dead-letter inserts and the read
   model are writable by the system principal only (a member pre-inserting an inbox id would suppress an effect).
9. **Deterministic acceptance check (placeholder).** Until WP-08, `verify()` accepts a result only if it reports one
   `true` per acceptance criterion; otherwise CHANGES_REQUESTED (max 2 rounds, then `VERIFICATION_FAILED`). This is a
   self-report and NOT independent verification.

## Consequences / known gaps

- The DB re-checks task writers as "system, a worker principal (agent/service), or a task-writer role"; the binding of
  a specific worker to a project/task comes with the WP-05 worker protocol (authenticated worker sessions). Until then
  leases are acquired in-process only; no API issues leases.
- Task-write API routes do not lock the project row (contributors may not `SELECT … FOR UPDATE` it); lifecycle ABAC is
  checked on read, and lease acquisition re-checks ACTIVE + kill switch under its own lock.
- A `budget.exceeded` outbox event emitted inside a reservation is rolled back when the caller rolls back (the broker's
  executor savepoint); the refusal is still audited as a denial.
- Cost accounting exists but the fake model reports cost 0; real pricing arrives with WP-06.
- `inbox_dedup`, `dead_letters` and idempotency rows have no retention job yet (ADR-0008).
- Multiple scheduler instances are designed to be safe (`SKIP LOCKED`, advisory locks, idempotent steps) but only a
  single instance is tested; no load test exists (`test:load` stays non-mandatory).
