# ADR-0012 — API and schema versioning

- Status: Accepted · Date: 2026-12-02 · Spec ref: §15

- REST under `/api/v1`; breaking changes → `/api/v2`. OpenAPI generated from route schemas.
- Contracts are TypeBox schemas exported as JSON Schema to `packages/contracts/schemas/v1/` (`pnpm contracts:export`).
  `tests/contracts/contracts-v1.test.ts` fails if source and committed schemas diverge → every contract change is an
  explicit, reviewable diff. Freeze enforcement: `schemas/v1/MANIFEST.sha256` (protected, ADR-0010, regenerated only by
  `pnpm contracts:manifest`) and golden fixtures in `tests/contracts/fixtures/v1/` that must keep validating; v1 changes
  must be additive, breaking changes go to `schemas/v2/`.
- Agents submit `AgentMessageDraft` (no identity/tenancy/session fields); the gateway builds `AgentMessage` from the
  authenticated session. Payloads are bounded (`MAX_MESSAGE_PAYLOAD_BYTES` = 64 KiB, events 32 KiB).
- Deviation: `ActionRequest.taskId/attemptId` are nullable for project-level actions without a task (activate, kill
  switch); task-bound actions must set them (policy engine rejects null where the action type requires a task).
- Events: additive versioning via `schemaVersion`; consumers ignore unknown optional fields; removal requires a new
  version. Agent Message Contract `schemaVersion: 1`.
- Mutations require `Idempotency-Key`; updates require `If-Match` (resource version); typed error codes (§15).
