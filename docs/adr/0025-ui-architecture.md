# ADR-0025 — Command center UI: server-rendered BFF, authorized read models, per-project live feed

- Status: Accepted (WP-09, REVIEW — independent review pending) · Date: 2026-12-05 · Spec refs: §16.1–16.4,
  §18 WP-09 (G09), §20 T-002, T-015
- Related: ADR-0003 (RLS), ADR-0005 (dev authenticator), ADR-0015 (org directory, membership-only content),
  ADR-0016 (four-eyes governance), ADR-0018 (memory bound to the agent session), ADR-0023 (blind isolation),
  ADR-0024 (git API)

## Context

WP-09 adds the Global Command Center, the Project Command Center and Deep Inspection. The UI must show only real API
data. It must keep unknown, estimated and actual figures apart and never present a missing integration as available.
It must not leak one project's data into another's view, block unauthorized deep links, and bind every approval to the
exact action. Spec §16.4 states that the UI is not a security boundary.

## Decision

1. **Server-rendered BFF (Next 15 App Router).** Every page is a React Server Component that calls the typed API
   client per request with the caller's identity (`cache: 'no-store'`, routes `force-dynamic`, `Cache-Control:
no-store` on every non-static response). The browser never holds an API credential and there is no client data
   cache. Request-scoped `React.cache` memoises the overview and project loads within one render only.
2. **Mutations are server actions** (`app/lib/actions.ts`) that forward to the API with Idempotency-Key and If-Match.
   Results return as fixed codes in the redirect URL (`?ok=` / `?error=&reasons=`), validated against fixed patterns
   and rendered from fixed text maps, never as free text. One-time secrets (enrollment tokens) go to `useActionState`
   only, never into a URL.
3. **Authorized read models (additive v1 endpoints)**, all server-authorized and inheriting RLS and the blind
   policies:
   - `/global/overview`: member-project aggregates; org owners/admins also see directory metadata with `aggregates:
