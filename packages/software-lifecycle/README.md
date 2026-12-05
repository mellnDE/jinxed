# @jinxed/software-lifecycle

The Git lifecycle of WP-10 (spec §10.1–10.4, ADR-0024): repository registry, agent snapshots, the Action Broker
executors for every provider write, the SHA-bound merge gate and two-phase merge, signed webhooks with dedup and
replay protection, polling reconciliation, issue → task links and release drafts.

Status: **REVIEW** — verified end to end against the deterministic `FakeGitProvider` only (G10a). The GitHub adapter
is `unverified` (mock-contract tests); G10b (live GitHub) is BLOCKED, see `docs/runbooks/live-git-g10b.md`.

| Module         | Purpose                                                                                                                                                                                                                                   |
| -------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `store.ts`     | Row types, loaders and the mirror upserts (issues / PRs / reviews / checks); audit helper.                                                                                                                                                |
| `access.ts`    | Provider + secret access: purpose-bound installation tokens (`git.provider.token`), webhook secrets (`git.webhook.verify`), canonical resource ids `git:<repositoryId>[/branch\|issue\|pr\|release/…]`, provider error → refusal mapping. |
| `gate.ts`      | Loads every merge-gate fact (DB + live provider read) and evaluates `@jinxed/pull-request-manager`.                                                                                                                                       |
| `executors.ts` | `gitExecutors(runtime)`: the broker executors (`git.branch.push`, `issue.*`, `pr.*`, `review.publish`, `pr.merge` intent, `release.create`).                                                                                              |
| `service.ts`   | `GitLifecycleService`: registry, snapshot, merge phase 2 + reconciliation, polling, webhooks, releases.                                                                                                                                   |

Rules this package relies on (and the database re-checks, migrations 0025/0026):

- Provider writes happen only inside a broker execution (policy, approval, kill switch, audit). Agents act only with a
  valid lease and only on their own branch `jinxed/task-<taskId>`.
- A merge is two-phase: the broker records the intent after the live gate passed (DB guard re-checks verification at
  the head, CI, approvals, head SHA); then one provider merge call with the expected-head precondition. An uncertain
  outcome is reconciled from the provider, never retried blindly.
- Webhook payloads are never trusted for state: a verified, deduplicated delivery only triggers a re-read.
- Issue / PR / repository content is untrusted data (`contentTrust: "untrusted"` in the API).
