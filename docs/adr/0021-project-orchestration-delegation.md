# ADR-0021 — Project orchestration: Primary/Co instances, validated plans, Co review, delegation

- Status: Accepted (WP-07, REVIEW; amended by review round 1, migration 0017) · Date: 2026-12-04 · Spec refs: §3, §5, §7, §8.4, §18 WP-07 (G07)
- Related: ADR-0013 (independent review), ADR-0016 (policy engine), ADR-0018 (zones), ADR-0019 (task engine, budgets),
  ADR-0020 (worker runtime, FakeHarness), ADR-0026 (Track M2.5)

> **Update (ADR-0026 / Track M2.5, migrations 0032–0036):** Removes the WP-07 `fake`-only restriction on
> `agent_definitions` and `(co-)orchestration`. Primary and Co-Orchestrator bindings now work across Cloud APIs
> (`ModelApiHarness`), local Ollama/vLLM, all 6 native CLI adapters (`operator_cli_session` subscriptions in
> non-production with `operatorTermsAck`, or `api_key`), and interactive `@jinxed/mcp-bridge`, using
> `operator_attested` (when `projects.allow_operator_attested = true`) or `validated` capability status, while
> preserving distinct-principal / cross-family independence and DB-bound Co vetoes.

## Context

WP-02 stored per-project orchestration profiles (Primary/Co harness, model family, roles, assignments) but nothing
ran them. G07 requires per-project Primary and Co-orchestrator instances with separate identities and sessions, a
Primary whose output is untrusted data turned into work only through the task engine, a Co with veto/escalation that
the Primary cannot override, dynamic allocation with budget/depth limits, question/answer events, a Global Supervisor
that sees metadata only, and recovery from the database after a crash.

## Decision

1. **Registry and instances (migration 0016).** `agent_definitions` (org-scoped; harness `fake` only, labelled fake,
   `capability_status` must be `fake` for it) and `agent_instances`. Every instance gets its OWN principal
   (`users.kind = agent`, issuer `jinxed:agent-instance`); at most one ACTIVE Primary and one ACTIVE Co per project
   (partial unique index). A shared template (SHARED_TEMPLATE assignment of one definition to several projects) still
   creates one instance, principal and session per project. DEDICATED definitions are exclusive to one project in any
   mode (checked in the definers `orchestration_instances_ensure` / `agent_instance_allocate`). Instances bind the
   profile revision they were created from; a profile change retires and recreates them.
2. **Requests and sessions.** `POST /projects/{id}/orchestration/requests` (writers, Idempotency-Key) creates the root
   request task `R` (A_EXECUTION, `orchestration_role = primary_orchestrator`, bound to the Primary instance and the
   profile revision) and an `agent_sessions` row. Worker leases run the Primary through the normal WP-05 worker path;
   the brief carries `role` and, after questions, the human `answers` (additive protocol fields).
3. **The Primary's output is data.** The worker reports `output.proposal` (only allowed on orchestration tasks; any
   other task → 400 `PROPOSAL_NOT_ORCHESTRATION_TASK`, audited). The orchestration service parses it against the
   frozen-additive v1 `PlanProposal` contract (strict schema, 16 KiB cap; no command/shell field, no co-approval field,
   no orchestrator roles, no project ids) and validates it deterministically: unique keys, known parents/dependencies,
   no cycles, no dependency on an ancestor, step/subtask/depth limits from the profile, child budgets ≤ the parent's
   remaining budget (nested reservation), capabilities ⊆ the request's, tool actions ⊆ the step's capabilities, every
   tool action through the policy engine as the Primary instance's principal (throw → DENY), governance/protected/
   unknown actions refused (`FORBIDDEN_TOOL_ACTION`) and resource ids naming another project refused
   (`CROSS_PROJECT_TARGET`). A failing proposal is `REJECTED` with reason codes, audited as DENY, and `R` goes back for
   rework; the second rejection (or a fourth planning round) fails `R` (`VERIFICATION_FAILED`).
