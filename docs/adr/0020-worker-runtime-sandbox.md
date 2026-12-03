# ADR-0020 — Worker runtime: enrollment, sessions, worker gateway, sandboxes, runtime-bound zones

- Status: Accepted (WP-05, REVIEW) · Date: 2026-12-03 · Spec refs: §3, §6.1, §7.2, §8.1, §8.2, §9.1, §13, §15, §18 WP-05
- Related: ADR-0006 (sandbox tiers), ADR-0018 (zones, obligation #5), ADR-0019 (G05 gate obligations)

## Context

WP-04 left leases in-process only and listed four G05 obligations: worker↔project binding (ADR-0019 MINOR 5), the
NATS identities (MINOR 7), the attempt limit in `lease_acquire` (round 3) and per-task A_EXECUTION/B_BLIND exclusivity
with runtime-bound session/zone (ADR-0018 #5). WP-05 adds the execution plane: a worker process that runs agent
harnesses in a sandbox and talks to the control plane without holding any control-plane credential.

## Decision

1. **Registry and enrollment (migration 0014).** Workers are org-scoped service principals (`issuer jinxed:worker`).
   A project owner/admin issues a one-time, short-lived enrollment token (`jxe_…`) for an explicit project list and a
   sandbox tier (`POST /projects/{id}/worker-enrollment-tokens`; the secret is shown once, an idempotent replay returns
   `token: null`). The worker redeems it at `POST /api/v1/worker/enroll` and receives a short-lived session
   (`jxw_…`). Only SHA-256 hashes are stored; tokens and sessions are unreadable by the runtime role. Org
   owners/admins drain/undrain/revoke workers (`POST /orgs/{orgId}/workers/{id}/status`, If-Match); project
   owners/admins remove a worker from one project (`DELETE /projects/{id}/workers/{workerId}`). Revocation or removal
   ends the worker's ACTIVE leases at once; the scheduler tick recovers the tasks (`LEASE_LOST`).
2. **Worker gateway.** `/api/v1/worker/*` is a sibling Fastify plugin with its own bearer auth (user credentials are
   refused there, worker sessions are refused on user routes). Session lookup runs as the dedicated worker-gateway
   principal, which can do nothing else; the request then runs as the worker principal with the session id in
   `jinxed.worker_session_id`. Routes: enroll, session rotate, heartbeat (returns ACTIVE/DRAINING), lease acquire,
   lease heartbeat (fenced), start (budget reservation), artifact submit (ArtifactGateway, scan + quarantine, 2 MiB),
   tool invoke (tool gateway: allowlist, lease-granted actions, egress policy, audited), report (usage commit, then the
   task-engine transition; stale results are quarantined). Every denial is audited; if the audit write fails the
   request fails closed (503). Ids in a request are never trusted: every lease route re-derives org/project/attempt
   from the session and the fenced lease.
3. **G05 #1 binding in the DB.** `jinxed.lease_acquire` issues a lease only to the system principal or to a caller
   whose transaction carries a valid session of an ACTIVE worker of the org that is ACTIVE-enrolled for the project and
   whose enrolled tier satisfies the task's `min_sandbox_tier`. Lease use (`caller_holds_lease`,
   `caller_attempt_valid`) requires that same session and an active enrollment. Humans and bare agent principals never
   hold leases. The worker app refuses to start when its sandbox is weaker than the enrolled tier.
4. **G05 #2 NATS identities** (`infrastructure/nats/nats-dev.conf`). `jinxed_control` may publish event subjects and
   the JetStream admin calls it needs (no pull, no delete/purge, no event subscriptions); `jinxed_consumer` (runtime
   consumers, `createRuntimeConsumers`) may only `MSG.NEXT`/`INFO`/ACK its own durables (`*.task-projection`,
   `*.message-delivery`); `jinxed_test` is a dev-only harness identity. There is no anonymous user and **no worker
   identity**: workers reach the platform only through the HTTP gateway.
5. **G05 #3 attempt limit.** `lease_acquire` refuses tasks with `attempt_count > max_retries`; tick step 2c fails such
   QUEUED tasks `RETRY_LIMIT_EXCEEDED`, and `scheduler_due_projects` reports them.
6. **G05 #4 zones.** Tasks carry `zone` and `verification_subject_id` (B_BLIND requires a subject); attempts carry the
   worker and the zone; contexts carry a task subject. A principal that executed subject S never gets a B_BLIND
   attempt/context on S and vice versa (`principal_zone_conflict` in `lease_acquire` and the context zone guard). For
   worker principals the context/memory/artifact session is the CURRENT attempt id and the zone is the attempt's zone
   (restrictive RLS, `worker_session_binding_ok`) — set by the gateway, never by the caller. **Human API callers keep
   the documented WP-03 behaviour**: they declare `sessionId`/`zone`, and exclusivity for untasked (human) contexts
   stays per project (ADR-0018).
7. **Agent runtime (`@jinxed/worker-runtime`, `@jinxed/harness-adapters`).** `WorkerAgent` polls for a lease,
   heartbeats it every TTL/3 and aborts the sandbox on 409/404 (cancellation, revocation, stale fencing), enforces a
   run timer (TIMEOUT), collects outputs, submits artifacts and reports. `AgentHarness` is the adapter interface;
   `FakeHarness` is a deterministic, clearly labelled fake with scenarios success, slow, verification-fail, tool-calls,
   functional, transient, policy, crash, timeout, hang, flood, malformed, injection and malicious. No real LLM and no
   real external writes: the only tool with "egress" (`net.fetch`) is checked by `EgressPolicy` and returns a FAKE
   response.
8. **Sandboxes (strongest feasible here).**
   - **T2 container** (`ContainerSandbox`, default): docker with `--network none --read-only --user 65534:65534
--cap-drop ALL --security-opt no-new-privileges --pids-limit --memory/--memory-swap --cpus 1 --ulimit cpu/core
--ipc none --tmpfs /tmp:noexec`, `--init`, a pinned image by digest with `--pull never`, the workspace as the
     only writable bind mount and the tools read-only. An in-container `timeout -s KILL` survives a crash of the worker
     process; containers carry `jinxed.sandbox.host=<worker name>` and a restarted worker reaps orphans.
   - **T1 process** (`ProcessSandbox`): `unshare --net` → `setpriv` (uid/gid 65534, no groups, no_new_privs) →
     `prlimit` → `timeout --signal=KILL`, detached process group. Needs root on Linux.
   - Common: argv arrays only (shell interpreters with `-c` refused), environment allowlist (`HOME PATH LANG TZ
NODE_ENV JINXED_AGENT_*`), per-attempt workspace (0700, owned by the sandbox user, under a 0711 root), host-side
     output collection that refuses symlinks, hardlinks, non-regular files, bad names and oversize files. In-sandbox
     egress (`network.mode = egress`) is refused (`SANDBOX_EGRESS_UNSUPPORTED`).

## Known gaps (not claimed as closed)

1. **No T3 (VM) tier**: no KVM in this environment. Containers share the host kernel; a kernel exploit escapes.
2. **Docker daemon is trusted worker infrastructure**: a container-tier worker holds the docker socket (root-equivalent
   on the worker host). The worker host must be dedicated to workers; it never holds control-plane credentials.
3. **Process tier has no filesystem isolation**: the sandbox user can read world-readable host files (tests assert
   only that secrets, `/proc/1/environ`, the workspace parent and writes outside the workspace are denied). The process
   tier is for trusted dev machines only (ADR-0006).
4. **No in-sandbox egress proxy**: network is `none`; controlled egress exists only as the gateway tool `net.fetch`,
   which returns a FAKE response (real fetch arrives with WP-10 executors).
5. **NATS consumer pull rights** are per durable name with any stream (`$JS.API.CONSUMER.MSG.NEXT.*.<durable>`); TLS
   /mTLS and production credentials remain WP-13. `jinxed_test` exists only in the dev config.
6. **App-level `checkLease` does not look at the worker session**; the DB guard does. A report after enrollment
   revocation is therefore refused by the DB (request error, no state change) instead of being quarantined.
7. **Enrollment tier is declared by the issuing human** and checked by the worker itself (refuses to start with a
   weaker sandbox); the control plane cannot attest the worker's real isolation (attestation/mTLS: WP-12/WP-13).
8. **Human API sessions/zones stay caller-declared** with per-project exclusivity for untasked contexts (ADR-0018).
9. **The worker protocol takes no Idempotency-Key** (it is not part of the §15 user API): retries are safe through the
   fenced lease (heartbeat, report), the per-attempt budget key (`attempt:<id>`) and the single-use enrollment
   token. A retried artifact submit after a lost response can store a second, unreferenced output artifact inside
   the same attempt (only the refs in the report are used).
10. The acceptance check is still the WP-04 placeholder (verification profiles are WP-08); usage is the fake 200 tokens.

## Consequences

Workers never receive DB, broker-admin or storage credentials (`apps/worker` config refuses them; dependency rule).
A compromised worker can act only within the leases of its enrolled projects, for the lifetime of its session, and
only through audited gateway calls. Evidence: `docs/implementation-status.md` › "WP-05 evidence".
