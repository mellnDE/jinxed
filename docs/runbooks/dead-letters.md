# Runbook — dead letters (DLQ) (WP-04)

`jinxed.dead_letters` is the canonical DLQ (RLS-scoped per project; written by the system principal only).

| `source`   | `reason`           | Meaning                                                                          |
| ---------- | ------------------ | -------------------------------------------------------------------------------- |
| `relay`    | `PUBLISH_FAILED`   | outbox row could not be published `maxAttempts` times; row status `DEAD`         |
| `consumer` | `HANDLER_FAILED`   | effect failed `maxDeliver` times (nak with backoff before); message terminated   |
| `consumer` | `INVALID_ENVELOPE` | payload is not a valid v1 `EventEnvelope` — never processed                      |
| `consumer` | `SCOPE_MISMATCH`   | envelope org/project ≠ subject, or eventId ≠ `Nats-Msg-Id` — treat as suspicious |

## Triage

```sql
SELECT id, source, consumer, reason, message_id, deliveries, created_at FROM jinxed.dead_letters
WHERE project_id = $1 AND resolved_at IS NULL ORDER BY created_at;
```

- `INVALID_ENVELOPE` / `SCOPE_MISMATCH`: only credentialed control-plane clients can publish. Treat as a security
  event (possible credential misuse or a bug); do NOT replay. Keep the row (envelope digest only, no payload copy).
- `HANDLER_FAILED`: fix the handler bug first. Effects are idempotent via the inbox, so republishing the source
  outbox row after the fix is safe.
- `PUBLISH_FAILED`: check NATS availability/credentials (`pnpm infra:up`, scheduler logs `outbox.publish_failed`).

## Requeue a DEAD outbox row (project owner/admin)

`OutboxRelay.requeueDead(pool, { principalId, organizationId, projectId }, outboxId)` runs under the operator's own
scope; RLS allows it only for project owners/admins and only for DEAD rows. It resets the row to PENDING (attempts 0)
and resolves the dead letter (`resolved_by` = operator). The next scheduler tick publishes it; consumers de-duplicate.
Covered by `tests/integration/bus.test.ts` › "a publish failure backs off …" (viewer refused, owner succeeds).

A human-facing API/CLI for DLQ triage is not built yet (WP-09/WP-12).
