# ADR-0009 — Audit integrity anchor

- Status: Accepted — **target design; not implemented yet (WP-03)**. Production WORM sink is an open operator decision · Date: 2026-12-02 · Spec ref: §8.4

- `audit_events` is append-only for the runtime role (INSERT/SELECT only; UPDATE/DELETE revoked and blocked by
  trigger). Per stream: `sequence`, `prev_hash`, `event_hash = SHA-256(canonical JSON of event without hash)`.
- Canonicalization: JSON with recursively sorted keys, UTF-8, no insignificant whitespace.
- Periodic checkpoints `{stream, sequence, head_hash}` are signed (Ed25519, key id) by a signer port and written to a
  separate object-storage bucket. Dev uses a locally generated test key — **not** an independent key custody.
- `pnpm audit:verify` recomputes chains and checks checkpoints; also run after restore.
- A hash chain alone does not protect against a privileged admin replacing the full history; external WORM +
  independent key custody are required for production (blocker, ADR-0002 deviation 1).
