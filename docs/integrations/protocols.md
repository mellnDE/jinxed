# Protocol Notes: A2A, MCP, AX (WP-01)

Status: research snapshot, documentation only. Accessed: **2026-12-02**. Source IDs refer to the register in `capabilities.md`.
**Live validation status: BLOCKED — no operator-approved credentials in this environment; no conformance or interop test has been run.**

`a2a-protocol.org`, `modelcontextprotocol.io` and `useax.dev` were unreachable from this sandbox; specs/docs were read from the official GitHub repositories at the refs below.

## A2A

| Item                      | Finding                                                                                                                                                                                                                                                             |
| ------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Versions seen             | tags `v1.0.0` (`173695755607e884aa9acf8ce4feed90e32727a1`, released 2026-03-12), `v1.0.1` (`3303592588e388e62e0f69f701af531d2f4e3991`, 2026-05-26, spec bug fixes incl. preferring `application/a2a+json` in HTTP binding and TaskStatus values), `v1.1.0-rc` [S16] |
| Spec                      | https://github.com/a2aproject/A2A/blob/v1.0.0/docs/specification.md — Apache-2.0                                                                                                                                                                                    |
| Bindings                  | documented: JSON-RPC 2.0, gRPC, HTTP+JSON/REST; SSE for streaming                                                                                                                                                                                                   |
| Versioning                | documented: `A2A-Version` service parameter; unsupported version → `VersionNotSupportedError`                                                                                                                                                                       |
| Ops relevant to jinxed    | documented: SendMessage, GetTask, ListTasks (cursor pagination), CancelTask, push-notification config ops                                                                                                                                                           |
| SDKs seen                 | npm `@a2a-js/sdk` `1.3.0`, PyPI `a2a-sdk` `1.4.0` (Apache-2.0); Go `github.com/a2aproject/a2a-go/v2 v2.0.0` (via AX go.mod)                                                                                                                                         |
| **jinxed pin (proposal)** | Target A2A **1.0.x** (spec `v1.0.1` patch semantics) for the P1 external gateway; do not adopt `v1.1.0-rc`. Final pin only after contract tests (§2).                                                                                                               |

## MCP

| Item                      | Finding                                                                                                                                              |
| ------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------- |
| Current spec version      | `2026-07-28` (tag `5f5440bb26a62e2cf3440b92da5a667efa03b267`); previous `2025-11-25`, `2025-06-18` [S17]                                             |
| License                   | spec repo transitioning MIT → Apache-2.0; docs CC-BY-4.0 [S17]                                                                                       |
| SDKs seen                 | npm `@modelcontextprotocol/sdk` `1.32.2`, PyPI `mcp` `2.3.0` (MIT)                                                                                   |
| Ecosystem note            | Codex app-server README references an `mcp_2026_07_28` feature flag [S2] → harness support for the newest revision may lag/vary; verify per harness. |
| **jinxed pin (proposal)** | MCP Gateway targets `2026-07-28`, with explicit negotiation fallback to `2025-11-25` only if contract tests pass for both.                           |

## Security caveats (both protocols)

