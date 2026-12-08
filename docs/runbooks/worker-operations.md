# Runbook — workers: enrollment, revocation, worker loss, orphaned sandboxes (WP-05)

Scope: running execution-plane workers (`apps/worker`), enrolling them for projects, taking them out of service and
recovering from a lost worker. Design: ADR-0020. Workers never hold DB, NATS or S3 credentials; they talk only to the
worker gateway (`/api/v1/worker/*`) with a short-lived session.

## 1. Enroll a worker

1. A project owner/admin issues a one-time token for the projects the worker may serve and the sandbox tier it
   provides (`container` by default; `process` only on trusted dev machines, ADR-0006):
   `POST /api/v1/projects/{projectId}/worker-enrollment-tokens` (Idempotency-Key required). The `token` (`jxe_…`) is
   shown **once**; a replay of the same request returns `token: null` — issue a new one instead.
2. Hand the token to the worker host out of band, put it in a file readable only by the worker and point
   `JINXED_WORKER_ENROLLMENT_TOKEN_FILE` at that file; set `JINXED_WORKER_GATEWAY_URL`, `JINXED_WORKER_NAME` (the
   host name) and `JINXED_WORKER_SANDBOX` (`container`, `process` or `auto`). The worker refuses to start if its sandbox is weaker than the
   enrolled tier, if docker or the pinned sandbox image is missing (container), or if any control-plane credential is
   in its environment. The token is single-use and expires; it is removed from the process environment after reading.
3. Check: `GET /api/v1/orgs/{orgId}/workers` shows the worker `ACTIVE` with a recent `lastHeartbeatAt`.
4. The gateway URL must be `https://…` (plain `http` is accepted only to a loopback host with
   `JINXED_PROFILE=development|test`). Workspaces live under `JINXED_WORKER_WORKSPACE_ROOT` (default
   `/var/lib/jinxed-worker/workspaces`; `/tmp`, `/var/tmp`, `/dev/shm` are refused outside tests); each attempt gets
   its own tmpfs of `JINXED_WORKER_WORKSPACE_QUOTA_MB` (default 256; counts against host memory). The worker must run
   as root (tmpfs mounts; process tier) — the host is dedicated to workers (ADR-0020 gaps).

### Enrollment tokens: list and revoke (review round 1)

- `GET /api/v1/projects/{projectId}/worker-enrollment-tokens` (project owner/admin) lists the tokens covering the
  project with status `ACTIVE | USED | REVOKED | EXPIRED` and `version` — never the secret or its hash.
- Revoke an unused token (lost, sent to the wrong host): `DELETE …/worker-enrollment-tokens/{tokenId}` with
  `If-Match: "<version>"` → 204 (audited `project.workers.enrollment_token_revoke`); a used or already revoked token
  answers 409. A revoked token can never be redeemed.
- A token is also refused at redemption when its issuer is no longer an org member or no longer project owner/admin
  of every project of the token (demoted or removed after issuing): issue a new one from a current manager.

## 2. Take a worker out of service

- **Drain** (finish the current lease, take no new ones): `POST /api/v1/orgs/{orgId}/workers/{workerId}/status`
  `{ "status": "DRAINING" }` with `If-Match`. Undrain with `ACTIVE`. Stop the process once it is idle (SIGTERM).
- **Remove from one project**: `DELETE /api/v1/projects/{projectId}/workers/{workerId}` with `If-Match: <worker
version>` (project owner/admin). Its
  leases in that project end immediately.
- **Revoke** (suspected compromise): status `REVOKED` (org owner/admin). Every session is invalid at once (401), its
  leases end immediately and the scheduler tick requeues the tasks (`LEASE_LOST`). A late report of a revoked worker is
  refused by the database. Revocation is final: re-enroll the rebuilt host with a new token (it becomes a new worker).
  Then rotate anything the worker host could reach (it never had control-plane credentials) and inspect the project
  audit stream for its `tool.invoke` / gateway denials.

### Session loss and kill switch

- The worker rotates its session before it expires. If it gets 401 anyway (session revoked/expired, worker revoked) it
  stops the running sandbox, abandons the attempt and exits with code **2**: re-enroll with a new token.
- Engaging a project's kill switch (`POST /api/v1/projects/{id}/kill-switch`) fences every running attempt of the
  project at once: the workers' next lease heartbeat is refused (409, audited `KILL_SWITCH_ENGAGED`), they stop their
  sandboxes, and every worker write (start, tool, artifact, report) is refused until it is released. Releasing does not
  revive fenced attempts; the tick requeues the tasks.

