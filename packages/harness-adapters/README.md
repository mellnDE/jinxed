# @jinxed/harness-adapters

Harness adapters implement the AgentHarness contract (spec §6.1, `@jinxed/contracts` `harness.ts`).

- **FakeHarness** (WP-05) — a deterministic **FAKE** harness for tests and local development. It never calls a model.
  The scenario is taken from the task goal (`fake-scenario:<name>`; see `FAKE_SCENARIOS`), the fake agent program runs
  inside the worker's real sandbox backend, tool calls go through the mediated tool gateway, usage is reported with
  `source: 'fake'` and `provenance.fake = true`.
- Real harnesses (Claude Code, Codex, …) are WP-06 and are **not implemented**.
