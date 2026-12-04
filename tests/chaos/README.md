# Chaos suite (`pnpm test:chaos`, mandatory in `ci:check` since WP-04)

Real child processes (`crash-worker.ts`, `orchestration-crash-worker.ts`, `verification-crash-worker.ts`, the worker
app; spawned without a shell) run one control-plane step against the real
Postgres and NATS JetStream and kill themselves with `SIGKILL` at a fault point; the parent test recovers with fresh
components and checks canonical DB state, the stream and the read model.

| Fault point                                         | Expected recovery                                                                                      |
| --------------------------------------------------- | ------------------------------------------------------------------------------------------------------ |
| scheduler after DB commit, before publish           | next scheduler tick relays every pending outbox row once                                               |
| relay after publish, before PUBLISHED mark          | re-publish dropped by the JetStream duplicate window (Nats-Msg-Id = outbox id); effect once            |
| consumer after effect commit, before ack            | redelivery hits the inbox row → `duplicate`, no second effect                                          |
| lease holder mid-task                               | lease expires, task retried by another holder with a higher fencing token; old holder stale            |
| orchestrator mid-materialisation (WP-07)            | whole tx rolled back (no review row, no step task); fresh loop materialises exactly once               |
| orchestrator after committed tick (WP-07)           | next loops neither lose nor duplicate the plan or its Co task                                          |
| trusted runner after checks, before persist (WP-08) | no runner report persisted; run stays due; a fresh runner persists each check once, task completes     |
| reviewer worker process mid-review (WP-08)          | no review/lock persisted; lease expires, attempt LOST; a fresh reviewer locks exactly one blind review |

Secrets reach the child only through environment variables, never argv.