null`. Totals cover member projects only. It includes the caller principal id so the UI can disable
     self-approval.
   - `/global/activity` and `/global/sessions`.
   - `/projects/{id}/sessions` and `/projects/{id}/sessions/{sid}` (Deep Inspection: timeline, tools, message metadata,
     context, artifact metadata, usage, verification; no payloads, no tool parameters, no reasoning).
   - `/projects/{id}/task-graph`.
   - `/projects/{id}/audit/events` (owner/admin/auditor; no details).
4. **Scope isolation.**
   - The project layout validates the id and loads the project as the caller. An unknown or unauthorized id becomes
     `notFound()`: an HTTP 404 identical for both, rendered before any child page.
   - Children are keyed by project id.
   - The scope switcher performs a full document navigation (`window.location.assign`, not a client router
     transition), so no client state, Router Cache entry or open stream of the previous project survives and the shell
     is rendered afresh. The G09 gate asserts it with a window marker that must not survive the switch.
   - Client Router Cache: every page is `force-dynamic`; `experimental.staleTimes.dynamic` is pinned to 0 in
     `next.config.ts` (the Next 15 default, made explicit because the gate runs `next dev` only and a production-build
     default change must not silently re-enable RSC reuse). `static` stays at the framework minimum (30 s) and only
     affects fully static routes (not-found, icon).
   - Soft navigation inside one project keeps the project layout (header with lifecycle, autonomy, kill switch) from
     the previous render; it is re-rendered on a full load, after every server action (the action redirect re-renders
     the route) and on `router.refresh()` from the live feed. Page content is always re-read; the header may lag by
     one live event at most. Accepted for an operator console.
5. **Live updates.**
   - A same-origin SSE proxy (`/api/stream/projects/{id}`) adds the identity server-side and forwards a validated
     `Last-Event-ID` for gap-free reconnects.
   - It passes through the API's `end` frames (`scope_revoked`). The API re-checks membership on every poll.
   - The client feed drops frames of foreign projects and shows a stale indicator after 8 s disconnected.
   - Stream cap: the proxy opens one upstream stream per browser stream, and the API caps open streams per principal
     (`maxStreamsPerPrincipal`, default 5; excess → 429 `RATE_LIMITED`, passed through). The proxy has no cap of its
     own; a per-instance cap is part of WP-12 rate limiting.
   - Events are ordered by numeric `seq` (a text-alias ordering bug re-sent events until WP-09 review round 1).
   - It triggers a debounced `router.refresh()`, so data and permissions are re-read from the server rather than
     patched on the client.
6. **Design system.**
   - Tokens are CSS variables (the §16.1 palette, dark first).
   - Statuses always carry a glyph and text.
   - Explicit states exist for loading, empty, error, permission-denied, offline, stale and unavailable.
   - Provenance badges: FAKE, DEV, UNVERIFIED, ESTIMATED, ACTUAL, UNKNOWN.
   - ACTUAL is claimed only when at least one run reported usage; otherwise the figure is UNKNOWN, and a sum over
     reported runs alongside unknown ones is marked "partial: N unknown".
   - Destructive switches (kill switch) are two-step: a confirmation with a required, audited reason.
   - Mutation forms render their Idempotency-Key once per server render, so a resubmit replays instead of acting
     twice.
   - A mode banner shows "Real API data" and the DEV identity/profile.
7. **Honest unavailability.** Backend surfaces that do not exist render an `Unavailable` state naming the owning WP or
   the reason. Git returns 503 `GIT_NOT_CONFIGURED`, rendered as "Git integration unavailable" with write buttons
   disabled and the reason shown.
8. **G09 gate.**
   - Playwright drives `next dev` (dev identities exist only outside production builds) in its own build directory
     against the real API, Postgres and docker-sandboxed FAKE workers (`tests/e2e`).
   - It is a mandatory `ci:check` step. axe-core WCAG A/AA serious or critical findings, and any console error, fail
     it.

## Consequences

- Each navigation costs API round trips; acceptable for an operator console and it keeps permissions always fresh.
- The gate needs docker and the compose Postgres; it runs in about 2–3 minutes.
- The e2e stack runs the scheduler without the NATS outbox relay (the bus path is covered by the chaos suite).

## Gaps (honest; owners in parentheses)

- No security findings, scans or audit checkpoint status in the UI (WP-11).
- Provider price table and model context-window usage are unknown and shown as such.
- Message bodies and tool parameters are withheld (no raw-payload grant flow).
- Memory entries are not readable (session-bound RLS).
- Git is unavailable without a provider (G10b BLOCKED).
- Org users, teams and policy editing, notifications and maintenance windows are not editable yet.
- _(Superseded by Track M2.5 / ADR-0026)_ Historically in WP-09 native harnesses were shown disabled (`G06 BLOCKED`);
  M2.5 adds [`/global/providers`](../../apps/web/app/global/providers/page.tsx), project provider grants &
  `allowOperatorAttested` settings, 14-harness agent/token forms, and `peer_review`/`council`/`reworkFeedback` views.
- No production identity in the web app: outside development the UI shows "not signed in" (WP-12 OIDC).
- The task graph caps at 500 nodes.
- Portfolio progress counts all tasks of a project, including internal verification and orchestration tasks (labelled
  as such); a root/user-task count needs an additive read-model field.
- Blind reviewers: project-level figures without task linkage (root budget totals, active agent instances, workers)
  stay visible to a pending blind reviewer; they carry no subject content (pinned by
  `tests/isolation/read-models-blind.test.ts`).
- Blind approvers (review round 2, m1): an approver who is also a pending blind reviewer of the task neither sees
  nor can decide that task's approvals (RLS hides them; `approval_decide` refuses with the same 404, migration 0030).
  Such approvals need another approver until the blind report is locked. Revoking is refused the same way
  (`approval_revoke`, migration 0031).
- Governance payload size (review round 2, m2): a governance action (`policy.modify`, `autonomy.modify`) whose
  canonical payload exceeds 64 KiB is refused (400 `PAYLOAD_TOO_LARGE_FOR_REVIEW`) instead of being approvable on its
  hash alone; every governance approval carries the full preview.
- Idempotency keys (review round 2, m4): reusing a key with a different body is refused with 409 (API and Action
  Broker), never answered with the earlier result.