## 3. Worker lost (crash, host down, network partition)

Nothing to do for correctness: the lease is not renewed, expires after `JINXED_WORKER_LEASE_TTL_S` (default 30 s) and
the next scheduler tick marks the attempt `LOST`, bumps the fencing epoch and requeues the task (or fails it
`RETRY_LIMIT_EXCEEDED` when `max_retries` is used up). A worker that comes back with the old lease gets 409 everywhere;
its late result is quarantined, never applied. Follow `task-recovery.md` §2 if tasks look stuck.

## 4. Orphaned sandboxes

Each sandbox container carries `jinxed.sandbox=1`, `jinxed.sandbox.worker=<worker id>`,
`jinxed.sandbox.instance=<random per worker process>`, `jinxed.sandbox.owner=<boot id>.<pid ns>.<pid>.<start
time>.<host>` and `jinxed.sandbox.group=<worker name>`, and kills itself after its wall-clock limit (+1 s) even when
the worker died. A restarted worker (same name) removes the containers whose owner process is **provably dead** before
taking work (log: "removed orphaned sandboxes of a dead worker process"); containers of a live or unverifiable
instance (another host, boot or pid namespace) are never touched. To inspect by hand, list **only** labelled sandboxes
and remove them by id — never mass-remove containers on a host that also runs infrastructure:

```sh
docker ps --filter label=jinxed.sandbox=1 --filter label=jinxed.sandbox.group=<worker name> \
  --format '{{.ID}} {{.Status}} {{.Label "jinxed.sandbox.owner"}}'
docker rm -f <id>
```

Per-attempt workspaces are tmpfs mounts under `JINXED_WORKER_WORKSPACE_ROOT`; the worker unmounts and removes them
after each attempt and unmounts stale ones of a crashed process at start-up (`umount <dir>` by hand otherwise).

## 5. Message bus provisioning (control plane)

The JetStream stream and the pull durables (`task-projection`, `message-delivery`) are created by the provisioning
identity only: `pnpm bus:provision` (idempotent; needs `JINXED_NATS_ADMIN_PASSWORD`). The scheduler and the runtime
consumers refuse to start when they are missing. Local development: `pnpm infra:up` generates distinct per-identity
NATS passwords into the gitignored `.env` (`pnpm infra:secrets`; existing values are kept), starts the stack and
provisions the bus. After changing a password in `.env`, recreate the NATS container (`docker compose up -d nats`).

## 6. Multi-provider worker pools, subscription CLIs & MCP Bridge (Track M2.5 / ADR-0026)

Workers support all 14 harnesses without placing raw API keys or control-plane DB/NATS/S3 secrets in worker envs:

- **Cloud API & local inference workers (`ModelApiHarness`):** Enroll with `harness` in
  `anthropic-api | openai-api | gemini-api | ollama | vllm | openai-compat`, `executionMode: "proxy_api"`,
  and a project-granted `providerConnectionId` (via `/global/providers` and `/projects/{id}/settings`). Model calls
  route through `/api/v1/worker/llm/chat` where the API injects encrypted secrets server-side.
- **Operator subscription CLI workers (`operator_cli_session`):** Non-production only (`JINXED_PROFILE` ≠ `production`,
  explicit `operatorTermsAck: true`, project `allowOperatorAttested: true`). Supports `claude-code`, `codex`,
  `antigravity`, `gemini-cli`, `pi`, and `opencode` using the operator's local unmodified CLI session (`--setting-sources
user --strict-mcp-config` for Claude Code; no OAuth cookie/token scraping). Optionally set `supportedRoles` and
  `servesRole: "co_orchestrator"` on the enrollment token for specialized routing across `(co-)orchestration`,
  `blind_reviewer`, `adversarial_reviewer`, and `arbiter`.
- **Interactive IDE / terminal workers (`@jinxed/mcp-bridge`):** Run `jinxed-mcp-worker` over STDIO MCP with a
  `mcp-bridge` / `mcp_bridge` enrollment token to let interactive tools pull leased tasks and submit verdicts.
- **Launching heterogeneous pools:** Copy `docs/runbooks/jinxed-workers.example.json`, export each worker's
  enrollment token into its declared env var (never commit tokens), and run `node scripts/worker-pool.mjs <manifest>`.
