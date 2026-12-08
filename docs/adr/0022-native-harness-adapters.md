# ADR-0022 — Native harness adapters (Pi, Codex, Claude Code), capability evidence and gating

- Status: Accepted (WP-06, REVIEW; live G06 BLOCKED — missing operator credentials) · Date: 2026-12-04 · Spec refs:
  §5.3, §6.1, §6.2, §8.1, §18 WP-06 (G06), §19, §21
- Related: ADR-0007 (secret manager), ADR-0020 (worker runtime, sandbox tiers), ADR-0021 (orchestration; its accepted
  gap "Primary/Co bindings to unverified definitions are not gated → revisit in WP-06" is closed here), ADR-0026 (Track M2.5)

> **Update (ADR-0026 / Track M2.5):** Extends native harnesses with `AntigravityAdapter`, `GeminiCliAdapter`, and
> `OpenCodeAdapter` alongside `PiAdapter`, `CodexAdapter`, and `ClaudeCodeAdapter`; adds `ModelApiHarness` with
> credential-injecting `/api/v1/worker/llm/*` proxy (API keys stay off worker containers); adds non-production
> `operator_cli_session` mode (official unmodified CLI homes, explicit `operatorTermsAck`, refused in `production`);
> and adds explicit `operator_attested` project opt-in (`allow_operator_attested`). Live G06 `validated` status
> remains strictly gated on real recorded live runs.

## Context

WP-05 shipped the worker runtime with a deterministic FakeHarness only. WP-06 must add real adapters for three
harnesses on their documented machine-readable interfaces, deliver credentials only through the Secret Broker, respect
each harness's own permission model, prove the §6.1 contract per adapter, and lock adapters without secure tool
mediation away from sensitive work. No operator-approved provider account exists in this environment (spec §21), so
nothing can be validated live.

## Decision

1. **Interfaces (no provider SDK dependency).** All three adapters speak the CLI's documented JSONL protocol over
   stdio (`docs/integrations/capabilities.md` §5): Pi `pi --mode rpc` (S1), Codex `codex exec --experimental-json` —
   the interface `@openai/codex-sdk` 0.173.0 drives (S3) — and Claude Code `claude --bare -p --input-format/
--output-format stream-json` (S6/S8). The package keeps zero third-party dependencies
   (`tests/security/no-real-integrations.test.ts`).
2. **One shared base (`NativeHarnessAdapter`)** owns everything security-relevant; protocol classes only translate
   frames. Strict LF-only JSONL (1 MiB line cap, objects only); an undecodable/oversized/truncated record, an
   unsolicited response id or a frame of a different provider session fails the session (`malformed_output`) and kills
   the process — nothing is routed elsewhere. Deadline → `timed_out`; terminate kills the process group (SIGTERM →
   SIGKILL) and removes the session tree; optional ops not declared throw `UNSUPPORTED`, never a silent no-op.
3. **Launch.** `LocalProcessTransport` is the single reviewed spawn site: absolute executable, argv array,
   `shell: false`, explicit environment (nothing inherited from the worker), own process group, stderr counted and
   discarded. Every session gets its own HOME/config/state/tmp below `<root>/<org>/<project>/<session>` (0700, fresh,
   no symlinks; `CODEX_HOME`, `CLAUDE_CONFIG_DIR`, `PI_CODING_AGENT_DIR` point inside) — no global login, keychain or
   cross-project state.
4. **Credentials.** Exactly one credential reference per session, resolved with purpose `harness.provider.<adapter>`
   and the session's org/project scope right before a spawn; the handle builds the child's environment once and is
   revoked immediately. Material is never in argv and never logged. _(Corrected in review round 1, MAJOR 1: the earlier
   text "never stored on the session … scrubbed while the process lives" was wrong — clearing the scrub list on process
   exit let the final-message file be written unscrubbed.)_ The material IS held in memory, inside the session's
   `Redactor`, from the spawn until the session is disposed (after every output path — events, error/status events,
   the result, the final-message file — is final; pending workspace writes are settled first). One scrub sink: every
   event value (deep), every result string and the final-message file pass through it; it matches the raw value and its
   JSON / URL / hex / base64 / base64url forms (all three base64 alignments), streamed text goes through a rolling-
   buffer scrubber (a value split across chunks), and a key prefix left at a clip boundary is masked. Defence in depth:
   the worker takes the adapter's `outputSecretScan` detector before terminating the session and scans every collected
   `out/` file before upload; a hit (or no detector) quarantines all outputs — nothing is uploaded — and the attempt
   fails `POLICY_DENIED` / `SECRET_IN_OUTPUT`.