4. **Co review binds the exact plan.** A valid plan is stored `UNDER_REVIEW` with its canonical SHA-256 hash and a Co
   review task (B_BLIND root, `verification_subject_id = R`) bound to the Co instance and its own session. Zone
   exclusivity (0014) means the worker principal that planned `R` can never lease the review. The Co reports a
   `CoReviewVerdict` for `(planId, planHash)`; a mismatch or invalid verdict fails the Co task and ESCALATES the plan
   (`CO_VERDICT_HASH_MISMATCH` …), it never approves. A valid verdict is recorded in `plan_reviews` by the
   system only; the `plan_reviews_bind` trigger re-checks status, hash, Co task/instance/session, a SUCCEEDED Co
   attempt and that the reviewer never held an attempt of `R`. `UNDER_REVIEW → APPROVED/VETOED` is only possible with
   that bound review row (DB guard); nobody can decide a plan under review. VETO → `R` BLOCKED (`POLICY_DENIED`).
   ESCALATE (or Co failure) → `ESCALATED`, decided only by a human project owner/admin via
   `POST …/plans/{planId}/decision` (If-Match; definer `orchestration_plan_decide`, `decided_by = caller`).
5. **Materialisation only through the task engine.** An APPROVED plan is re-validated, each step allocated
   (`agent_instance_allocate`: definition ACTIVE, family/trust/residency/capabilities from the allocation policy,
   quota, DEDICATED exclusivity, reviewer independence) and created with `TaskEngine.delegate` in topological order
   (depth checks, child budget reservation, dependency ids) in the same transaction that marks the plan MATERIALIZED
   and accepts `R`. Plan/co tasks and orchestration columns are writable by the system principal only and immutable
   afterwards (triggers + column grants).
6. **Questions.** A `questions` proposal moves the plan to NEEDS_INPUT with `orchestration_questions`; members with
   write access answer (If-Match); when all are answered `R` is re-queued and the next brief contains the answers.
   Feed events (`orchestration.*`, `session.started`) are written by definer triggers only; the runtime role can no
   longer insert them (`project_events_insert` policy replaced).
7. **Global Supervisor and loop.** `GlobalSupervisor` reads only `supervisor_project_overview()` /
   `orchestration_due_projects()` (system-only definers: ids, lifecycle, kill switch, counts — no names, goals, plans
   or messages) and runs each project's tick in that project's own scope. `OrchestrationLoop` (scheduler process)
   keeps no state: every tick re-derives the work from committed rows (`FOR UPDATE SKIP LOCKED`, savepoint per item),
   so a crash at any point resumes from the last commit (chaos-tested with SIGKILL).

## Known gaps (accepted for WP-07, open for later WPs)

1. Orchestration events reach the project feed (SSE) and the audit chain, not the NATS outbox (WP-12 may add them).
2. Leases are not routed to the allocated instance: any worker enrolled in the project can lease a materialised
   step (the instance/definition is recorded on the task); only the FakeHarness exists (real harnesses WP-06). The
   instance principal is used for policy evaluation and identity, but the harness runs under the worker's session.
3. Co review needs an enrolled worker principal that never held a planning attempt of the request (zone
   exclusivity): at least two workers per project, and one more than the number of distinct workers that planned
   the request when it was re-planned (questions/rework). Otherwise the plan stays UNDER_REVIEW until `R`'s deadline
   (tested: the single worker never gets the review).
4. `capability_status` is `fake` (FakeHarness) or `unverified` (anything else); there is no `tested` status and no
   capability test harness before WP-06. Rule (round 1): an `unverified` definition only serves steps without
   requested capabilities, classified public/internal and of risk class low (CAPABILITY_UNVERIFIED otherwise); the
   DB-side instance creation does not re-check this rule (it does not know the step) — the allocator is the gate.
