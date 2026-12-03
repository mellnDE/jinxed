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

## 3. Worker lost (crash, host down, network partition)

Nothing to do for correctness: the lease is not renewed, expires after `JINXED_WORKER_LEASE_TTL_S` (default 30 s) and
the next scheduler tick marks the attempt `LOST`, bumps the fencing epoch and requeues the task (or fails it
`RETRY_LIMIT_EXCEEDED` when `max_retries` is used up). A worker that comes back with the old lease gets 409 everywhere;
its late result is quarantined, never applied. Follow `task-recovery.md` §2 if tasks look stuck.

## 4. Orphaned sandboxes

Each sandbox container carries `jinxed.sandbox=1` and `jinxed.sandbox.host=<worker name>` and kills itself after its
wall-clock limit (+1 s) even when the worker died. A restarted worker with the same name removes the remaining ones
before taking work (log: "removed orphaned sandboxes of a previous worker process"). To inspect by hand, list **only**
labelled sandboxes and remove them by id — never mass-remove containers on a host that also runs infrastructure:

```sh
docker ps --filter label=jinxed.sandbox=1 --filter label=jinxed.sandbox.host=<worker name> --format '{{.ID}} {{.Status}}'
docker rm -f <id>
```

Per-attempt workspaces live under `JINXED_WORKER_WORKSPACE_ROOT`; directories of finished attempts are removed by the
worker, leftovers after a crash can be deleted once no sandbox of that worker runs.
