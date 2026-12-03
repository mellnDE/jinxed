# ADR-0016 — Policy rule language v1 and the governance (four-eyes) path

- Status: Accepted · Date: 2026-12-02 · Spec refs: §8.3, §12, §13; ADR-0010 (hard-denies)

## Decision

1. **Rules are data, not code.** A policy document (`packages/policy-engine/src/rules.ts`) is strictly validated JSON
   (TypeBox, `additionalProperties: false`; anything invalid fails the whole binding closed). A rule has `id`, `effect`
   (`ALLOW` | `DENY` | `REQUIRE_APPROVAL`), `actions` (exact, `prefix.*` or `*`), a `reasonCode`, optional
   `obligations` and optional `when` conditions (`riskAtLeast`, `classificationAtLeast`, `principalKinds`,
   `resourcePrefix`). No expressions, no regexes, no code execution.
2. **Levels and precedence.** Documents bind at `org`, `workspace`, `project`, `repo`, `task`, `action` levels and are
   immutable once stored (`jinxed.policies`, migration 0008); bindings carry a revision. Effect precedence is
   `DENY > REQUIRE_APPROVAL > ALLOW` across all levels; a lower level can tighten but never loosen. Default is DENY.
3. **Deterministic check path (§8.3)** in fixed order: AUTHN → SCOPE_MEMBERSHIP → HARD_DENY (ADR-0010, immutable, not
   overridable by any rule) → RULES → ROLE_CAPABILITY → CLASSIFICATION_REGION → BUDGET_LEASE → RISK → OBLIGATIONS.
   The decision carries `policyRevision` (hash over engine version + bound documents + autonomy revision + kill
   switch), which approvals bind to.
4. **Autonomy presets (§12)** are a matrix over action categories (`@jinxed/autonomy-manager`). New projects start in
   Supervised with external actions disabled; `autonomous`/`yolo` are defined but refused (UNSUPPORTED) until G13.
5. **Governance path.** Human control-plane changes (policy bindings, raising autonomy, external action scope) do not
   go through the preset matrix — otherwise a project in Observe could never be reconfigured. Instead
   (`ActionBroker.submitGovernance`): only human principals; agents/services get
   `HARD_DENY_POLICY_SELF_MODIFICATION`. **Tightening** (lower preset, removing scope, adding DENY) applies directly.
   **Loosening** (`isLoosening`) requires a second human: obligation `EXTERNAL_APPROVAL`, approver must be project
   owner/admin and never the requester (DB-enforced in `approval_decide`). The approval is bound to payload hash,
   resource version and the current policy revision; the idempotency key is deterministic
   (`autonomy.modify:<project>:<nextRevision>`). Kill-switch engage/release and governance changes take the project
   kill-switch advisory lock exclusively; the broker takes it shared before its re-check.

6. **Approval binding (review round 1, migration 0010).** An approval binds principal, project, action, resource +
   version, payload hash, policy revision, expiry **and** the effective risk, classification, obligations and the
   approver role those obligations require. Consumption refuses a higher risk or classification, obligations that are
   not a subset of the approved ones, and an approver who no longer holds the required role.
7. **Canonical resource ids (review round 1).** Resource ids are `/`-separated segments without empty, `.` or `..`
   segments and without `%` or `\`; the engine denies anything else (`RESOURCE_ID_NOT_CANONICAL`). Repo bindings, rule
   `resourcePrefix` and external scope targets match segment-wise; non-canonical targets fail closed.

## Consequences

- A single compromised owner account cannot loosen autonomy alone; it can still tighten (fail-safe direction).
- Budget and lease stages report `unavailable` until WP-04/WP-05 (the stage exists; it never allows by default).
  **Update (WP-04, ADR-0019):** the broker and policy simulation now load the real budget state and lease check
  (`within`/`exceeded`, `valid`/`stale`/`missing`); `unavailable` remains only when the lookup itself fails.
- Workspace-level documents have no API yet (no workspace memberships, ADR-0015).
