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
- times out tasks past `deadline_at` (TIMED_OUT, holder fenced);
- promotes READY → QUEUED when dependencies are complete; blocks dependents of failed tasks;
- runs the deterministic acceptance check and completion;
- expires undelivered messages; relays the project's PENDING outbox rows.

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

## 4. Stop everything in a project

Engage the kill switch (`POST /api/v1/projects/{id}/kill-switch`, `If-Match` = current revision): no new leases,
every non-read action denied. Pausing the project also stops lease acquisition (project must be ACTIVE).

## Do not

- Do not UPDATE `tasks.state`, budget counters or `task_attempts` by hand: triggers refuse illegal edges, and manual
  edits bypass audit. Use the API (cancel/retry) or let the scheduler reconcile.
- Do not purge the JetStream stream to "fix" duplicates; the inbox makes duplicates harmless.
