# Runbook — task engine crash / restart recovery (WP-04)

Scope: scheduler, relay or consumer process died; worker (lease holder) lost; tasks look stuck. Canonical state is
PostgreSQL (ADR-0004); NATS is transport only. Every recovery step below is idempotent and safe to repeat.

## 1. Restart the scheduler

```sh
pnpm --filter @jinxed/scheduler build && pnpm --filter @jinxed/scheduler start   # or restart the deployed process
```

On start it connects to NATS (fails fast without credentials), ensures the stream and durable consumers, then ticks
every `JINXED_SCHEDULER_TICK_MS` (default 1000 ms). Each tick, per due project (own RLS scope):

- expires leases past `lease_expires_at` (attempt LOST, epoch bumped, task retried or failed per taxonomy);
- times out tasks past `deadline_at` (TIMED_OUT, holder fenced; the subtree is settled and its budget closed);
- fails QUEUED tasks whose budget can no longer fund an attempt (`BUDGET_EXCEEDED`);
- promotes READY → QUEUED when dependencies are complete; blocks dependents of failed tasks;
- runs the deterministic acceptance check and completion;
- expires undelivered messages; relays the project's PENDING outbox rows — even when the project's tick failed.

Each tick item runs in its own savepoint: a task whose step keeps failing is counted in `skipped` (scheduler log
`scheduler.tick`) and left for the next tick; it never blocks the other tasks or the relay. Find it with the query
in §2 (`skipped` > 0 on every tick for the same project) and inspect that task's latest error in the scheduler log:
each failed item is logged as `task_engine.tick_item_failed` with `projectId`, `step`, `taskId` and `code` (redacted
message). The same `taskId` on every tick means a poisoned task. It is not dead-lettered automatically; fix the cause or
cancel the task (cancelling settles its subtree).

The tick also ends ACTIVE attempts whose task no longer runs or was fenced (`orphanedAttempts`, attempt LOST).

Nothing else is needed after a crash: rows committed before the crash are relayed by the next tick; messages
redelivered by JetStream are de-duplicated by `jinxed.inbox_dedup` (proven by `tests/chaos/crash-recovery.test.ts`).

## 2. Check for stuck work (read-only, admin connection)

```sql
-- outbox backlog per project
SELECT project_id, status, count(*), min(next_attempt_at) FROM jinxed.outbox
WHERE status <> 'PUBLISHED' GROUP BY 1, 2 ORDER BY 1;
-- active leases already expired (should be picked up by the next tick)
SELECT task_id, holder_id, fencing_token, lease_expires_at FROM jinxed.task_attempts
WHERE status = 'ACTIVE' AND lease_expires_at < now();
-- tasks waiting for retry backoff
SELECT id, state, attempt_count, next_eligible_at FROM jinxed.tasks WHERE state = 'QUEUED' AND next_eligible_at > now();
```

## 3. Worker / lease holder lost

No action: the lease expires after its TTL, the next tick marks the attempt LOST and the task re-enters the queue
(LEASE_LOST is auto-retryable within `max_retries`). The old holder's token is stale for every later write; a late
result is quarantined (`jinxed.quarantined_results`), never applied. To stop a task immediately instead, cancel it
(`POST /api/v1/projects/{id}/tasks/{taskId}/cancel` with `If-Match`) — the epoch bump fences the holder at once.

## 3b. Budgets after settlement

A settled task (COMPLETED/CANCELLED/FAILED/TIMED_OUT) has its subtree cancelled and its budget CLOSED, and the parent
was charged exactly what was consumed (ADR-0019 amendments). A manual retry of a FAILED/TIMED_OUT task re-funds a
fresh budget from the same parent; `402 BUDGET_EXCEEDED` means the parent (project) budget cannot cover it — raise
the project limit (owner/admin) or create a smaller task.

```sql
-- must always be empty (DB invariants): open reservations or open child budgets under a closed budget
SELECT r.id FROM jinxed.budget_reservations r JOIN jinxed.budgets b ON b.id = r.budget_id
WHERE r.status = 'RESERVED' AND b.status = 'CLOSED';
SELECT c.id FROM jinxed.budgets c JOIN jinxed.budgets p ON p.id = c.parent_budget_id
WHERE c.status <> 'CLOSED' AND p.status = 'CLOSED';
```

## 4. Stop everything in a project

Engage the kill switch (`POST /api/v1/projects/{id}/kill-switch`, `If-Match` = current revision): no new leases,
every non-read action denied. Pausing the project also stops lease acquisition (project must be ACTIVE).

## Do not

- Do not UPDATE `tasks.state`, budget counters or `task_attempts` by hand: triggers refuse illegal edges, and manual
  edits bypass audit. Use the API (cancel/retry) or let the scheduler reconcile.
- Do not purge the JetStream stream to "fix" duplicates; the inbox makes duplicates harmless.
