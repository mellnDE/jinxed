# ADR-0001 — Native jinxed core; AX only as optional adapter

- Status: Accepted (adopts spec §2 ADR-001) · Date: 2026-12-02
- Validation (re-checked in WP-01, see `docs/integrations/protocols.md`, AX v0.9.0 @ `b5b11ff8`): Go broker,
  private Unix socket, SQLite WAL, names scoped to the OS user across repositories, MIT — confirmed from source.
  Corrections: AX does not support Gemini CLI; AX's own README marks live exchanges on Linux as unverified.
- Validation: documentary only. AX was **not** installed, load tested or code-audited. Source refs are
  re-checked in WP-01 (`docs/integrations/protocols.md`).

## Decision

jinxed implements its own control plane, agent lifecycle, message contract, task engine, policy engine
and verification engine on proven infrastructure (PostgreSQL, NATS JetStream, S3-compatible storage).
AX (summationai/agent-exchange) is an optional, per-project/trust-domain isolated bridge adapter (P2,
WP-14). No core module imports or depends on AX. No AX broker is a source of truth.

## Consequences

- Contracts (`packages/contracts`) are versioned JSON Schema + TypeScript; harness adapters talk to
  documented harness APIs directly.
- An AX bridge must authorize every message, never widen native permissions, and stays disabled for roles
  where blindness/tool policy cannot be guaranteed. Core tests run with every bridge disabled (T-027).

## Rejected alternatives

AX as mandatory foundation; AX fork as core; a custom low-level transport/LLM harness for all vendors.
