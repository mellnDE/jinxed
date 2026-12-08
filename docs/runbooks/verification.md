# Runbook — verification, evidence, arbitration (WP-08)

Design: ADR-0023. The verification loop and the trusted runner run inside the scheduler process (`apps/scheduler`);
both re-derive everything from the database, so restarting the scheduler is always safe.

## Inspect a verification

- `GET /api/v1/projects/{id}/verification/runs?taskId={taskId}` — rounds, status (`OPEN`, `ESCALATED`, `DECIDED`,
  `INVALIDATED`, `BLOCKED`), outcome, reason codes, gates and the server-derived Independence Profile.
- `GET …/verification/runs/{runId}` — reviews (status, report hash, fake marker), lock hash, decisions.
- `GET …/verification/runs/{runId}/claims`, `…/evidence` — claim statuses and their evidence (fake marked).
- A pending blind reviewer sees none of this for its subject (identical 404s); that is intended.

## Common situations

| Symptom                                                                     | Cause / action                                                                                                                                                                                                                                                                                        |
| --------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Task BLOCKED `TEST_BASELINE_MISSING`                                        | A software task needs a protected baseline. A project owner/admin registers one: `POST …/verification/test-baselines` (argv only, digest-pinned image). Then re-submit the task.                                                                                                                      |
| Task BLOCKED `REVIEWER_FAMILY_UNAVAILABLE`                                  | Critical profile: no enrolled worker has a known model family different from the executor's. Enroll a worker whose token grants another family (operator decision); never relax the profile to get past it.                                                                                           |
| Task BLOCKED `REVIEWER_UNAVAILABLE`                                         | The reviewer replacement budget (3) is used up — reviewers failed, timed out, were contaminated or submitted invalid reports. Check the reviews' reason codes and the audit stream before re-submitting.                                                                                              |
| Review INVALIDATED `REVIEWER_CONTAMINATED`                                  | The blind reviewer read execution output, held an execution context / attempt, or its report contained execution-only content. A new reviewer is created automatically. Investigate the audit trail of that principal.                                                                                |
| Run BLOCKED `BASELINE_TAMPERED`                                             | The stored baseline no longer matches its hash: treat as an integrity incident (DB tampering); the checks were never executed.                                                                                                                                                                        |
| Run `ESCALATED` (`HUMAN_COSIGN_REQUIRED`, `CO_ESCALATED`, `CO_UNAVAILABLE`) | A project owner/admin who did not review the run decides: `POST …/runs/{runId}/decision` with `If-Match`, the run's `bundleHash` and `ACCEPT`/`CHANGES_REQUESTED`/`REJECT`. A failed gate can never be accepted.                                                                                      |
| Outcome `CHANGES_REQUESTED` with `GATE_*` reason codes                      | A gate failed (e.g. `GATE_RUNNER_FAILED`, `GATE_CLAIMS_UNSUPPORTED`, `GATE_NOT_INDEPENDENT`); the task goes back to rework. After 2 such rounds it FAILS `REVIEW_ROUNDS_EXHAUSTED`.                                                                                                                   |
| `GATE_NOT_INDEPENDENT`                                                      | The derived Independence Profile shows a reviewer saw the execution plan/solution or shared a session with the executor. Find the out-of-band grant (context permission, attempt) and revoke it.                                                                                                      |
| Run INVALIDATED `CANDIDATE_CHANGED` / `POLICY_REVISION_CHANGED`             | The result or the project policy changed after the run froze; a new round starts automatically. Expected after rework or policy edits.                                                                                                                                                                |
| Runner crashed mid-run                                                      | Nothing is persisted until all checks ran; the run stays due and the next runner pass re-runs it once (chaos test `tests/chaos/verification-crash.test.ts`).                                                                                                                                          |
| Arbitration / plan review never leased; run ESCALATED `CO_UNAVAILABLE`      | Only a worker enrolled with the Co-Orchestrator role grant takes Co work (review round 1). With none enrolled when the bundle is ready, the run escalates to a human decision (review round 2). Issue a token with `servesRole: "co_orchestrator"` (operator decision) and enroll a dedicated worker. |
| Verification waits (no blind / adversarial lease) on an orchestrated tree   | Every enrolled reviewer worked in the tree, verified a child (saw the plan) or already holds the other zone. Enroll more independent reviewer workers; never re-use executors of the tree.                                                                                                            |
| `peer_review` retry misses fixes or hits `REVIEW_ROUNDS_EXHAUSTED`          | Inspect `reworkFeedback` (`summary`, `blockerClaims`, `suggestedFixes`, `reviewerNotes`) on `GET …/verification/runs/{runId}`; check `maxReviewRounds` (default 3, max 5). Worker A2A calls from Zone B blind review tasks are always denied (`403 ZONE_BLIND_DENIED`).                               |
| `council` panel stalls waiting for seats                                    | A `council` run spawns `councilSize = 3` distinct Zone C adversarial seats with 1-seat-per-principal enforcement and completes on 2-of-3 majority consensus. Ensure ≥ 3 distinct independent reviewer principals/families (across API, local, subscription CLI, or MCP Bridge) are enrolled.          |
| Run BLOCKED `CANDIDATE_ARTIFACT_DUPLICATE_NAME`                             | Two output artifacts share a name (they would overwrite each other in the runner workspace). The executor must re-submit with unique artifact names.                                                                                                                                                  |
| Software claim `insufficient` although every check passed                   | A criterion is `verified` only with the adversarial review's `supported` finding for it; green checks alone never verify a criterion. Expected for unsupported / missing findings: rework.                                                                                                            |
| Runner run waits, log `runner.image_unavailable`                            | The baseline's pinned `runner_image` is not present on the scheduler host: pull exactly that digest. The run is never accepted meanwhile.                                                                                                                                                             |
| Reviewer worker lost                                                        | Its lease expires (attempt LOST), the review task is requeued and another reviewer completes it; no partial review counts.                                                                                                                                                                            |

Never write `verification_runs`, `reviews`, `runner_reports`, `claims`, `evidence` or `arbitration_decisions` by
hand: the guards refuse unbound rows, and review/audit data is append-only (results are only superseded).

**Baseline requirement (review round 1):** the runner takes a check's exit code as its verdict. A check that imports
candidate code into its own process can be ended early by it (`process.exit(0)`), so a protected check must run the
candidate in a child process and decide pass/fail in the harness (a printed sentinel would not help: in-process
candidate code can print it as well).

Verification-task inputs (adversarial briefs, arbitration bundles, plans under Co review) are redacted in the task API
(`input.redacted = "VERIFICATION_INPUT"`) for everyone but the holder of the active attempt; use the verification API
(`/verification/runs/...`) to inspect a run. A holder's input read is audited as `task.input_read`.
