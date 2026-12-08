# @jinxed/harness-adapters

Harness adapters implement the AgentHarness contract (spec §6.1, `@jinxed/contracts` `harness.ts`,
extended by ADR-0026 / Track M2.5):

- **FakeHarness** (WP-05) — deterministic **FAKE** harness for tests and local development (`fake` / `in_process`).
  Never calls a model; usage carries `source: 'fake'` and `provenance.fake = true`.
- **ModelApiHarness (`src/model-api/`)** (Track M2.5) — Cloud API (`anthropic-api`, `openai-api`, `gemini-api`)
  and local/self-hosted inference (`ollama`, `vllm`, `openai-compat`) over the control-plane proxy
  (`/api/v1/worker/llm/chat`), supporting schema-enforced workspace tools (`read_file`, `write_file`, `edit_file`,
  `list_dir`, `search_files`). Workers receive no raw API keys.
- **Native CLI adapters (`src/native/`)** (WP-06 + M2.5, ADR-0022, ADR-0026) — `PiAdapter`, `CodexAdapter`,
  `ClaudeCodeAdapter`, `AntigravityAdapter`, `GeminiCliAdapter`, and `OpenCodeAdapter` on a shared
  `NativeHarnessAdapter` base (`LocalProcessTransport` = single spawn site, `shell: false`, argv only):
  - **`api_key` / `proxy_api` mode:** isolated per-session home with scoped proxy token or short-lived Secret Broker handle.
  - **`operator_cli_session` mode (non-production only, explicit `operatorTermsAck`):** runs unmodified official
    vendor CLI logins (no OAuth token extraction/replay); refused fail-closed in `production` profile.
- **Interactive MCP Bridge:** `@jinxed/mcp-bridge` (`mcp-bridge` / `interactive_bridge`) lets interactive IDE/CLI
  agents pull leases and participate in orchestration, `peer_review`, `council`, arbitration, and Zone A A2A messaging.
- **Capabilities & Gates (`capabilities.ts`, `gate.ts`, `selection.ts`):** live G06 validation remains **BLOCKED**
  without operator-approved credentials, so live adapters start `unverified`; projects may explicitly opt in to
  `operator_attested` (`projects.allow_operator_attested = true`) for orchestration/verification parity. Contract
  suites: `tests/contracts/native-harness-contract.test.ts` (6 mock CLI simulators), `tests/contracts/model-api-harness.test.ts`,
  `tests/contracts/mcp-bridge.test.ts`, and live in `tests/live/`.
