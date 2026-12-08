# ADR-0023 — Verification, evidence and arbitration (zones B/C/D, trusted runner, Independence Profile)

- Status: Accepted (WP-08, REVIEW — independent review pending) · Date: 2026-12-05 · Spec refs: §9.1, §9.2, §8,
  §18 WP-08 (G08), §20 T-012..T-014
- Related: ADR-0018 (context zones, artifacts), ADR-0019 (task engine; its self-reported acceptance placeholder is
  replaced here), ADR-0020 (worker runtime, sandboxes, runtime zones), ADR-0021 (Co-Orchestrator), ADR-0013
  (same-family review of this repository — unrelated to runtime model-family routing), ADR-0026 (Track M2.5)

> **Update (ADR-0026 / Track M2.5, migrations 0033–0036):** Verification roles (`blind_reviewer`,
> `adversarial_reviewer`, `arbiter` / `co_orchestrator`) remain strictly zone-isolated (Zone B blind / Zone C
> adversarial / Zone D arbitration) while operating across ALL harness types — `ModelApiHarness`, local
> Ollama/vLLM, `operator_cli_session` subscriptions (non-production with `operatorTermsAck`), `@jinxed/mcp-bridge`,
> and `FakeHarness` (admitted via `operator_attested` opt-in or `validated` live evidence). Adds `peer_review`
> (with structured `rework_feedback`) and 3-seat `council` (2-of-3 consensus, 1-seat-per-principal guard) profiles
> plus Zone A/B-guarded worker A2A messaging (`403 ZONE_BLIND_DENIED` on blind Zone B tasks).

## Context

Until WP-08 a task moved `VERIFYING → ACCEPTED` on the worker's own report (WP-04 placeholder). Spec §9 requires a
technically independent verification: frozen inputs, a blind reviewer that provably saw nothing of the execution,
an adversarial review after the blind lock, deterministic checks by a trusted runner on the exact candidate, an
evidence/claim store, a server-derived Independence Profile and an arbitration by the Co-Orchestrator that cannot
override a failed gate. The database is the last line: the TypeScript service is not trusted to keep bindings.

## Decision

1. **Frozen run per subject and round** (`verification_runs`, migration 0021). For every zone-A task that is queued
   or later, the system opens a run that freezes an immutable snapshot (goal, details, acceptance criteria, input
   hash, latest protected test baseline id/hash/check names) with server-computed `input_hash`, `criteria_hash`,
   `snapshot_hash` and the current policy revision. The profile (`standard` / `critical`) is resolved from immutable
   task attributes; an unknown profile name, an unavailable policy or a missing baseline for a software task opens
   the run `BLOCKED` (fail closed). When the subject reaches `VERIFYING`, its result is frozen as the candidate
   (`candidate_digest` = sha256 of the stored result; only released artifacts written by the succeeded attempt;
   a malformed ref blocks).
2. **Zone B blind review + lock.** A system-created `B_BLIND` task (or an owner/admin-assigned human reviewer) sees
   only the snapshot (`verification_review_brief`). While a principal's blind review is pending, RESTRICTIVE RLS
   policies hide the whole execution tree of the subject — tasks, attempts, transitions, artifacts, contexts, memory,
   messages, plans, sessions, verification records — and the project's event/audit streams; the worker gateway
   returns the same 404 for candidate reads. Grants, context permissions and agent messages towards a blind
   principal / verification task are refused on insert. The lock (`review_locks`, insert-only) is taken in one
   transaction; its trigger re-checks attempts in other zones, zone-A context permissions, the audited read history
   of the subject output and model-family conflicts, and refuses (`REVIEWER_CONTAMINATED`). The service additionally
   rejects blind reports containing execution-only content markers (candidate digest, artifact ids/hashes, windows of
   the executor summary). A contaminated or failed reviewer is replaced (≤ 3 per run), then the run BLOCKS.