5. **Native permission modes, no bypass.** Pi: built-in `bash` disabled (`--tools read,grep,find,ls,edit,write`),
   extensions/skills/templates/themes/context files off, extension UI dialogs always answered `cancelled`. Codex:
   `--sandbox workspace-write` (executor) / `read-only`, `approval_policy="never"`, network off, web search disabled;
   a `web_search`/MCP item fails the session. Claude Code: `--permission-mode dontAsk`, explicit `--allowedTools`
   (Read/Grep/Glob/Edit/Write) and `--disallowedTools` (shell, web, Task/Agent subagents); `system/init` must confirm
   `dontAsk` and no disallowed tool _before_ any `assistant`/`user`/`result` frame (else `PROTOCOL_NO_INIT`, round 1),
   subagent frames fail the session. Launch argv is checked against a per-adapter ALLOWLIST (exact options, validated
   values, positional shape; round 1 MINOR 6) and an independent denylist (`dangerously`, `bypass`,
   `danger-full-access`, `yolo`, `--full-auto`, `--add-dir`, `--mcp-config`, `--agents`, `--settings`, `--continue`,
   `--api-key`, `--search`, `network_access=true`, …) before any credential is resolved or process exists. Provider
   session ids are validated per adapter before they can reach argv (UUID for Claude/Codex; for Pi
   `[A-Za-z0-9_][A-Za-z0-9_-]{0,127}`); Codex resumes with `resume -- <id>`.
6. **Capability matrix (`capabilities.ts`).** Validation is `fake` (FakeHarness) or `unverified` (all real adapters);
   `validated` is reserved and set nowhere — it requires a reviewed code change citing recorded live G06 evidence.
   Real adapters declare `mediatedTools: false`, `isolationMode: 'unverified'`, `nativeSubagents: false`; usage is
   reported with `source: 'estimated'`, provenance `fake: false`.
7. **Gating (fail closed, four layers, one rule).** A task is non-sensitive only if classification public/internal,
   risk low, no requested capabilities, zone A and no orchestration/reviewer role (missing attribute = sensitive).
   (a) adapter `start` refuses sensitive roles (`LOCKED_SENSITIVE`); (b) the WorkerAgent applies `gateForKind` before
   starting a harness (refusal → `POLICY_DENIED HARNESS_LOCKED_<reason>`), the lease brief carries the server-derived
   attributes; (c) the allocator keeps reviewer roles and sensitive steps off unverified definitions; (d) migration
   0018 in the database: no Primary/Co/reviewer instance and no sensitive task on an unverified definition (closes the
   ADR-0021 gap), and `lease_acquire` hands a worker whose operator GRANT is not the fake harness only non-sensitive
   tasks. Round 1 (MAJOR 3, migration 0020): the operator's grant on the enrollment token (`harness`: fake | pi | codex
   | claude-code, issued by project owner/admin only, audited) is the single source of truth — copied to
   `workers.harness`, used by the DB lease gate and for result provenance; the worker's declaration must equal it at
   enrollment and at every lease (otherwise refused).
8. **Worker selection.** `JINXED_WORKER_HARNESS` defaults to `fake`. A real adapter requires a non-production profile
   (while `unverified`), `JINXED_WORKER_NATIVE_MODE=dedicated-host`, an absolute binary, a worker Secret Broker and a
   registered ref — the worker has no Secret Broker channel yet, so a real kind refuses to start (all reasons listed).
9. **Contract suite.** `tests/support/harness-contract.ts` is one suite run twice: against deterministic MOCK protocol
   simulators through the real transport (`tests/contracts/native-harness-contract.test.ts`, plus protocol fault cases)
   and against the real CLIs (`tests/live`, `pnpm test:live`) after a READY preflight. Passing the mock suite is not
   capability evidence.

