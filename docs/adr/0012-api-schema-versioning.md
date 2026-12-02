# ADR-0012 — API and schema versioning

- Status: Accepted · Date: 2026-12-02 · Spec ref: §15

- REST under `/api/v1`; breaking changes → `/api/v2`. OpenAPI generated from route schemas.
- Contracts are TypeBox schemas exported as JSON Schema to `packages/contracts/schemas/v1/` (`pnpm contracts:export`).
  `tests/contracts/contracts-v1.test.ts` fails if source and committed schemas diverge → every contract change is an
  explicit, reviewable diff ("contract freeze v1").
- Events: additive versioning via `schemaVersion`; consumers ignore unknown optional fields; removal requires a new
  version. Agent Message Contract `schemaVersion: 1`.
- Mutations require `Idempotency-Key`; updates require `If-Match` (resource version); typed error codes (§15).
