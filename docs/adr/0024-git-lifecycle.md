# ADR-0024 — Git lifecycle: provider port, brokered writes, SHA-bound merge gate, signed webhooks

- Status: Accepted (WP-10, REVIEW — independent review pending; G10b live BLOCKED) · Date: 2026-12-05 · Spec refs:
  §10.1–10.4, §12, §14, §15, §18 WP-10 (G10a/G10b), §20 T-005, T-014, T-016, T-017, T-018
- Related: ADR-0007 (secret broker), ADR-0010 (protected actions), ADR-0016 (policy rules, four-eyes governance),
  ADR-0019 (task engine, leases), ADR-0020 (worker gateway), ADR-0023 (verification; its open item "candidate =
  result digest + artifact hashes, not a Git commit" is closed here)

## Context

Until WP-10 a software task's candidate was a result digest plus artifact hashes; nothing tied an acceptance to the
code that would be merged, and there was no provider integration at all. Spec §10 requires: a provider-neutral port,
GitHub as the first adapter, scoped installation credentials, signed webhooks with dedup and polling
reconciliation, one branch per task, brokered commits/pushes/issues/PRs/reviews/merges/releases, SHA-bound gates and
approvals, an expected-head precondition and the reconciliation of uncertain merges. The environment has no
operator-approved GitHub installation, so every end-to-end proof has to run against a deterministic fake.

## Decision

1. **Provider-neutral port** (`@jinxed/git-provider`, `port.ts`): repositories, branches + protection, tree snapshot,
   compare, push (Git-data style commit with an explicit parent, never force), issues, PRs, reviews, comments, checks
   (check runs + legacy statuses), merge with `expectedHeadSha`, merge status, releases, token minting and a webhook
   verifier per provider. Capabilities are declared per adapter (`FAKE_CAPABILITIES`, GitHub `unverified`). Errors are
   typed (`GitProviderError` with `uncertain` for a timeout / 5xx of a mutation).
2. **Adapters.** `FakeGitProvider` (deterministic, in memory, fault injection, signed fake deliveries, simulated
   humans/CI) is used by every local test. `GitHubProvider` is built against the documented REST API (App JWT →
   down-scoped installation token; Git Data API push with `force:false`; merge always with `sha`, never
   `bypass_rules`; 409 → `HEAD_MOVED`; merge confirmation via `GET …/merge`) and tested only with a mock transport.
   It is **unverified**; no request to github.com was made. G10b stays BLOCKED (runbook `live-git-g10b.md`).
3. **Credentials.** An installation references two registered project secrets by NAME: the app key (purpose
   `git.provider.token`) and the webhook secret (`git.webhook.verify`). Material is only ever used inside a secret
   broker handle (`withSecret`), never returned, logged or stored. Every provider call gets a fresh token
   down-scoped to ONE repository and ONE permission group (`read` / `write` / `merge`) and revoked after the call —
   locally AND at the provider (`GitProvider.revokeToken`; GitHub `DELETE /installation/token`, best effort: the
   token expires within an hour anyway).
   A revoked installation/repository never gets a token; a provider-side revocation is detected by polling
   (`PROVIDER_UNAUTHORIZED` → installation and repositories revoked here too).
4. **Registry** (migration 0025): installations and repositories are project-scoped (RLS, owner/admin writes,
   versioned, revoked stays revoked); a provider repository AND an installation (provider, external id; migration 0027) are each active in at most one project (`409 INSTALLATION_ALREADY_REGISTERED`). An installation may name its
   own provider login (`botLogin`, GitHub `<app-slug>[bot]`), whose reviews never count. Repository rules:
   allowed target branches, protected path patterns, required checks, required approvals (1–10), issue task labels,
   merge method. Registration first reads the repository with a read token of that installation.
5. **Every provider write is an Action Broker action** (`git.branch.push`, `issue.create/update/comment`,
   `pr.create/update/comment`, `review.publish`, `pr.merge`, `release.create`). Their executors are injected into the
   broker (`BrokerDeps.executors`, names restricted to `git|issue|pr|review|release.*`, never overriding a built-in);
   an executor refusal (`ExecutorRefusal`) is an audited DENY with reason codes. Resource ids are canonical:
   `git:<repositoryId>[/branch/<name>|/issue/<n>|/pr/<n>|/release/<tag>]`, so the external action scope
   (`git:<repositoryId>`) and repo-level policy bindings match them. External writes are refused until the project's
   external action scope names the repository (and the supervised matrix still requires approvals for PR/issue
   writes, reviews, merges and releases unless an approved policy binding allows them).
6. **Agents** act only with a valid lease and only on their task branch `jinxed/task-<taskId>`: the snapshot
   (`repo.read` grant) and the push (`git.branch.push`) are lease-bound; the first push must start at the base head,
   later pushes need `parent = recorded head = remote head` (otherwise `STALE_PARENT` / `BRANCH_DIVERGED` /
   `BRANCH_EXISTS_UNTRACKED`); paths are normalised and validated, size/count limited, symlink/submodule modes refused,
   and protected paths refused (`PROTECTED_PATH_CHANGED`). Pushes are append-only rows (`git_pushes`); a guard moves
   the branch head only from its recorded parent. Agents can never merge (no grant, executor `MERGE_REQUIRES_HUMAN`,
   DB guard/RLS).
7. **Verification verifies the pushed TREE** (closes ADR-0023's gap; corrected in review round 1, B1 — the first
   version only _labelled_ an artifact-based run with the head SHA). After every push the executor reads the tree at
   the new head from the provider and records its server-side digest (`git_pushes.tree_digest`: SHA-256 over the
   sorted `path NUL mode NUL sha256(content)` entries, domain `jinxed.git-tree.v1`, limits 5 000 files / 50 MiB; an
   unreadable or truncated tree records NULL). At freeze, the candidate includes the last push of the succeeded
   attempt (`repositoryId`, `branch`, `headSha`, `baseSha`, `treeDigest`), and a trigger derives
   `candidate_repository_id/branch/head_sha/tree_digest` of the run from `git_pushes` (never from the agent). A push
   without a digest blocks the run (`CANDIDATE_GIT_TREE_UNAVAILABLE`); an agent claim of another head blocks it
   (`CANDIDATE_GIT_MISMATCH`). The **trusted runner** materialises the tree at `candidate_head_sha` with a system read
   token (`TrustedRunnerOptions.gitTrees` → `GitLifecycleService.candidateTree`), re-hashes it against the frozen
   digest (mismatch, truncation or an unsafe path → `candidate_integrity_failure` reports, never accepted) and runs
   the protected baseline against it at `/workspace/candidate`; the attempt's artifacts sit beside it at
   `/workspace/artifacts` and cannot stand in for the tree. A runner without a tree reader leaves a Git run due (the
   production scheduler runner gets one with the provider configuration — G10b). **Reviewers**: zone C (adversarial)
   and zone D (arbitration) attempts, after the blind lock, read the pushed change through
   `POST /leases/git/candidate` (definer `zone_candidate_git`: changed paths vs base and the content of every changed
   file at the head, re-hashed, audited `git.candidate_read`); the adversarial task input names the head, base and
   digest. Zone B (blind) never sees the candidate by design (ADR-0023): its job is to derive checks from the
   acceptance criteria alone — that is the review's deliberate deviation from "all reviewers get the diff".
8. **Merge gate** (`@jinxed/pull-request-manager`, evaluated LIVE): repository active, PR open / not draft / not from
   a fork / from the task branch, expected head = mirrored head = live head, target branch allowed, mergeable, branch
   protection readable, diff readable and free of protected paths, every required check (repository ∪ branch
   protection) completed successfully AT the head, no changes requested, enough valid human approvals AT the head
   (bots and the author excluded), the task's latest verification ACCEPTED with `candidate_head_sha` = head and task
   ACCEPTED/COMPLETED, no merge in progress. Any missing fact blocks (fail closed). Review round 1 tightened it:
   - the LIVE tree at the head is re-hashed and must equal the verified `candidate_tree_digest`
     (`VERIFICATION_TREE_MISMATCH`, unreadable → `TREE_UNAVAILABLE`);
   - an approval counts only from a reviewer whose repository permission (provider-reported per reviewer, mirrored
     in `git_pr_reviews.reviewer_permission`) is `write`, `maintain` or `admin`, never from the installation's
     `botLogin`, a `[bot]` login or the author (M1; the report lists `approvals.ignored`);
   - the latest decisive review per reviewer counts regardless of SHA: a `CHANGES_REQUESTED` given at an older head
     still blocks until that reviewer approves or it is dismissed (minor 6);
   - checks are grouped by name AND source (`run:<app id>` per check-run app, `status` for commit statuses): every
     source of a required name must be green at its latest result, so a green status cannot mask a failing check run
     of the same name; GitHub listings are paginated (`filter=latest`, 100 per page, more than 10 pages → refused,
     never silently truncated) (minor 1);
   - the live base branch must equal the mirrored one (`BASE_BRANCH_CHANGED`, minor 7).
9. **Two-phase merge.** Phase 1 = the broker action `pr.merge` (approval bound to payload hash, resource version =
   expected head SHA and policy revision): the executor evaluates the gate and inserts `git_merge_attempts`; the
   insert guard (0027) serialises per PR (advisory lock), refuses a second attempt while one is requested / uncertain
   / merged (`MERGE_IN_PROGRESS`), and re-checks verification at the head AND the recorded push tree digest =
   verified digest, CI per source, approvals (permission, bot login, author; changes requested at any SHA) from the
   mirror, head and target, refusing with `MERGE_GATE: <REASON>`. Outcomes are written only by the system principal
   (M2: the merge route runs phase 2 as system; the `git_merge_attempts` UPDATE policy is system-only, and `merged`
   requires a merge SHA), so a requester cannot forge `merged`. `pr.merge` submitted through the generic
   `POST …/actions` route is refused (`USE_GIT_MERGE_ROUTE`, minor 8): only the git merge route runs phase 2. Phase 2 (after commit) makes ONE provider merge call with the expected-head precondition and
   records `merged` / `failed` / `uncertain`. `uncertain` (timeout / 5xx) and stale `requested` intents (a crash
   between the phases) are reconciled from `getMergeStatus` — merged at the expected head → merged; otherwise failed
   (`MERGE_NOT_APPLIED` / `MERGED_DIFFERENT_HEAD`). Nothing ever calls merge twice for an attempt.
10. **Webhooks** (`POST /api/v1/webhooks/{provider}`, outside user/worker auth): raw-body signature verified with the
    installation's webhook secret through the broker; unknown repositories and bad signatures answer the same 401; the
    fake provider additionally enforces a 300 s timestamp window; `git_webhook_receipts` UNIQUE(provider, delivery id)
    AND UNIQUE(provider, repository, body SHA-256) deduplicate (GitHub's delivery id header is not covered by the
    signature, so a captured body replayed under a fresh id is caught by the body digest; GitHub has no signed
    timestamp, so an old body that was never received is still accepted once — harmless, see below); a verified
    delivery only triggers a re-read of the named objects from the provider — the payload is never trusted for state,
    which is what bounds every replay to "an extra reconciliation". Unknown routes compute a decoy HMAC so a
    rejection costs the same work either way; DENY audits are coalesced per (repository, reason) and 60 s window,
    carrying the suppressed count (`rejections`). Polling (`POST …/git/reconcile`, `GitLifecycleService.tickOnce`) covers missed deliveries.
11. **Mirrors** (issues, PRs, reviews, checks) are written ONLY by the system principal (0027, M2: the INSERT /
    UPDATE policies of `git_pull_requests` and `git_issues` are system-only; executors write provider responses
    through a transaction-local switch to the system principal) — a contributor, the owner or a lease holder cannot
    rewrite a head SHA, author or state; a head change of a PR is audited (`git.pr.head_changed`) and invalidates — by construction —
    the verification, approvals and checks of the old SHA. Content is untrusted (`contentTrust: "untrusted"`).
12. **Issues → tasks.** An open issue with a configured label (or a manual link by a writer) creates ONE software task
    (`origin = issue`, capabilities `repo.read`, `git.branch.push`, `pr.create`; confidential when triaged security)
    whose input carries the issue only as an untrusted envelope; a title duplicate (`dk1:` dedup key) is DENY-audited.
    Autonomous issue creation by agents needs reason, acceptance criteria and component, and security details are never
    published in a public repository.
13. **Releases**: a draft carries a changelog of the PRs merged by jinxed and a rollback plan (revert merge commits,
    redeploy the previous artifact, no automatic data rollback); publishing is the approval action `release.create`.

## Consequences

- G10a is provable locally and deterministically (`tests/integration/git-g10a.test.ts`, which asserts the run's
  tree digest = the digest of the pushed tree that carries the fix); nothing claims that real GitHub merges work.
  Every security property is re-checked by the database (migrations 0025/0026/0027).
- Non-merge provider writes run inside the broker transaction. A provider-side change can survive a later DB failure
  or an uncertain timeout (push / issue / PR); it is reported as `PROVIDER_OUTCOME_UNCERTAIN`, detected as
  `BRANCH_DIVERGED`, and issues/PRs are mirrored by polling — but there is no generic outbox for these writes yet.
- Gaps (documented in docs/implementation-status.md › WP-10): GitHub adapter unverified; no production provider /
  secret backend configuration in `apps/api/src/main.ts` (routes answer 503 there) and no scheduler loop for polling
  (poll via the API or `tickOnce`); issue dedup is title-based only; installation-level webhooks are ignored
  (revocation is found by polling); GitLab not implemented.
- Review round 1 remaining gaps (owner G10b / WP-12): the GitHub permission endpoint
  (`/collaborators/{login}/permission`, `role_name`), check-run pagination with `filter=latest` and
  `DELETE /installation/token` are mock-tested only; the production scheduler's trusted runner has no Git tree reader
  until a provider is configured (Git runs stay due, never accepted); the 401 path is equalised in work (decoy HMAC)
  but not proven constant-time end to end, and the audit coalescing window is per process; T-018 (webhook replay) is
  mitigated by signature + body/delivery dedup + payload-never-trusted, not by a signed timestamp on GitHub; reviewer
  permissions are read at mirror time (a later downgrade counts after the next reconcile).

## Accepted gaps — review round 2 (APPROVE)

- The merge result is not verified: a base branch that moved after verification does not block the gate. Before
  any real merge (G10b) require "branch up to date" (`behindBy == 0`) or verify the combined tree.
- GitHub `readTree` skips symlinks/submodules/unsafe paths without marking truncation, and reads one blob per call
  (G10b).
- The trusted runner writes candidate files as 0644, dropping the executable bit covered by the digest (WP-12).