10. **Agent-writable trees (round 1 MAJOR 2).** The workspace and the session home are writable by the agent. Every
    adapter write into them (`task.json`, `out/harness-final-message.txt`, the session tree and its owner record) uses
    `writeFileInRoot` / `openDirInRoot`: descriptor-based walk (O_DIRECTORY|O_NOFOLLOW, same device), a non-regular
    target refused, O_EXCL|O_NOFOLLOW temp file renamed over the target — a planted symlink or hard link is never
    written through. Session trees of a crashed worker process are reaped only on proof of a dead owner (boot id, pid
    namespace, pid start time, host — the sandbox reaper's rule), once per adapter instance before its first session.

## Obligations before any production worker wires a native adapter (review round 2, MINOR, latent)

These are not reachable today (gap 2: the worker refuses to select a native adapter), but MUST be closed — with
tests — before gap 2 is closed:

1. Worker abort path: on timeout/lease loss `WorkerAgent` calls `terminate()` (disposes the session) and then
   `getResult()`, which throws `UNKNOWN_SESSION`; `outputSecretScan` returns null. The attempt is never reported as
   TIMEOUT (fails safe: nothing uploaded). Capture result + detector before terminating; run a native adapter through
   this path in the integration suite (`packages/worker-runtime/src/agent.ts:365-366`, `base.ts:516`).
2. `executable.prefixArgs` bypasses the launch allowlist and denylist (`base.ts:815`); apply both checks to the full
   argv or restrict `prefixArgs` to the test profile.
3. The worker-side output scan is opt-in (`agent.ts:402`); selecting a native adapter must require
   `outputSecretScan` (fail closed when absent).

Observations (no action): the rolling scrubber may deliver `output` events after the `usage` event;
`maskDanglingPrefix` can mask a trailing ≥4-character prefix of a secret at stream end (negligible false positives).

## Accepted gaps (WP-06)

1. **Live G06 BLOCKED** — no operator-approved accounts/keys; every capability stays `unverified`
   (runbook `docs/runbooks/live-harness-g06.md`).
2. **Local native mode only.** The jinxed sandbox tiers refuse egress (ADR-0020), so a real CLI cannot run inside a
   jinxed sandbox yet, and the worker has no Secret Broker channel → real adapters are not runnable by the worker
   (fail closed). Running them needs a dedicated host/VM (§8.1) and a provider-egress design (WP-12).
3. **The provider key is visible to the agent process.** It is in the child's environment, so the agent's own read
   tools could read it (e.g. `/proc/self/environ`). Round 1 narrowed what leaks back out: redaction now covers the raw
   value and its JSON/URL/hex/base64/base64url forms, values split across stream chunks and clip boundaries, and the
   worker refuses to upload any output carrying them. NOT covered (residual risk): other transformations (compression,
   encryption, MIME line-wrapped base64, base32, interleaving, a model paraphrasing the key), values < 8 characters, and
   side channels the agent's own tools may have (Codex/Claude network is off natively, unverified live). Mitigation:
   dedicated, low-limit, short-lived keys per adapter (runbook). Proper fix: a credential-injecting provider proxy so no
   key enters the agent process.
4. **Native tools are not mediated** by the jinxed tool gateway and native isolation is unverified (Pi has no
   permission system; read tools may read outside the workspace on a local host) → `mediatedTools: false`,
   `isolationMode: unverified`, locked for sensitive work by all four gate layers.
5. **Process-group kill** does not reach a descendant that calls `setsid`; on a dedicated host the VM/container
   boundary must contain it.
6. **Usage is provider/CLI self-reported** (`estimated`), not metered.
7. **Resume checkpoints** are HMAC-bound to session/org/project/provider session with a per-adapter-instance key
   (in-memory): resume works only within the same adapter instance.
8. **Unverified protocol details** (to confirm live): Pi `--session <id>` resume form and session id format, Codex
   `exec … resume -- <id>` (end-of-options before the id) and `--experimental-json` stability, Claude `--bare` and the
   `init.permissionMode` field.
9. **Closed in review round 1 (MAJOR 3, migration 0020).** The lease gate no longer trusts the worker's
   self-declaration: the operator's grant (enrollment token → `workers.harness`) decides gating and provenance, and a
   declaration that differs from it is refused at enrollment and at lease. Remaining trust: the operator who issues
   the token, and the worker host process actually running the granted harness (ADR-0020 operator infrastructure); the
   worker re-applies the gate itself.
10. **Same-uid local mode (round 1).** In local native mode the CLI runs as the worker's user, so the agent could
    tamper with other session trees or their owner records on that host; the dedicated host/VM per §8.1 (gap 2) is the
    boundary. Session trees without a provable owner are never reaped (fail closed).
