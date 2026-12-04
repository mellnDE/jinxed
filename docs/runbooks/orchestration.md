# Runbook — project orchestration (WP-07)

Design: ADR-0021. The orchestration loop runs inside the scheduler process (`apps/scheduler`, same tick interval);
it has no in-memory state, so restarting the scheduler is always safe.

## Inspect a request

- `GET /api/v1/projects/{id}/orchestration/plans?requestTaskId={taskId}` — rounds, status, reason codes.
- `GET /api/v1/projects/{id}/orchestration/questions` — open questions; `GET …/orchestration/instances` — the
  project's Primary/Co and executor instances.
- Plan status: `UNDER_REVIEW` (waiting for the Co review task), `NEEDS_INPUT` (questions), `ESCALATED` (human
  decision), `REJECTED` (validation reason codes), `VETOED` (request BLOCKED), `MATERIALIZED` (steps created).

## Common situations

| Symptom                                                                                                               | Cause / action                                                                                                                                                                                                           |
| --------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Plan stays `UNDER_REVIEW`, Co task `QUEUED`                                                                           | Only one worker is enrolled: the planner cannot review (zone exclusivity). Enroll a second worker for the project.                                                                                                       |
| Plan `ESCALATED` (`CO_ESCALATED`, `CO_REVIEW_FAILED`, `CO_VERDICT_HASH_MISMATCH`)                                     | A project owner/admin decides: `POST …/plans/{planId}/decision` with `If-Match` and decision `APPROVE` or `REJECT`. A hash mismatch means the Co verdict did not match the stored plan — treat as suspicious and reject. |
| Plan `REJECTED` with `FORBIDDEN_TOOL_ACTION`, `CROSS_PROJECT_TARGET`, `POLICY_DENIED`                                 | The Primary proposed something the policy forbids (possible prompt injection). Check the audit stream (`orchestration.plan_rejected`, decision DENY). The request is retried once, then FAILED.                          |
| `PROFILE_REVISION_CHANGED`                                                                                            | The orchestration profile changed while the request was running; submit the request again.                                                                                                                               |
| Request start returns 409 (`assigned agent definition is unavailable`, `dedicated … bound to another project`, quota) | Fix the agent definition / assignment (`/orgs/{orgId}/agent-definitions`, `/projects/{id}/agent-assignments`).                                                                                                           |
| Scheduler crashed mid-tick                                                                                            | Restart it. Uncommitted work rolls back as a whole; the next tick resumes from the DB (chaos test `tests/chaos/orchestration-crash.test.ts`).                                                                            |

Engaging the project kill switch stops the loop for that project (`orchestration_due_projects` skips it).
