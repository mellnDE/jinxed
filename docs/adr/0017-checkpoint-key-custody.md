# ADR-0017 — Audit checkpoint key custody (development) and production requirement

- Status: Accepted (production custody open, operator decision) · Date: 2026-12-02 · Spec refs: §8.4, §17, §21;
  ADR-0009

## Context

The audit store (migration 0007, `@jinxed/audit`) is an append-only, per-stream hash chain. A chain alone does not
detect a full recomputation or a truncated tail by an insider with database superuser rights; signed checkpoints held
outside the database do.

## Decision

1. `pnpm audit:checkpoint` signs `{stream, sequence, headHash, keyId, createdAt}` per stream with **Ed25519** and
   writes it write-once (`putIfAbsent`) to the separate audit bucket (`checkpoints/<scope>/…`) plus an index row.
   `pnpm audit:verify` recomputes every chain and checks every checkpoint signature and anchor; exit 1 on any issue.
2. **Dev/test custody only:** `loadOrCreateDevSigner` generates a key in a git-ignored directory
   (`.data/audit-keys`, dir mode 0700, private key 0600). The private key is never logged, never stored in the DB or
   the bucket; the verifier needs only public keys (`*.pub.pem`).
3. **Production fails closed:** with `JINXED_PROFILE=production` the dev signer refuses to start. Production needs an
   operator-provided KMS/HSM signer and a WORM (Object Lock) sink — both are production blockers (spec §21, ADR-0002:
   SeaweedFS has no Object Lock).

## Consequences

- In development the signing key and the database live on the same host; checkpoints then detect tampering by anyone
  without access to the key directory, not by a full host compromise. This limit is accepted for dev only.
- Key rotation: the verifier accepts any key in the key directory by `keyId`; a rotation runbook is WP-12.