3. **Zone C adversarial review** starts only after the lock, sees snapshot + candidate + locked blind report, and is
   bound to the run id, candidate digest and lock hash. Executor and blind reviewers of the subject can never lease
   C/D work (`principal_zone_conflict`). Review round 1 (migration 0023) widens zone exclusivity to the subject's
   whole execution **tree** (same `root_task_id`): any attempt on a task of the tree (parent / child / sibling
   executor, the Primary that planned the request) excludes B, C and D; B is also excluded by non-B verification work
   about any task of the tree, by verification work about a **descendant** (its brief is the subject's plan) and by an
   audited plan / question read of the tree; C additionally by an arbitration of the subject and verification of a
   descendant; D by a blind or adversarial review of the subject.
4. **Trusted deterministic runner.** A separate principal (`trusted-runner`, system user) runs the protected
   baseline (immutable, versioned, human owner/admin only; argv only, digest-pinned image) in the container sandbox
   (`--network none`) against the exact candidate artifact bytes fetched by hash. Only that principal can insert
   `runner_reports`, whose trigger binds each report to the run's candidate digest, frozen baseline hash, a check of
   that baseline and the exact artifact hashes; a tampered baseline is detected before execution and blocks the run.
5. **Evidence / claim store.** `evidence` and `claims` are derived only from server facts (runner reports,
   hash-checked candidate artifacts, the bound adversarial review): software criteria are `verified` only when every
   protected check exited 0 **and** the adversarial review has a `supported` finding for exactly that criterion
   (review round 1: green checks alone never verify a criterion; `claims_guard` enforces both in the DB); general
   criteria are `supported` only with a candidate artifact as evidence. Rows are
   append-only; `test_result` evidence requires a bound runner report.
6. **Independence Profile (migration 0022).** For the locked blind review and the submitted adversarial review the
   database derives `sawExecutionSolution`, `sawExecutionPlan`, `independentSession`, `independentWorkspace`,
   `separateModelFamily`, `independentSources`, `contaminationDetected` from identities, attempts, context permissions
   and the audited access history (blind: up to its lock). There is no score; `unknown` never counts as satisfied;
   `independentSources` is always `unknown` (reviewer sources are not attested); human reviewers have no server-known
   workspace/family (`false` / `unknown`). The `independent` gate requires an uncontaminated blind reviewer that saw
   neither solution nor plan and an adversarial reviewer that saw no plan, each in its own session. A BEFORE trigger
   refuses a bundle whose profile or gate differs from the derived record.
7. **Bundle and arbitration (zone D).** Review round 1: arbitration (like WP-07 plan reviews) is leased only to a
   worker enrolled with the operator's **Co-Orchestrator role grant** (`servesRole: co_orchestrator` on the enrollment
   token, copied to `workers.serves_role` at enrollment, immutable), and such a worker leases nothing else — it never
   executes or reviews. `arbitration_decisions_guard` refuses a Co decision whose attempt is not held by a Co worker
   or whose holder is in zone conflict (`ARBITER_NOT_INDEPENDENT`); the adversarial profile's `independentSession`
   counts arbitration sessions. The bundle (hashes, claims, runner facts, adversarial summary, gates,
   independence, fake markers) is set once; its hash is computed by the DB. The Co-Orchestrator's verdict binds to
   the bundle hash, candidate digest, input/criteria hashes and policy revision (replays refused). `combine()` and
   the run guard: `ACCEPTED` only with every gate passed (blind locked, adversarial reviewed, runner passed, claims
   supported, family separated where required, policy current, independent) **and** a bound ACCEPT; a Co ACCEPT on a
   failed gate becomes `CHANGES_REQUESTED`; critical profiles require a human co-sign (`HUMAN_ESCALATION` →
   `verification_human_decide`, owner/admin, never a reviewer of the run, bound to the bundle hash). Outcomes:
   `ACCEPTED`, `CHANGES_REQUESTED` (rework, ≤ 2 rounds → `REVIEW_ROUNDS_EXHAUSTED`), `REJECTED`, `BLOCKED`,
   `HUMAN_ESCALATION`.
8. **Invalidation.** A changed result digest, a withdrawn candidate, a changed policy revision or a closed subject
   invalidates the run and its reviews; a new revision gets a new run (round). `tasks_acceptance_guard` refuses
   `VERIFYING → ACCEPTED` without a `DECIDED/ACCEPTED` run bound to the current result digest (replaces the WP-04
   self-report).
9. **Model families.** Operator-granted on the enrollment token (fake harness grants are always `fake:`-prefixed and
   marked fake in bundles/evidence). Critical runs require every reviewer/arbiter to have a known family different
   from the executor's; if none is enrolled the run BLOCKS (`REVIEWER_FAMILY_UNAVAILABLE`) — no silent degradation.
10. **Crash safety.** The service re-derives every step from rows in one scoped transaction per project; runner
    reports are persisted only after all checks ran (chaos: SIGKILL before persist → nothing counts, a fresh runner
    completes once); a reviewer process killed mid-review leaves no review/lock, the lease expires and another
    reviewer completes.

