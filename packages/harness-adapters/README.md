# @jinxed/harness-adapters

Harness adapters implement the AgentHarness contract (spec §6.1, `@jinxed/contracts` `harness.ts`).

- **FakeHarness** (WP-05) — a deterministic **FAKE** harness for tests and local development. It never calls a model.
  The scenario is taken from the task goal (`fake-scenario:<name>`; see `FAKE_SCENARIOS`), the fake agent program runs
  inside the worker's real sandbox backend, tool calls go through the mediated tool gateway, usage is reported with
  `source: 'fake'` and `provenance.fake = true`.
- **Native adapters** (WP-06, ADR-0022) — `PiAdapter` (Pi RPC), `CodexAdapter` (Codex exec JSONL),
  `ClaudeCodeAdapter` (Claude Code stream-json) on a shared `NativeHarnessAdapter` base (`src/native/`). Capability validation: **`unverified`** (live G06 BLOCKED — missing credentials); they are locked
  for sensitive work (`gate.ts`, migration 0018) and the worker refuses to start one (`selection.ts`: no worker Secret
  Broker channel yet). Credentials arrive only as one short-lived Secret Broker handle per spawn; the process gets an
  explicit environment and a per-session home. `LocalProcessTransport` is the only spawn site.
- Capability matrix with per-capability evidence: `src/capabilities.ts` (mirrored in
  `docs/integrations/capabilities.md` §5). Contract suite: `tests/support/harness-contract.ts` (mock simulators in
  `tests/contracts`, live in `tests/live`).
