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
   /mTLS and production credentials remain WP-13. The provisioning identity `jinxed_admin` is unrestricted (dev
   config; review round 1).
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

## Amendments — review round 1 (migration 0015)

The independent review (CHANGES_REQUIRED) found 1 blocker, 3 major and 8 minor issues. Decisions taken:

1. **NATS identities (BLOCKER 1, supersedes §4).** Each identity has its own inbox prefix and may subscribe ONLY to
   it (`jinxed_control` → `_INBOX_JXCTL.>`, `jinxed_consumer` → `_INBOX_JXCON.>`; clients set `inboxPrefix`); nobody
   may subscribe to `_INBOX.>`. `jinxed_control` publishes event subjects and reads stream/consumer INFO only — it has
   **no consumer-create right at all** (no push consumers, no `deliver_subject`, no `MSG.NEXT`, no stream admin).
   `jinxed_consumer` may only `INFO`, `MSG.NEXT` and ACK the two named durables. Streams and the pull durables are
   created by the separate provisioning identity `jinxed_admin` (`pnpm bus:provision`, idempotent; also the dev test
   harness identity, replacing `jinxed_test`); the runtime refuses to start when they are missing. Every identity has
   a distinct password, generated per checkout into the gitignored `.env` (`scripts/dev-secrets.mjs`, prefix
   `jinxed-dev-only-`) and handed to NATS through compose environment variables — no password in Git.
2. **Worker results (MAJOR 2).** The stored result is built by the gateway: `{summary, artifacts, rejectedOutputs}`
   from the worker (strict schema; reserved/unknown keys such as `trust`/`provenance`/`usage` are rejected with an
   audited `REPORT_RESERVED_KEY` denial, not silently stripped), plus `trust: 'untrusted'`, `provenance` (worker id,
   attempt id, harness and `fake` from the **enrolled worker record**; the harness is granted by the enrollment token —
   only `fake` exists in WP-05) and the usage rule. Artifact refs must be outputs registered by THIS attempt
   (`jinxed.attempt_output_artifacts`: write grant bound to the attempt session and the caller); anything else is a
   400 with an audited `ARTIFACT_REF_NOT_OF_ATTEMPT` denial.
   **Usage floor rule `worker-usage-floor-v1`:** worker-reported usage is self-reported and not metered by the
   platform, so it never settles BELOW the attempt reservation: a report at or below the reservation (including 0 and
   `null`) charges the reservation in full (`usage_known = false`); only a report above it is charged as reported.
   The stored result records `{reported, charged: 'reservation'|'reported', rule}`. Metered usage arrives with WP-06.
3. **Kill switch on the execution plane (MAJOR 3).** Every lease-bound worker call (lease heartbeat, start, artifact
   submit, tool invoke, report) is refused with 409 (audited `KILL_SWITCH_ENGAGED`) while the project's switch is
   engaged; `lease_acquire` already refused new leases. In the DB: lease extension and worker artifact/version inserts
   raise `JX409` (triggers, whatever the session scope — they read the switch through the non-app-executable
   `kill_switch_engaged_internal`), and **engaging the switch fences every unfenced ACTIVE attempt of the project at
   once** (`lease_expires_at = now()`). The worker's next lease heartbeat is refused, it aborts and stops its
   sandbox; the tick recovers the task. The app-callable `kill_switch_engaged` answers only for the project in scope
   (NULL otherwise, which the gateway treats as engaged).
4. **Enrollment tokens (MAJOR 4).** `GET /projects/{id}/worker-enrollment-tokens` (metadata only: never the secret or
   its hash) and `DELETE …/{tokenId}` (If-Match token version, audited `project.workers.enrollment_token_revoke`;
   used/revoked tokens → 409) for project owners/admins. `worker_enroll` re-checks at **redemption** that the issuer is
   still an org member holding `project_owner`/`project_admin` (unrevoked) on every project of the token; otherwise
   the generic `enrollment refused` (403).