11. **Review round 2 (migration 0024).**
    - The input of verification and Co-Orchestrator tasks (adversarial brief with candidate summary / artifact refs /
      locked blind checks, the arbiter's bundle, a plan under review) is never returned by the task API (detail,
      list, create/update responses) except to the holder of the task's ACTIVE attempt; that read is audited
      (`task.input_read`) and counts — like a result read — as an output read of the subject tree and as a plan
      exposure (lease, assignment and lock rule; `sawExecutionSolution` / `sawExecutionPlan`). Task events, the SSE
      feed and artifacts never carry task input; the worker gateway hands it to the lease holder only.
    - Only the 8-argument token issuance is callable; the role-grant setting is honoured only inside the definer
      body, so a caller cannot obtain a Co token by setting it before another path.
    - No Co-Orchestrator worker enrolled when a bundle is ready: the run is ESCALATED (`CO_UNAVAILABLE`, a human
      decides on the bundle) instead of waiting for its deadline.
    - Decision: a blind reviewer of a **sibling** may blind-review the subject. A blind brief is the frozen INPUT of
      its subject (written by the parent's plan); it contains no execution output and no plan of the subject itself,
      and the subject's own blind reviewer receives the subject's input anyway. Blind work about a descendant, any
      non-blind verification work about the tree and any work in the tree stay excluded.
    - Decision: a run whose baseline's pinned runner image is absent on the scheduler host WAITS (logged
      `runner.image_unavailable`, runbook) and is never accepted. It is not blocked automatically: image presence is
      a host-local, transient fact of one scheduler, not a property of the run, and blocking would need a runner
      principal write path for an infrastructure condition. The run's deadline still ends it.

## Consequences

- Completion of every task now requires the verification path; existing suites drive it with in-process FAKE
  reviewers (`tests/support/verification.ts`) or enrolled reviewer workers (`tests/support/worker.ts`).
- Every protected definer function is in the EXECUTE allowlist (`tests/isolation/db-guards.test.ts`).

## Known gaps (accepted for WP-08, owners named)

- **Co role is per worker, not per agent instance.** Review round 1 closed "arbiter = adversarial reviewer" (Co-only
  routing + C≠D + tree exclusion, enforced at lease and decision). There is still no binding between a worker and the
  allocated Co _agent instance_ (`agent_instances` has no worker): every Co-granted worker of a project may take any
  Co task of it. Instance-level routing stays with WP-12.
- **Reviewer capacity.** Tree-wide exclusivity needs reviewers that never worked in the tree; a nested tree needs
  more (a reviewer of a child is never the blind / adversarial reviewer of its parent). Too few → the run waits /
  blocks (fail closed), never degrades.
- **Runner check exit code is trusted as the check's verdict.** A baseline check that imports candidate code in its
  own process can be ended early by that code (`process.exit(0)`). A sentinel printed by the harness would not help:
  in-process candidate code can print it too. Baseline requirement (runbook): a check must run candidate code in a
  child process and judge it from the protected harness. Runner reports are authenticated by the tx-local principal
  GUC (`trusted-runner`) on the shared runtime DB role; a dedicated DB role for the runner is deferred to WP-13.
- **Candidate = result digest + artifact hashes, not a Git commit.** Binding to a head SHA, branch protection and
  CI state comes with the Git provider (WP-10, T-014 SHA part).
- **No lean profile** for trivial tasks (§9.1 allows one); every task gets the full standard path.
- `gates_passed` is computed by the service; the DB re-checks bindings, the independence gate and decision rules but
  not the claim/runner gate values themselves (they are derived from DB rows in the same transaction).
- Test-baseline changes are owner/admin-only and immutable/versioned but not four-eyes approved (WP-13 protected
  operations).
- `independentSources` is never attested (`unknown`); human reviewers' workspace/family are not server-known.
- Content-marker contamination detection is heuristic (exact markers / 32-char summary windows); paraphrase is caught
  only through the access-history check.
- No real model families in this environment (historical WP-08 gap: live G06 remains BLOCKED in CI, while Track M2.5 / ADR-0026 enables API, local Ollama/vLLM, `operator_cli_session` subscription, and MCP-bridge workers under `operator_attested` project opt-in).
- Review round 3 (APPROVE) minors: free-text Co/human decision comments in the run view are returned unaudited and
  not counted as exposure; a non-holder reading a submitted adversarial report is classified as plan exposure rather
  than solution exposure (still excluded as blind reviewer). Both → WP-12 hardening.