5. No human-facing global overview endpoint; the supervisor overview is system-only.
6. (corrected in round 1) A profile revision change while a request is in flight is never "approved through": any
   open plan of the outdated revision (UNDER_REVIEW, ESCALATED, APPROVED, NEEDS_INPUT) is CANCELLED by the next tick,
   its Co task cancelled and the request FAILED with `PROFILE_REVISION_CHANGED`; the DB refuses to bind a Co verdict
   or to move a plan to APPROVED/MATERIALIZED unless its revision is the current valid one and the Co instance is
   ACTIVE on it (migration 0017). The request must be re-submitted; it is not re-planned automatically, because the
   request task is bound to the Primary instance of its revision.
7. An ESCALATED request can still time out at its deadline before a human decides (the sweep then cancels the plan).
8. (corrected in round 1) Instance quota and DEDICATED exclusivity are enforced on INSERT by the
   `agent_instances_guard` trigger (per-definition advisory lock, counts after the lock) plus the exclusion
   constraint `agent_instances_dedicated_one_project` (btree_gist; DEDICATED-vs-DEDICATED across projects, a
   DEDICATED definition may still serve several roles of one project). Tested with two concurrent transactions
   (`tests/security/orchestration-review-fixes-db.test.ts`). The quota is a count, not a reservation: a RETIRED
   instance frees its slot.
9. (round 1) The cross-project check of resource ids is a plan-validation heuristic: `project:`/`org:` prefixes and
   every UUID must belong to the own project/org (UUIDs resolved against tasks, attempts, artifacts, artifact
   versions, contexts and plans of the project). Resource ids are canonical identifiers (no percent-encoding); ids
   without a UUID or scope prefix (e.g. `repo:main`) are not attributable here. The Action Broker (lease, grants,
   RLS) remains the authority at execution time.
10. (round 1) Waiting requests are excluded from the work selection; fairness is per project (round robin by last
    tick) and per request (least recently processed first). A failing reconciliation backs off exponentially
    (5 s · 2^(n-1), max 5 min) and fails the request after 5 consecutive failures (`INTERNAL`,
    `ORCHESTRATION_ITEM_FAILED`, audited). The work state lives in `orchestration_work` (system-only RLS).

## Round 1 amendments (review CHANGES_REQUIRED → fixed)

- Effective classification / risk class = max(request, parent step, step, action) for allocation (trust floor),
  the policy check and the persisted child; the task engine additionally never lowers a delegated child's risk class.
- Task guard: only the Primary request may be created outside the system path; its profile revision must equal its
  instance's; routed roles exist only as plan steps.
- `orchestration_instances_ensure` cross-checks the binding harness with the assigned definition's harness and
  replaces an orchestrator instance whose definition was RETIRED; definitions are retired through
  `agent_definition_retire` (org owner/admin, If-Match, audited `organization.agents.retire`).

## Accepted gaps — review round 2 (APPROVE; MINOR, not G07 blockers)

- The cross-project UUID check matches only dashed UUIDs: a dashless UUID of another project (e.g.
  `repo:<32 hex>/main`) passes plan validation. Harmless while the Action Broker never resolves dashless ids; the
  broker stays the authority. Tighten in WP-10 (Git lifecycle) together with resource-id canonicalisation.
- `#materialize` takes per-definition locks in plan order while `orchestration_instances_ensure` sorts them; two
  projects' ticks could deadlock. Postgres detects it and the item is retried with backoff (bounded). Sort definitions
  before allocating (WP-12 hardening).
- The "every UUID must be local" rule only knows tasks, attempts, artifacts, artifact versions, contexts and plans;
  plans naming other own-project entities (repos, messages, workers) by UUID are refused (fail-closed).
- `CAPABILITY_UNVERIFIED` is enforced by the allocator only, and Primary/Co bindings to unverified definitions are not
  gated → revisit in WP-06 when real harness capabilities exist. **Closed by WP-06** (ADR-0022, migration 0018: DB
  gates on instances, tasks and leases).

## Consequences

Agent output never becomes a command: only a validated, policy-checked, Co-approved plan becomes tasks, and only via
the task engine. The Primary cannot approve itself (no approval field, separate review task/zone, DB-bound verdict),
cannot override a Co veto or the policy engine, and cannot reach other projects.
