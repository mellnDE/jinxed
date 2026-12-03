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

- The DB re-checks every task-engine write (round 1, below); what remains open is the binding of a specific worker
  principal to a project: any agent/service principal placed in a project scope may CLAIM a lease through
  `jinxed.lease_acquire` (WP-05 binds workers via authenticated worker sessions). Once claimed, everything is bound to
  that lease. Until WP-05 leases are acquired in-process only; no API issues leases.
- Task-write API routes do not lock the project row (contributors may not `SELECT … FOR UPDATE` it); lifecycle ABAC is
  checked on read, and lease acquisition re-checks ACTIVE + kill switch under its own lock.
- A refused reservation changes no state, so it emits no event (only an audited denial); `budget.exceeded` is written
  by the DB when a budget actually becomes EXHAUSTED through an overrun (round 1).
- Cost accounting exists but the fake model reports cost 0; real pricing arrives with WP-06.
- `inbox_dedup`, `dead_letters` and idempotency rows have no retention job yet (ADR-0008).
- Two concurrent ticks on one project are tested (round 1); more instances and load are untested (`test:load` stays
  non-mandatory).
- NATS dev config has two identities (control/relay = only publisher; consumer = pull + ack only). The runtime still
  runs its consumers on the control connection; switching them to the consumer identity is a deployment change
  (config + second connection) planned with WP-05/WP-13 together with TLS/mTLS (ADR-0004). Both this and the worker
  binding above are **G05 gate obligations** (see the end of this ADR).

## Amendments — review round 1 (migration 0012)

1. **Settlement cascade (BLOCKER 1).** Entering COMPLETED, CANCELLED, FAILED or TIMED_OUT calls the definer function
   `jinxed.task_settle()` (caller: system, task writer, or the task's last lease holder): every non-terminal descendant
   — optional children included — is cancelled with an epoch bump (fenced) and its ACTIVE attempt cancelled; budgets
   close bottom-up (USAGE reservations released), and only then is the parent's funding reservation committed with
   what the child consumed. DB invariants enforced on every path, including the definer: a budget cannot become
   CLOSED while it has RESERVED reservations, a non-CLOSED child budget, or (task budget) an unsettled task; a
   `CHILD_BUDGET` reservation cannot be released/committed while its child budget is open.
2. **Retry after settlement.** FAILED/TIMED_OUT close the budget (unused rest returns to the parent). A manual retry
   (still only for retryable kinds, within limits and before the deadline) funds a FRESH child budget of the same
   parent with the same limit (`BUDGET_EXCEEDED` if the parent cannot cover it); `tasks_guard` allows replacing
   `budget_id` only on FAILED/TIMED_OUT → READY with a closed old and an open new budget of the same parent. BLOCKED
   keeps its open budget.
3. **DB role/lease re-check on every task-engine table (ADR-0015).**
   - budgets: the runtime role updates only the root, as a human owner/admin (limits, CLOSED, EXHAUSTED → OPEN);
     child status and EXHAUSTED change only on the definer path (`budgets_guard` now SECURITY INVOKER so it can tell
     the paths apart).
   - reservations: USAGE only by the system or the CURRENT lease holder of the attempt, on that task's budget;
     CHILD_BUDGET by the system or a task writer; USAGE settlement by the system or its creator; CHILD_BUDGET
     settlement definer-only. usage_records: one per COMMITTED reservation of the caller, amounts must match; an
     overrun record (actual > estimate) makes a definer trigger mark the budget EXHAUSTED.
   - tasks: `tasks_guard` admits the engine/system path, the current lease holder (ASSIGNED → RUNNING/RECOVERING/FAILED,
     RUNNING → VERIFYING/WAITING/RECOVERING/BLOCKED/FAILED, RECOVERING → QUEUED; never epoch, attempt count, budget or
     a result outside VERIFYING) and task writers (submit, cancel, retry only). Everything else: `42501`.
   - attempts: no runtime-role INSERT; `jinxed.lease_acquire()` (definer, worker/system only) checks ACTIVE + kill
     switch + `max_parallel` + a usable budget (tokens AND cost) and inserts the attempt with a DB-generated token.
     Non-holders may only close an attempt whose holder is already fenced; lease extensions are capped at 1 h.
   - history and events: `task_transitions`, `outbox`, `message_receipts` and the engine's `project_events` are
     written only by SECURITY DEFINER triggers from the actual row change (`tasks_history`, `delegations_history`,
     `agent_messages_history`, `budgets_history`); the runtime role has no INSERT on them, so history cannot be
     pre-inserted (the former 23505 jam) and events cannot be forged. Consumers additionally dead-letter an envelope
     whose type does not belong to the subject's stream (`TYPE_STREAM_MISMATCH`) and the task projection only applies
     an event that matches a canonical transition row.
   - quarantined_results: the caller's own identity and the task's true current token; agent_messages: sender =
     `principal:<caller>`, sent from the attempt the caller currently holds; updates only by the system or the
     recipient's lease holder (ACKNOWLEDGED).
4. **Tick resilience.** Each tick item runs in its own savepoint (`skipped` counter); expired leases are claimed with
   attempt and task together (`FOR UPDATE OF a, t SKIP LOCKED`), the verify/complete step uses `SKIP LOCKED`, and a
   concurrently changed task is left to the next tick. The scheduler relays a project's outbox even when its tick
   failed. QUEUED tasks whose budget can no longer fund an attempt fail `BUDGET_EXCEEDED` in the tick.
5. **Cost limit.** "Usable" = OPEN, tokens left, and cost left when the cost limit is positive (a cost limit of 0 means
   zero-cost calls only; the guarded reservation still refuses any cost). Used by acquire and the policy view.
6. **Inbox dedup** is keyed by (consumer, organization, project, message id).

## Amendments — review round 2 (migration 0013)

1. **An attempt lives only while its task runs (MAJOR 1).** A holder could move its task ASSIGNED → RECOVERING →
   QUEUED with its attempt still ACTIVE, keep extending it in 59-minute steps, and so make `lease_acquire` pick that
   task forever (23505 on `task_attempts_one_active` for every other agent); RUNNING → VERIFYING without finishing the
   attempt left an ACTIVE attempt on a COMPLETED task holding a `max_parallel` slot. Now:
   - the definer trigger `tasks_after_state` ends the ACTIVE attempt in the same statement whenever a task leaves
     ASSIGNED/RUNNING: VERIFYING/WAITING → SUCCEEDED (VERIFYING copies the result), CANCELLED → CANCELLED, TIMED_OUT →
     TIMED_OUT, epoch moved on → LOST, otherwise FAILED with the task's failure kind;
   - `task_attempts_guard`: outside the engine/system path an attempt cannot be written once its task is no longer
     ASSIGNED/RUNNING, an unfenced attempt cannot be ended by itself (it ends with its task transition), and the total
     lease lifetime is capped at attempt start + task `timeout_seconds` and the task deadline (on top of the 1 h
     per-extension cap);
   - the holder's RECOVERING → QUEUED edge exists only in the transaction that ended its attempt (the engine's failure
     report); after that the holder has no lease and no edge;
   - `lease_acquire` skips tasks that have an ACTIVE attempt and counts `max_parallel` over attempts of ASSIGNED/RUNNING
     tasks only; the tick ends ACTIVE attempts orphaned on non-running or fenced tasks as LOST (`orphanedAttempts`), and
     `scheduler_due_projects` reports such projects as due.