- MCP spec: "descriptions of tool behavior such as annotations should be considered untrusted, unless obtained from a trusted server"; clients **MUST** consider tool annotations untrusted unless from trusted servers; hosts must obtain explicit user consent before invoking tools [S17]. jinxed: tool names/descriptions/annotations are **untrusted input** (prompt-injection vector), never policy; the deterministic Policy Engine decides, not the tool's self-description.
- A2A/MCP are transport/interop standards, not a policy engine, task DB, or security guarantee (§2). Agent Cards / tool lists are advertised claims; authorize every call server-side from jinxed auth context.
- **No conformance claim** for either protocol without independent contract tests (an own-client-to-own-server test is insufficient — AX's own docs make the same point).
- MCP `x-mcp-header` annotations can expose properties as HTTP headers [S17] — review before allowing pass-through.

## AX (summationai/agent-exchange) — findings for ADR-001

Ref seen: tag **`v0.9.0` → commit `b5b11ff8fa5f4b35c29b09b4d15cdcf5307d89d6`** (also HEAD on 2026-12-02); 157 commits shown on GitHub page; docs read from `README.md` and `claude.rc/*.md` in the repo (useax.dev unreachable).

| ADR-001 claim (§2.1)                    | Verdict                     | Evidence                                                                                                                                                                                                                                |
| --------------------------------------- | --------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Local Go broker                         | **Confirmed**               | README "One Go broker serves the local agents"; `go.mod` module `github.com/summationai/agent-exchange`, go 1.24.5                                                                                                                      |
| Unix socket                             | **Confirmed**               | `claude.rc/architecture.md`: "The broker uses a private Unix socket and SQLite WAL"                                                                                                                                                     |
| SQLite WAL                              | **Confirmed**               | same sentence; code `internal/ax/broker.go` opens SQLite with `_journal_mode=WAL&_synchronous=FULL` and checks `PRAGMA journal_mode` = `wal` (`github.com/mattn/go-sqlite3 v1.14.52`)                                                   |
| Names in OS-user scope across repos     | **Confirmed**               | README: "Names work across repositories on the same machine for the same OS user"; architecture: "Names are local to the OS user"                                                                                                       |
| MIT license                             | **Confirmed**               | `LICENSE`: MIT, "Copyright (c) 2026 RC and Agent Exchange contributors"                                                                                                                                                                 |
| Delivery states                         | **Confirmed / refine**      | queued vs. native-accepted vs. acknowledged are distinct; uncertain native acceptance → barrier, no automatic reinjection; connections fenced by lease epoch                                                                            |
| Native harness integrations             | **Confirmed / update list** | Claude Code (MCP + dev Channel), Codex CLI (MCP + private app server), Grok Build, OpenCode (TUI plugin), Antigravity CLI (requires `AX_ALLOW_BYPASS=1`, no idle wake), Pi (native extension, idle wake). Gemini CLI is **not** listed. |
| Tailscale coupling optional             | **Confirmed**               | explicit pairing, messaging grant, pinned mutual TLS; local messaging works without it                                                                                                                                                  |
| Different wake/resume/spawn per harness | **Confirmed**               | per-harness notes in `harnesses.md`; `spawning.md` exists (not read)                                                                                                                                                                    |

Additional AX facts relevant to the bridge decision:

- Live harness exchanges verified by AX only on macOS; **Linux and WSL live exchanges are "unverified"** per AX README.
- New adapters require a source change and rebuild (no plugin packages yet).
- Resource protection is a sampled CPU circuit breaker, not a hard quota; no hard memory/DB size limit; crash isolation pending for Codex/Grok backends.
- AX has an **experimental A2A 1.0 JSON-RPC binding** over Tailscale (`a2a-go/v2 v2.0.0`), explicitly "not a full conformance claim"; streaming, push, files, artifacts unsupported; CancelTask must not claim native termination.
- Single OS-user-wide namespace and shared broker ⇒ incompatible with jinxed project/trust-domain isolation unless one AX instance per project/trust domain (consistent with §2 bridge requirements). ADR-001 decision (AX optional P2 bridge, not core) is unchanged by these findings.

## Track M2.5 implemented protocols (ADR-0026)

1. **Worker LLM Proxy (`/api/v1/worker/llm/chat` & `/api/v1/worker/llm/proxy/*`):**
   - Workers authenticate via session + active leased attempt (`lease.taskId`, `lease.attemptId`, `lease.fencingToken`) or short-lived HMAC proxy tokens (`jxp_`).
   - Control plane resolves `project_provider_grants` + `provider_connections`, decrypts API keys server-side (`EncryptedLocalSecretBroker`), checks SSRF rules, injects vendor headers (`anthropic-api`, `openai-api`, `gemini-api`, or local `ollama`/`vllm`/`openai-compat`), redacts canary echoes, and records `actual` token usage into task budgets.
2. **Operator Subscription CLIs (`operator_cli_session`):**
   - Non-production only (`operatorTermsAck = true`; refused when `JINXED_PROFILE=production`).
   - Invokes unmodified official vendor binaries (`claude`, `codex`, `agy`, `gemini`, `opencode`, `pi`) via `LocalProcessTransport` (`shell: false`, argv-only). Claude Code uses `--setting-sources user --strict-mcp-config` (omitting `--bare`) so user subscription sessions stay available while untrusted workspace `.claude` / `.mcp.json` files are ignored.
3. **Interactive MCP Bridge (`@jinxed/mcp-bridge`, `jinxed-mcp-worker`):**
   - Exposes NDJSON STDIO MCP tools (`jinxed_acquire_task`, `jinxed_submit_result`, `jinxed_send_message`, `jinxed_poll_messages`, `jinxed_ack_messages`, `jinxed_llm_chat`, etc.) backed strictly by `WorkerGatewayClient`. Redacts all `jxs_`/`jxe_`/`jxp_` tokens in error output.
4. **Zone-Aware Worker A2A Messaging (`/api/v1/worker/messages/{send,poll,ack}`):**
   - Delivers lease-scoped A2A messages between Zone A orchestration/execution tasks while hard-denying Zone B blind review tasks (`403 ZONE_BLIND_DENIED`).
