# ADR-0004 — Event consistency: PostgreSQL canonical + transactional outbox/inbox + NATS JetStream

- Status: Accepted · Date: 2026-12-02 · Spec refs: §3, §6.3, §7, §14

## Decision

- PostgreSQL is the only canonical workflow state. NATS JetStream is transport and replay, never the sole state.
- Every state change that must be published writes an `outbox` row **in the same DB transaction**. A relay
  (scheduler process) publishes outbox rows to JetStream with `Nats-Msg-Id = outbox.id` (JetStream duplicate
  window dedup) and marks them published. A crash after commit but before publish is recovered by re-relaying
  unpublished rows (T-007).
- Consumers record processed message ids in `inbox_dedup` (unique `(consumer, message_id)`) in the same
  transaction as their effect → duplicate delivery has no double effect.
- Semantics: at-least-once delivery + idempotent effects. **No exactly-once claim.**
- Subjects: `jinxed.<orgId>.<projectId>.<stream>`; only control-plane services hold broker credentials. Agents
  and workers never receive broker credentials; their messages go through the authenticated gateway, which sets
  identity fields from the auth context (spec §6.3).
- External, non-idempotent provider actions use the Action Broker's idempotency key + reconciliation (query
  provider state after ambiguous timeouts before any retry).

## Alternatives

Broker-only state (rejected: replay ≠ source of truth); DB polling only (kept as fallback/reconciliation).