2. **Settlement from the trigger (MINOR 2).** Entering COMPLETED/CANCELLED/FAILED/TIMED_OUT settles the subtree from the
   same trigger, whoever made the change (a contributor's bare `UPDATE … state = 'CANCELLED'` no longer leaks children
   or budgets); CANCELLED and TIMED_OUT always bump the fencing epoch. `jinxed.task_settle()` stays as an idempotent
   engine entry point.
3. **Retry rules in the database (MINOR 3).** `tasks_guard` refuses FAILED/TIMED_OUT/BLOCKED → READY unless the failure
   kind is manually retryable (TRANSIENT, TIMEOUT, LEASE_LOST, DEPENDENCY_FAILED, INTERNAL or none), `attempt_count <=
max_retries`, the deadline has not passed and the failure kind is cleared — for every caller, not only the engine.
4. **Tick item failures are logged (MINOR 4).** A failed tick item is rolled back to its savepoint, counted in
   `skipped` and logged through the redacting `@jinxed/observability` logger as `task_engine.tick_item_failed` with the
   step, task id and error code (SQLSTATE or JinxedError code). Decision: no automatic dead-lettering of a task after N
   consecutive failures in WP-04. Such a task never blocks the rest of the tick or the relay; the repeated warning with
   the same task id is what operators alert on (runbook `task-recovery.md` §1). Automatic quarantine of poisoned tasks
   is part of the WP-12 alerting/DLQ work.

## G05 gate obligations (from review round 2, MINOR 5 and 7)

These stayed open in WP-04. **WP-05 closes all three (ADR-0020; status REVIEW until the independent G05 review):**
worker binding → `tests/security/worker-binding-db.test.ts` › "G05 #1" + `tests/security/worker-gateway.test.ts`;
NATS identities → `tests/security/nats-identities.test.ts` (real NATS, repository config); attempt limit →
`worker-binding-db.test.ts` › "G05 #3". Original wording:

- **Worker ↔ project binding (MINOR 5).** Any agent/service principal placed in a project scope can claim a lease via
  `jinxed.lease_acquire`. WP-05 must bind leases to authenticated worker sessions registered for the project, and test
  that a non-member agent is refused.
- **NATS identities (MINOR 7).** The control identity has no subject permissions, the runtime consumers still connect
  with it, and the dev consumer identity can pull from every consumer (`$JS.API.CONSUMER.MSG.NEXT.>`). WP-05 must
  move the runtime consumers to a restricted identity, limit pull rights to their own durable consumers (per stream),
  limit the control identity to the subjects it publishes, and test all three.
- **Holder self-requeue past the retry limit (review round 3).** A lease holder with direct DB access can still go
  ASSIGNED→RECOVERING→QUEUED in one transaction, bypassing failure classification; `lease_acquire` does not check
  `attempt_count` against `max_retries`, so the task can be re-queued past its retry limit (burns only its own budget,
  does not block other tasks). WP-05 must check the attempt limit in `lease_acquire` or remove the holder edge, with a test.
