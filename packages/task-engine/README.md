# @jinxed/task-engine

WP-04 durable task engine (status: see `docs/implementation-status.md`; design: ADR-0019).

- `engine.ts` — `TaskEngine`: create/submit, DAG dependencies, delegation (depth/subtask/capability/budget quotas),
  cancel (cascade + fencing), retry (taxonomy + limit), lease acquire/heartbeat/start, result reports (stale holders
  are quarantined), deterministic acceptance check, completion, and `tick()` reconciliation for the scheduler.
- `tasks.ts` — guarded transitions (optimistic version + DB trigger + transition table), history, events, audit.
- `lease.ts` — lease/fencing check used by the engine and the action broker (`BUDGET_LEASE` policy stage).
- `budget.ts` — project/task budgets; reservations, commits and releases are accounted by DB definer triggers
  (hard limit, `JX402` → `BUDGET_EXCEEDED`, fail closed).
- `events.ts` — transactional outbox + SSE feed rows (same transaction as the state change).
- `messages.ts` — task-scoped agent messages (TTL, classification, idempotent sends, receipts).

All functions take an `EngineScope` (one scoped transaction from `withScope`); RLS applies to every query.