5. **Worker environment and transport (MINOR 5, 11).** The worker refuses any `JINXED_NATS_*`, `NATS_*`,
   `JINXED_S3_*`, `AWS_*`, `JINXED_DB_*`/PG variables and every credential-shaped name (`…PASSWORD`, `…SECRET`,
   `…TOKEN`, `…API_KEY`, `…PRIVATE_KEY`, `…CREDENTIALS`, with `_FILE`) except its own enrollment token. The gateway URL
   must be `https`; plain `http` only to a loopback host in the `development`/`test` profile (no profile = production).
   Log redaction masks `jxe_`/`jxw_` tokens in any value.
6. **Sessions (MINOR 6).** The agent rotates its session between attempts when less than a third of its lifetime, or
   less than the longest attempt that may start now, is left. A 401 on any call is a lost session; during an attempt
   it is a lost lease (sandbox stopped, attempt abandoned), and `run()` ends with `sessionLost` (`apps/worker` exits 2
   for its supervisor to re-enroll).
7. **Orphan reaping (MINOR 7, supersedes the `host` label of §8).** Containers carry `jinxed.sandbox.worker` (enrolled
   worker id; the sandbox refuses to run before `bind`), `jinxed.sandbox.instance` (128 random bits per worker
   process), `jinxed.sandbox.owner` (`<boot id>.<pid ns>.<pid>.<start time>.<host>`) and an informational
   `jinxed.sandbox.group`. `reapOrphans` removes a container only when its owner process is **provably dead** — same
   kernel boot, pid namespace and host, and the pid gone or reused (different start time) — and it is not the calling
   instance's own. Live or unverifiable instances (other host, other boot or namespace, malformed label) are never
   touched. Scope is "this worker id OR this group": a restarted worker process re-enrolls with a NEW worker id, so a
   pure worker-id scope would never find its predecessor's containers; safety comes from the liveness proof, not from
   the group name. Containers of a dead owner on another host end through the in-container kill timer and `--rm`.
8. **Workspace limits (MINOR 8).** Every attempt workspace is its own tmpfs mount (`size=` quota, default 256 MiB,
   `nr_inodes=4096`, `nosuid,nodev,noexec`, mode 0700); mounting failure refuses the attempt (fail closed); `init()`
   unmounts stale workspace mounts of a crashed worker. Containers add `--ulimit fsize` (largest single file). The
   workspace base directory defaults to `/var/lib/jinxed-worker/workspaces`; shared temp dirs are refused outside the
   test profile. tmpfs pages count against host memory — size the quota with the worker's memory budget.
9. **Process tier (MINOR 9).** Each run gets a fresh uid from a reserved range (600000–665535, no real accounts),
   `RLIMIT_NPROC` (per uid, i.e. per run, default 64) and owns its workspace; after the run (and on cancel) every
   process of that uid is SIGKILLed (`kill -9 -1` executed as that uid), so children that left the process group with
   `setsid` die too. `collectOutputs` opens the workspace and `out/` once with `O_DIRECTORY|O_NOFOLLOW` and does all
   further lookups through the open directory descriptor (`/proc/self/fd/<fd>/<name>`), opens files with
   `O_NOFOLLOW|O_NONBLOCK` and verifies device/inode — a component swapped for a symlink during collection cannot
   redirect a read. The process tier stays unavailable to API tasks by default (`min_sandbox_tier = container`).
10. **Unauthenticated gateway traffic (MINOR 10).** Per source IP and window (default 60 s): the first 5 failures are
    audited individually; further failures are only counted and written as ONE aggregated audit event per IP window
    (`UNAUTHENTICATED_FAILURES_AGGREGATED`, pseudonymous source = truncated SHA-256 of the IP, counts in the payload
    and log); after 30 failures the IP gets 429. Authenticated traffic keeps the global per-IP API limit. (Refined in
    round 2: the block never applies to valid worker sessions; counter scope is an accepted gap.)

