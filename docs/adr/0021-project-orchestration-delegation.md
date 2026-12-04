# ADR-0021 — Project orchestration: Primary/Co instances, validated plans, Co review, delegation

- Status: Accepted (WP-07, REVIEW) · Date: 2026-12-04 · Spec refs: §3, §5, §7, §8.4, §18 WP-07 (G07)
- Related: ADR-0013 (independent review), ADR-0016 (policy engine), ADR-0018 (zones), ADR-0019 (task engine, budgets),
  ADR-0020 (worker runtime, FakeHarness)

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
3. Co review needs at least two enrolled workers per project (zone exclusivity); with one, the plan stays
   UNDER_REVIEW until `R`'s deadline times it out (tested: the single worker never gets the review).
4. `capability_status` is always `fake`; no capability test harness (WP-06).
5. No human-facing global overview endpoint; the supervisor overview is system-only.
6. A profile revision change while a request is in flight rejects the proposal (`PROFILE_REVISION_CHANGED`); the
   request must be re-submitted.
7. An ESCALATED request can still time out at its deadline before a human decides.
8. The DB-side quota/DEDICATED re-checks in `agent_instance_allocate` are covered by unit tests of the allocator and
   the security test's role checks, not by a dedicated concurrent negative test.

## Consequences

Agent output never becomes a command: only a validated, policy-checked, Co-approved plan becomes tasks, and only via
the task engine. The Primary cannot approve itself (no approval field, separate review task/zone, DB-bound verdict),
cannot override a Co veto or the policy engine, and cannot reach other projects.
