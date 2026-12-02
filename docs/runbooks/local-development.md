# Runbook: local development stack

1. `pnpm infra:up` — starts Postgres (host port 55432), NATS JetStream (54222, monitor 58222) and SeaweedFS
   S3 (58333) with pinned images, then creates the `jinxed-artifacts` and `jinxed-audit-worm` buckets.
   Ports can be overridden via `JINXED_PG_PORT`, `JINXED_NATS_PORT`, `JINXED_S3_PORT`.
2. `pnpm db:migrate` — applies `packages/persistence/migrations/*.sql` with the admin URL; sets the runtime
   role password from `JINXED_DB_APP_PASSWORD`. Modified, already-applied migrations abort the run.
3. `pnpm db:seed:test` — deterministic fictional fixtures (refused in production).
4. Check readiness: `curl -s localhost:4000/health/ready` → `200 {"status":"ready",…}`; with a dependency
   down → `503 {"status":"not_ready",…}`.
5. Reset: `docker compose down -v` deletes all local volumes (synthetic data only).

Troubleshooting: if Docker is not running, start the daemon; integration suites fail (not skip) without
infrastructure, by design.
