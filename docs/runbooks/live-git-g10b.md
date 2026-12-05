# Runbook — live Git provider validation (G10b)

Status: **G10b live BLOCKED (no operator-approved GitHub App installation, sandbox repository or secret backend)**.
Nothing in this repository has called github.com. The GitHub adapter (`packages/git-provider/src/github.ts`) is
`unverified`: built against the documented REST API (docs/integrations/git-providers.md, G1/G2) and tested against a
mock transport only. This runbook is what an authorized operator does to unblock G10b. Agents never create, request
or paste keys, and never point jinxed at a real repository on their own.

## What G10b needs (spec §18 WP-10)

The G10a flow (issue → task → branch → PR → independent review → CI → approval → merge) against a **dedicated sandbox
repository** on GitHub with a **dedicated GitHub App installation** that an authorized operator explicitly approved for
automated use (spec §21), plus the negative cases: CI failure, stale SHA (push after review), missing approval,
protected path, webhook replay/spoof, revoked installation, provider timeout/uncertain merge reconciliation. Until all
pass live, `GitHubProvider` stays `unverified` and no document may claim that real merges work.

## Operator inputs (none exist today)

| Input              | Value                                                                                                                               |
| ------------------ | ----------------------------------------------------------------------------------------------------------------------------------- |
| Approval reference | ticket/decision id approving the App, the sandbox repository and automated merges there (recorded in evidence)                      |
| GitHub App         | App id; permissions: contents RW, pull requests RW, issues RW, checks R, metadata R (no admin, no workflows)                        |
| Installation       | installed on the sandbox repository ONLY; installation id → `externalId` of the jinxed installation                                 |
| App private key    | stored in the production secret backend (ADR-0007 — not implemented yet) under a ref with purpose `git.provider.token`              |
| Webhook secret     | random ≥ 32 bytes, stored likewise with purpose `git.webhook.verify`; App webhook URL → `https://<api>/api/v1/webhooks/github`      |
| Sandbox repository | throw-away repository with branch protection on `main` (required check, 1 approval), a CI workflow, a second human reviewer account |
| Network            | egress from the API host to `api.github.com`; ingress from GitHub's webhook ranges to the API                                       |

## Missing pieces in the product (must be built and reviewed first)

1. A production secret backend (ADR-0007 is open: `createSecretBroker` fails closed in production).
2. Provider configuration in `apps/api/src/main.ts` (`ApiDeps.git` is only set by tests today; the routes answer 503
   `GIT_NOT_CONFIGURED` otherwise) and a polling loop in the scheduler (`GitLifecycleService.tickOnce`).
3. A live test suite (opt-in like `JINXED_LIVE=1` for G06) with a preflight that reports `READY`/`BLOCKED` by input
   NAMES only.

## Procedure (once the pieces above exist)

1. Register the two secrets in the project (`secret_refs`, purposes as above) — owner/admin.
2. `POST /api/v1/projects/{id}/git/installations` (`provider: "github"`, `externalId`, secret NAMES,
   `permissions: ["read","write","merge"]`), then `POST …/git/repositories` with the sandbox repository id and name,
   protected paths (at least `.github/**`), required checks and approvals.
3. Four-eyes autonomy change: external action scope `git:<repositoryId>`.
4. Run the live suite; it drives the G10a flow and the negative cases against the sandbox repository.
5. Evidence: copy the reports to `docs/evidence/` with the commit SHA and the approval reference. Only then may a
   reviewed change move `GITHUB_CAPABILITIES` from `unverified` to `validated`, citing the evidence.
6. Afterwards: uninstall the App or rotate its key, rotate the webhook secret, archive the sandbox repository.

## Failure handling

- A live case fails → the capability stays `unverified`; record the (redacted) failure. Typical causes: a documented
  behaviour that differs live (e.g. merge 405 vs 409 semantics, check-run vs status reporting, rulesets) → adapter fix
  - mock-transport test + rerun.
- Uncertain merge (timeout) → do NOT merge manually; run `POST …/git/reconcile` and read the attempt
  (`…/pull-requests/{id}/merge-attempts`). See `git-operations.md`.
- Suspected key leak → revoke the installation on GitHub immediately (jinxed detects it on the next poll and revokes
  the installation and its repositories), rotate the key, file an incident.
