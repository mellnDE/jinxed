# @jinxed/communication

WP-04 event bus (NATS JetStream) for the control plane (status: see `docs/implementation-status.md`; ADR-0004,
ADR-0019).

- `bus.ts` — connection (credentials required), stream/consumer topology, subject scoping
  `<prefix>.<org>.<project>.<stream>`.
- `relay.ts` — `OutboxRelay`: publishes committed outbox rows with `Nats-Msg-Id` = outbox id; backoff; DEAD +
  dead letter after `maxAttempts`; `requeueDead` for the DLQ runbook.
- `consumer.ts` — `InboxConsumer`: envelope + scope validation, inbox dedupe and effect in one transaction, ack after
  commit, nak with backoff, dead letter after `maxDeliver`.
- `handlers.ts` — consumer effects (task read model, message delivery).
- `scheduler.ts` — `SchedulerLoop`: due-project discovery + per-project tick and relay (used by `apps/scheduler`).

Workers and agents never connect to NATS (WP-05 worker protocol goes through the control plane).
