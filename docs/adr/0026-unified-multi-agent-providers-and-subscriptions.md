# ADR-0026: Unified Multi-Agent Providers, Subscription CLIs, and Collaboration Profiles

- **Status:** Accepted (Track M2.5 implementation; pre-WP-11)
- **Date:** 2026-12-08
- **Supersedes / Extends:** [ADR-0020](0020-worker-runtime-sandbox.md), [ADR-0021](0021-project-orchestration-delegation.md), [ADR-0022](0022-native-harness-adapters.md), [ADR-0023](0023-verification-evidence-arbitration.md)

## Context

Prior to Track M2.5, Jinxed enforced hard architectural restrictions that prevented using real LLMs and multi-agent subscriptions together in a single hub:

1. **API-only / single-credential bottleneck:** `NativeHarnessAdapter` required `credentialRefs.length === 1`, `SessionHomes` forced completely empty home directories, and `ClaudeCodeAdapter` forced `--bare` (ignoring vendor OAuth/keychain sessions).
2. **No HTTP model-API adapters or secret broker storage:** There were no adapters for direct/proxied HTTP model APIs (`anthropic-api`, `openai-api`, `gemini-api`) or local inference engines (`ollama`, `vllm`, `openai-compat`), and `createSecretBroker` only provided `FakeSecretBroker`.
3. **Database & scheduler lock-in to `'fake'`:** Migrations `0016`, `0018`, `0020`, and `0023` constrained `harness` to `('fake', 'pi', 'codex', 'claude-code')`, restricted orchestration and verification roles exclusively to `'fake'`, and leased tasks without matching `harness`, `model_family`, `region`, or `supported_roles`.
4. **Disconnected collaboration loops:** `WorkerAgent` dropped `task.role` and `allowedModels`, verification rejections (`CHANGES_REQUESTED`) did not carry structured `reworkFeedback` back to the next attempt, workers had no HTTP message gateway, and only `standard`/`critical` verification profiles existed (missing lightweight 2-agent `peer_review` and multi-model `council` workflows).
5. **No bridge for interactive subscription IDEs/CLIs:** Agents running inside user-managed terminal sessions or IDE extensions (e.g., Antigravity IDE, Claude Code interactive, Codex CLI, Cursor, Gemini CLI) could not pull leased Jinxed tasks and return schema-validated results via MCP.

## Decision

We establish **Track M2.5: Unified Multi-Agent LLM Hub** with the following binding design:

### 1. Orthogonal Auth, Execution, and Capability Taxonomy

Every provider connection, worker, enrollment token, and agent definition explicitly separates:

- **`harness`**: `'fake' | 'anthropic-api' | 'openai-api' | 'gemini-api' | 'ollama' | 'vllm' | 'openai-compat' | 'pi' | 'codex' | 'claude-code' | 'antigravity' | 'gemini-cli' | 'opencode' | 'mcp-bridge'`
- **`authMode`**: `'fake' | 'api_key' | 'local_no_auth' | 'operator_cli_session' | 'mcp_bridge'`
- **`executionMode`**: `'in_process' | 'proxy_api' | 'headless_cli' | 'interactive_bridge'`
- **`capabilityStatus`**: `'fake' | 'unverified' | 'operator_attested' | 'validated'`

Rule of honesty: no adapter or capability may claim `'validated'` without recorded `pnpm test:live` execution evidence. Self-attested or operator-configured connections default to `'unverified'` or explicit `'operator_attested'`.

### 2. ToS-Compliant Subscription Support & Environment Boundary

Jinxed **never** extracts, scrapes, decodes, or replays third-party OAuth/session tokens from browser cookies, keychains, or vendor config files. Subscriptions participate strictly via:

1. **Unmodified local vendor CLI sessions (`operator_cli_session`)**: Spawns the official vendor CLI (`claude`, `codex`, `agy`, `gemini`, `opencode`, `pi`) as an unprivileged local subprocess under explicit operator attestation (`operator_terms_ack = true`). Strictly permitted only in `'development'` or self-hosted profiles (`personal-local` / `operator-selfhosted`), and **fail-closed refused** when `profile === 'production'` (multi-tenant SaaS).
   - For Claude Code subscription mode, Jinxed omits `--bare` and passes `--setting-sources user --strict-mcp-config` so user authentication works while untrusted workspace `.claude/settings.json` / `.mcp.json` files are ignored.
   - Untrusted repo prompts remain wrapped in data delimiters (`UNTRUSTED_INPUT`) and `outputSecretScan` scans all outputs before persistence.
