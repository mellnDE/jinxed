# Runbook — live harness validation (G06)

Status: **G06 live BLOCKED (missing credentials)** — no operator-approved provider accounts exist in the development
environment. This runbook is what an operator does to unblock it. Agents never create, request or paste keys.

## What G06 needs

Three core native harnesses (`pi`, `codex`, `claude-code`) passing the WP-06 contract suite against dedicated accounts
that an authorized operator explicitly approved for automated use (spec §21). Anything less stays BLOCKED.
Track M2.5 additionally extends `scripts/live-preflight.mjs` to inventory optional CLI adapters (`antigravity`,
`gemini-cli`, `opencode`), Cloud API env vars (`ANTHROPIC_API_KEY`, `OPENAI_API_KEY`, `GEMINI_API_KEY`), and local
inference endpoints (`OLLAMA_BASE_URL`, `VLLM_BASE_URL`).

## Operator inputs

| Input                                                           | Value                                                                                                                         |
| --------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------- |
| `JINXED_LIVE=1`                                                 | explicit opt-in (without it no live test exists and nothing calls a provider)                                                 |
| `JINXED_LIVE_ACCOUNT_APPROVAL`                                  | reference of the approval for the dedicated accounts (ticket/decision id; recorded in the evidence)                           |
| `JINXED_LIVE_PI_BIN`                                            | absolute path of the pinned `pi` CLI (`@mariozechner/pi-coding-agent`, interface per `docs/integrations/capabilities.md` §5)  |
| `JINXED_LIVE_CODEX_BIN`                                         | absolute path of the pinned `codex` CLI (0.173.x, the version the SDK interface was read from)                                |
| `JINXED_LIVE_CLAUDE_CODE_BIN`                                   | absolute path of the pinned `claude` CLI (stream-json I/O)                                                                    |
| `JINXED_LIVE_ANTIGRAVITY_BIN` / `_GEMINI_BIN` / `_OPENCODE_BIN` | optional M2.5 native CLI binaries (`antigravity`, `gemini-cli`, `opencode`)                                                   |
| `JINXED_LIVE_CREDENTIALS_FILE`                                  | absolute path of a JSON file, mode `0600`, owner = the test user: `{"pi": "<key>", "codex": "<key>", "claude-code": "<key>"}` |
| `JINXED_LIVE_MODEL_PI` / `_CODEX` / `_CLAUDE_CODE`              | optional model ids (default: the CLI's default)                                                                               |
| `JINXED_LIVE_PI_KEY_ENV`                                        | optional: variable the Pi key is delivered in, `ANTHROPIC_API_KEY` (default) or `OPENAI_API_KEY` (OpenAI path; set a model)   |

Key requirements: one **dedicated** API key per adapter for CI/G06 `validated` status (Pi: Anthropic or OpenAI key;
Codex: `CODEX_API_KEY`; Claude Code: `ANTHROPIC_API_KEY`); a low spend limit and short expiry. Note: for non-production
operator setups, Track M2.5 (ADR-0026) separately allows official local subscription CLIs via `operator_cli_session`
under `operator_attested` opt-in (`operatorTermsAck: true`), but automated `validated` G06 promotion strictly uses
this dedicated live gate. The CI key is placed in the harness process's environment and the agent can read it (ADR-0022
gap 3) — never use a key without spend limits.

## Procedure

1. Run on a dedicated host or VM (spec §8.1 local native mode) — not a shared developer machine. Provider egress must
   be allowed from that host; the jinxed sandbox tiers do not provide it.
2. Install the three CLIs at pinned versions; note `--version` output.
3. Write the credentials file with an editor that does not keep backups, `chmod 600`, never commit it, never `cat` it.
4. Export the variables above in the shell (values of keys never on the command line), then run `pnpm test:live`.
5. `scripts/live-preflight.mjs` runs first and writes `artifacts/test-reports/live-g06-preflight.json`
   (`READY`/`BLOCKED`, missing input NAMES only). Exit 3 = BLOCKED. Only READY runs
   `vitest --project live` (`artifacts/test-reports/junit-live.xml`).
6. Evidence: copy both reports to `docs/evidence/` with the commit SHA and the approval reference. Then — and only then
   — a reviewed code change may move a capability from `unverified` to `validated` in
   `packages/harness-adapters/src/capabilities.ts`, citing the evidence (ADR-0022 decision 6). Sensitive work stays
   locked until tools are mediated and isolation is verified as well.
7. Afterwards: revoke or rotate the keys, delete the credentials file, remove the session root (`/tmp/jx-wp06-*`).

## Failure handling

- Preflight BLOCKED → fix exactly the listed inputs; never edit the preflight or skip it.
- A live case fails → that capability stays `unverified`; record the failure (redacted) in the evidence. Typical:
  protocol detail differs from the documented interface (ADR-0022 gap 8) → adapter fix + mock simulator update + rerun.
- Suspected key leak (key text seen in any output/log) → revoke the key immediately, keep the artifacts private, file an
  incident (runbook "secret canary hit" is WP-12).
