# Runbook — Git lifecycle operations (WP-10)

Applies to every provider; verified against the fake provider only (G10a). ADR-0024 describes the design.

## Registering a repository

1. Owner/admin registers two project secrets (`secret_refs`) — the installation key (purpose `git.provider.token`) and
   the webhook secret (`git.webhook.verify`). jinxed never accepts or returns secret material through the API.
2. `POST /projects/{id}/git/installations` (set `botLogin` to the app's own login, GitHub `<app-slug>[bot]`, so its
   reviews never count; an installation is active in ONE project only — `409 INSTALLATION_ALREADY_REGISTERED`) →
   `POST /projects/{id}/git/repositories` (verified with a read token).
   Verification of Git candidates needs a trusted runner with a Git tree reader (`TrustedRunnerOptions.gitTrees`);
   without one, Git runs stay due and are never accepted.
3. Four-eyes autonomy change: add `git:<repositoryId>` to the external action scope. Without it every provider write
   is refused (`RESOURCE_OUTSIDE_EXTERNAL_SCOPE`); with it, the supervised matrix still asks for approvals on issue/PR
   writes, reviews, merges and releases unless an approved policy binding allows the routine ones.
4. Protected paths default to nothing — set at least `.github/**` and migration/infra paths (`PATCH …/repositories/{id}`,
   If-Match). Changing them does not bypass the gate for PRs already open: the gate is evaluated live at merge time.

## A merge is blocked

`GET /projects/{id}/git/pull-requests/{prId}/merge-eligibility` lists every reason (fail closed):

| Reason                                                                        | Action                                                                                                                                                                                                                                   |
| ----------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `VERIFICATION_MISSING` / `_NOT_ACCEPTED`                                      | wait for or inspect the WP-08 run of the task (runbook `verification.md`)                                                                                                                                                                |
| `VERIFICATION_NOT_AT_HEAD` / `STALE_HEAD_SHA`                                 | the PR head moved after review: a new task attempt must push and be verified again; never re-approve the old SHA                                                                                                                         |
| `CI_*`                                                                        | fix CI on the provider; checks are read from the provider only                                                                                                                                                                           |
| `APPROVALS_MISSING` / `CHANGES_REQUESTED`                                     | a human reviewer with write/maintain/admin (not the author, not a bot) must approve AT the head; `approvals.ignored` lists reviews that do not count; a change request at ANY SHA blocks until that reviewer approves or it is dismissed |
| `VERIFICATION_TREE_MISMATCH` / `TREE_UNAVAILABLE`                             | the tree at the head is not the verified tree (or unreadable): never override; re-verify the current head                                                                                                                                |
| `BASE_BRANCH_CHANGED` / `TARGET_BRANCH_NOT_ALLOWED`                           | the PR's base changed on the provider: reconcile, then check the allowed target branches                                                                                                                                                 |
| `PROTECTED_PATH_CHANGED`                                                      | the change needs a human-owned PR outside jinxed (protected paths are never merged by jinxed)                                                                                                                                            |
| `MERGE_IN_PROGRESS`                                                           | an attempt is `requested`/`uncertain`: reconcile (below)                                                                                                                                                                                 |
| `BRANCH_PROTECTION_UNAVAILABLE` / `DIFF_UNAVAILABLE` / `MERGEABILITY_UNKNOWN` | provider read failed or not computed yet: retry later                                                                                                                                                                                    |

## Uncertain merge / crash between intent and call

Never merge manually and never resubmit with a new key "to retry". Run `POST /projects/{id}/git/reconcile`
(owner/admin/operator): `uncertain` attempts and `requested` attempts older than 60 s are resolved from the provider's
merge status — merged at the expected head → `merged`; otherwise `failed` (`MERGE_NOT_APPLIED` /
`MERGED_DIFFERENT_HEAD`). A failed attempt allows a new merge request (new approval, same gate).

## Webhooks

- 401 `WEBHOOK_REJECTED` is identical for a bad signature, an unknown repository, a revoked installation and a stale
  timestamp; the audit stream of the repository's project has the reason (`git.webhook` DENY
  `WEBHOOK_SIGNATURE_INVALID` / `WEBHOOK_STALE`). Rotating the webhook secret = rotate the secret ref, then update the
  provider.
- Duplicates answer 200 `duplicate` (delivery id, or the same body under another delivery id). DENY audits are
  coalesced per repository/reason/minute (`rejections` = count). A missed delivery is harmless: polling re-reads everything.

## Provider outage / revoked installation

- Outage: reconcile reports `PROVIDER_UNAVAILABLE` / `PROVIDER_TIMEOUT`; nothing changes, merges fail closed.
- Provider-side revocation: the next poll records `PROVIDER_UNAUTHORIZED` and revokes the installation and its
  repositories in jinxed (irreversible: register a new installation after fixing it on the provider).
- Revocation in jinxed: `POST …/git/installations/{id}/revoke` (If-Match) revokes its repositories; every later
  provider action is refused before any credential is minted.

## Push refused for an agent task

`STALE_PARENT` (the agent pushed on an old head — it must re-read the snapshot), `BRANCH_DIVERGED` (the remote branch
moved, e.g. after an uncertain push timeout or a human push — a human decides; jinxed never force-pushes),
`BRANCH_EXISTS_UNTRACKED` (a branch `jinxed/task-<id>` exists on the provider without a jinxed record — delete it on the
provider after checking it), `PROTECTED_PATH_CHANGED`, `PUSH_*` (invalid paths/modes/sizes).
