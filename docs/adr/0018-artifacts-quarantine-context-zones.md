# ADR-0018 — Content-addressed artifacts with quarantine; context namespaces with session + zone

- Status: Accepted (production scanner open, operator decision) · Date: 2026-12-02 · Spec refs: §6.3, §8.2, §9.1, §14;
  ADR-0003, ADR-0006

## Decision — artifacts (`@jinxed/artifact-gateway`, migration 0009)

1. **A reference is not a grant.** Reading an artifact needs an active grant (`jinxed.artifact_grants`, optionally
   session-bound, revocable, expiring); project membership — even ownership — is not enough. The uploader gets an
   explicit grant atomically via the definer `artifact_register`. Every read re-checks the grant in the DB.
2. **Content addressing.** Object keys are `orgs/<org>/projects/<project>/sha256/<hash>` (DB CHECK). Writes are
   write-once (`putIfAbsent`); reads go only through the gateway, which re-hashes the bytes and refuses (409, audited)
   on mismatch. The API exposes no presigned or direct object URLs; downloads are `attachment` with a sandbox CSP.
3. **Upload validation and quarantine.** Filename guard (strict ASCII allowlist: no separators, traversal, leading
   dot or control characters; extension must match the MIME type), size limit 5 MiB, MIME allowlist with content
   sniffing (declared type must match; active content such as
   HTML/SVG/script is rejected). Content flagged by the scanner is stored under `…/quarantine/<hash>`, recorded as
   `rejected`, and never served. The development scanner is a labelled FAKE (fixed test marker); the production
   profile refuses to start without a real scanner.

## Decision — contexts (`@jinxed/context-service`)

4. A context namespace is project + agent instance + session + zone (`A_EXECUTION`, `B_BLIND`, `C_ADVERSARIAL`,
   `D_ARBITRATION`). RLS allows reads/writes only with an explicit permission of the calling principal **and** when the
   transaction runs in exactly that session and zone (`jinxed.session_id` / `jinxed.zone` set by `withScope`). There is
   no global memory and no owner bypass. Entries are untrusted data: `verified = false` on insert (DB-enforced),
   provenance mandatory.

5. **Zone exclusivity (review round 1).** A principal cannot hold active context permissions in both `A_EXECUTION`
   and `B_BLIND` of the same project (BEFORE INSERT trigger `context_permission_zone_guard`, migration 0010,
   serialized per project + principal; JX409 → 409). Per-task granularity does not exist yet because contexts carry no
   task subject — **WP-05 obligation:** bind contexts to a task/attempt subject, derive session and zone from the worker
   credential (never from the request) and narrow the exclusivity to the task subject plus its indirect paths (G08).
   **Closed for workers in WP-05 (ADR-0020 §6, migration 0014):** per-subject exclusivity in `lease_acquire` and the
   context zone guard; worker session/zone bound to the current attempt by restrictive RLS — tests
   `tests/security/worker-binding-db.test.ts` › "G05 #4". Indirect paths remain G08.
6. **Session-bound artifact grants via the API.** Read routes accept `sessionId` + `zone` and run the read in that
   session; the DB grant check compares `jinxed.session_id`. Without the selector a session-bound grant is unusable.

## Consequences / gaps

- The session and zone of a human API caller are still declared by that caller (exclusivity per project for untasked
  contexts); worker sessions/zones are bound by the runtime since WP-05 (ADR-0020). An S3 object can be orphaned if the DB transaction fails after upload (content-addressed, unreachable
  without a row; cleanup job is WP-12). No production malware scanner yet (operator decision).
