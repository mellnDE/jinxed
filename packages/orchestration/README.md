# @jinxed/orchestration

WP-07 project orchestration (status: see `docs/implementation-status.md`; design: ADR-0021; schema: migration 0016).

- `plan.ts` — strict PlanProposal parsing and deterministic plan validation (DAG, depth, subtask/plan-size quotas,
  budget, capability inheritance, tool actions ⊆ capabilities, policy-engine check as the agent; reason codes only).
- `allocation.ts` — dynamic allocation of routed roles (assignment modes, capabilities, trust, residency, reviewer
  model-family independence, instance quotas, DEDICATED exclusivity).
- `service.ts` — `OrchestrationService`: request creation (Primary instance + session), proposal → plan row,
  blind Co-review task, DB-bound verdict (approve / veto / escalate), materialisation through the task engine,
  questions/answers, crash-safe reconciliation (`tickProject`).
- `supervisor.ts` — `GlobalSupervisor` (metadata-only overview, due projects) and `OrchestrationLoop` (scheduler).

The Primary never issues commands: its output is an untrusted proposal; tasks are created only by the task engine.