Remaining gaps from the list above are unchanged; additionally: the process tier still has no cgroup memory
accounting and reads world-readable host files.

## Amendments — review round 2 (no new migration)

1. **The unauthenticated-failure block never applies to authenticated workers (MAJOR).** Supersedes the "429 before
   any database work" part of round-1 §10: the gateway consults the per-IP block ONLY for requests without a valid
   worker session — no or malformed token and enrollment requests are refused before any database work; a
   well-formed `jxw_` token is looked up first (one indexed SHA-256 lookup, no audit write) and, if it is unknown or
   invalid, refused (429) and counted. A valid session is always served, so anonymous clients behind the same NAT or
   proxy IP cannot starve workers (leases keep renewing). Amplification stays bounded: blocked requests write no
   audit rows (only the per-window aggregate) and the global per-IP API rate limit still caps the lookups.
   Enrollment from a blocked IP waits for the window (enrolled workers are unaffected).
2. **Client IP.** The guard (and the global rate limit) key on Fastify's `req.ip`. Behind reverse proxies set
   `JINXED_API_TRUST_PROXY` to the hop count or the proxies' addresses/CIDRs (validated; default `false` = direct
   connections); otherwise every client behind the proxy shares one budget.
3. **Accepted gap — counter scope.** The unauthenticated-failure counters and the pending aggregates live **in
   memory per API process**: they are lost on restart or crash (suppressed failures of an unflushed window are then
   never audited, only the individually audited first N remain) and are **not shared across replicas** (each replica
   grants its own budget: N replicas → up to N× the per-IP budget and N aggregates per window). A shared store
   (e.g. Postgres/NATS KV) is deferred to WP-12 operations hardening.
4. **Dead-owner proof (MINOR 3).** Only "no such process" (ENOENT/ESRCH on `/proc/<pid>/stat`) or a different start
   time proves the owner dead; any other read failure (EACCES under `hidepid`, EPERM, I/O, unparsable content) is
   `unknown` and the container is never reaped.
5. **Provisioning credential (MINOR 5).** `JINXED_NATS_ADMIN_PASSWORD` is provisioning-only: `loadEnv` takes it from
   `.env` only with `{ provisioning: true }` (`pnpm bus:provision`, the test harness), and the api and scheduler refuse
   to start when it is present in their environment (`assertRuntimeEnv`).

## Accepted gaps — review round 3 (APPROVE; MINOR, not G05 blockers)

- `JINXED_API_TRUST_PROXY` accepts `0.0.0.0/0` / `::/0`, which trusts every hop and lets `X-Forwarded-For` evade the
  per-IP limits. Requires an explicit operator setting; refuse `/0` CIDRs in a later hardening pass (WP-12).
- If the session TTL is shorter than about 1.5 × `maxRunMs`, a long attempt can outlive its session (401 → attempt
  abandoned). Defaults (12 h session, 10 min attempt) are safe; add a config check or mid-attempt rotation (WP-12).
- Under `/proc` mounted with `hidepid=2`/`invisible`, a non-root worker sees ENOENT for other users' processes, which
  the dead-owner proof reads as dead, so a live instance's containers could be reaped. Operators must run the worker
  as root or without `hidepid` until the reaper checks the `/proc` mount options (WP-12).
- A flooder sharing an IP can delay new enrollments from that IP until the window ends (documented behaviour).
- The well-formed-unknown-token path performs one indexed hash lookup even while the IP is blocked (within the
  documented per-IP budget).

## Consequences

Workers never receive DB, broker-admin or storage credentials (`apps/worker` config refuses them; dependency rule).
A compromised worker can act only within the leases of its enrolled projects, for the lifetime of its session, and
only through audited gateway calls. Evidence: `docs/implementation-status.md` › "WP-05 evidence".
