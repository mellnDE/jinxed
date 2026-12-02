# ADR-0010 — Protected actions and paths

- Status: Accepted · Date: 2026-12-02 · Spec refs: §8.3, §9.2, §11, §12

Hard-deny (never overridable, any preset): direct protected-branch bypass, policy self-modification by agents,
disabling audit, raising own permissions. Protected operations (always external/operator approval, never
autonomous merge/deploy, also in YOLO): changes to policy engine, autonomy, IAM, secret broker, context/artifact
isolation, worker/sandbox security, verification, audit, CI/release gates, protected tests, deployment credentials.
Protected path globs (repo-configurable, defaults): `.github/workflows/**`, `**/policy*/**`, `packages/{policy-engine,
autonomy-manager,authz,identity,secret-broker,audit,verification,action-broker}/**`, `tests/security/**`,
`tests/adversarial/**`, `packages/persistence/migrations/**`, `packages/contracts/schemas/**` (incl.
`MANIFEST.sha256`), `tests/contracts/fixtures/**`, `scripts/ci-check.mjs`, `scripts/secret-scan.mjs`,
`.secret-scan-history-allow`, `.dependency-cruiser.cjs`. Unknown action → DENY.