2. **Pull-based MCP Bridge (`mcp-bridge`)**: Exposes `jinxed-mcp-worker` (`@jinxed/mcp-bridge`) over STDIO MCP using a normal scoped `WorkerGatewayClient` token, allowing any IDE or interactive CLI session to pull tasks, access `reworkFeedback`, exchange messages (Zone A only), and submit structured `AgentResult` payloads without exposing DB, NATS, or S3 credentials.

### 3. Credential-Injecting API Proxy & Encrypted Local Secret Broker

- **`EncryptedLocalSecretBroker` (`localenc://`)**: Encrypts org-scoped API keys using AES-256-GCM under a dedicated local master key (`JINXED_LOCAL_SECRET_KEY`), storing encrypted envelopes outside Postgres/Git and returning redacted handle references only.
- **`provider_connections` & `project_provider_grants`**: Organization-wide central provider pool (`api_key` or `local_no_auth` endpoints for Ollama/vLLM) with per-project least-privilege grants, model allowlists, region metadata, and write-only secret rotation/revocation.
- **Control-plane LLM Proxy (`/api/v1/worker/llm/*`)**: Workers and sandboxes **never** receive raw API keys. `ModelApiHarness` and API-key CLI modes (`proxy_api`) call the control-plane gateway (`chat` or scoped short-lived `proxy-token` for CLIs expecting Anthropic/OpenAI/Gemini base URLs). The gateway enforces org/project grants, SSRF checks (with explicit loopback/private allowlisting only for configured local `ollama`/`vllm`/`openai-compat` base URLs), secret redaction, and `actual` usage metering into `budgets`.

### 4. Least-Privilege & Trust Gates in Postgres (Migrations `0032`–`0035`)

- Database gates (`harness_task_eligible`, `worker_enrollment_token_create`, `agent_definitions`) allow `'fake'`,
  `'validated'`, and explicit project opt-in `'operator_attested'` (`projects.allow_operator_attested = true`).
- `lease_acquire` performs capability-aware routing matching `agent_instances.harness`, `model_family`, `region`,
  `supported_roles`, and cross-family verification independence (ensuring independent reviewers never collide with
  the executor's `worker_id` or `model_family` when cross-family separation is required).
- **Full subscription & bridge parity:** Every Jinxed orchestration/verification role (`primary_orchestrator`,
  `co_orchestrator`, `executor`, `blind_reviewer`, `adversarial_reviewer`, `arbiter`) and Zone A worker-to-worker
  messaging works identically with `operator_cli_session` subscription CLIs and `@jinxed/mcp-bridge` workers as
  with `ModelApiHarness` API/local workers.

### 5. Iterative Correction Loops, Profiles & Web UI (Migration `0036`)

- **`reworkFeedback` in `TaskBrief`:** On `CHANGES_REQUESTED`, verification extracts structured `summary`,
  `reviewRound`, `previousAttemptId`, `blockerClaims`, `suggestedFixes`, and `reviewerNotes` and attaches them to
  the retry task brief so the next attempt sees concrete feedback.
- **Zone-aware Worker Messaging (`/api/v1/worker/messages/{send,poll,ack}`):** Executors and planners in Zone A can
  exchange brokered messages; Zone B blind/adversarial tasks are hard-denied (`403 ZONE_BLIND_DENIED`).
- **Verification Profiles:** Alongside `standard` and `critical`, projects support:
  - `peer_review`: Lightweight iterative peer-review rework workflow (`max_review_rounds` default `3`, max `5`).
  - `council`: Multi-model critique panel spawning `council_size = 3` distinct Zone C adversarial seats with
    1-seat-per-principal conflict guards and 2-of-3 majority consensus arbitration.
- **Web Command Center (`apps/web`):** Exposes `/global/providers` (central provider connections + write-only keys +
  live/catalog model probing), project provider grants and `allowOperatorAttested` toggle, 14-harness agent/token
  forms, and `peer_review`/`council`/rework feedback inspection.

## Consequences

- **Positive:** One central Jinxed hub orchestrates cloud API models, local Ollama/vLLM servers, and operator CLI/IDE subscriptions side-by-side with cryptographic tenancy isolation, audit logging, metering, and structured peer correction.
- **Trade-off / Operational invariant:** `operator_cli_session` cannot guarantee container-level filesystem isolation from the vendor CLI auth state in local mode; this is explicitly scoped out of multi-tenant `'production'` SaaS and mitigated via `--strict-mcp-config`, tool allowlists, `outputSecretScan`, and explicit operator acknowledgment.
- **Follow-up:** Live integration gate `G06` becomes modular across provider families so users can validate whichever adapters they have keys/CLIs for.
