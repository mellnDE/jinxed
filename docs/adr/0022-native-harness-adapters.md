# ADR-0022 — Native harness adapters (Pi, Codex, Claude Code), capability evidence and gating

- Status: Accepted (WP-06, REVIEW; live G06 BLOCKED — missing operator credentials) · Date: 2026-12-04 · Spec refs:
  §5.3, §6.1, §6.2, §8.1, §18 WP-06 (G06), §19, §21
- Related: ADR-0007 (secret manager), ADR-0020 (worker runtime, sandbox tiers), ADR-0021 (orchestration; its accepted
  gap "Primary/Co bindings to unverified definitions are not gated → revisit in WP-06" is closed here)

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
   revoked immediately. Material is never stored on the session, never in argv, never logged; event and final-message
   text is scrubbed of it while the process lives.
5. **Native permission modes, no bypass.** Pi: built-in `bash` disabled (`--tools read,grep,find,ls,edit,write`),
   extensions/skills/templates/themes/context files off, extension UI dialogs always answered `cancelled`. Codex:
   `--sandbox workspace-write` (executor) / `read-only`, `approval_policy="never"`, network off, web search disabled;
   a `web_search`/MCP item fails the session. Claude Code: `--permission-mode dontAsk`, explicit `--allowedTools`
   (Read/Grep/Glob/Edit/Write) and `--disallowedTools` (shell, web, Task/Agent subagents); `system/init` must confirm
   `dontAsk` and no disallowed tool, subagent frames fail the session. Bypass fragments (`dangerously`, `bypass`,
   `danger-full-access`, `yolo`, `network_access=true`, …) are refused before any process exists.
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
   ADR-0021 gap), and `lease_acquire` hands a worker that did not enroll with the fake harness only non-sensitive tasks.
8. **Worker selection.** `JINXED_WORKER_HARNESS` defaults to `fake`. A real adapter requires a non-production profile
   (while `unverified`), `JINXED_WORKER_NATIVE_MODE=dedicated-host`, an absolute binary, a worker Secret Broker and a
   registered ref — the worker has no Secret Broker channel yet, so a real kind refuses to start (all reasons listed).
9. **Contract suite.** `tests/support/harness-contract.ts` is one suite run twice: against deterministic MOCK protocol
   simulators through the real transport (`tests/contracts/native-harness-contract.test.ts`, plus protocol fault cases)
   and against the real CLIs (`tests/live`, `pnpm test:live`) after a READY preflight. Passing the mock suite is not
   capability evidence.

## Accepted gaps (WP-06)

1. **Live G06 BLOCKED** — no operator-approved accounts/keys; every capability stays `unverified`
   (runbook `docs/runbooks/live-harness-g06.md`).
2. **Local native mode only.** The jinxed sandbox tiers refuse egress (ADR-0020), so a real CLI cannot run inside a
   jinxed sandbox yet, and the worker has no Secret Broker channel → real adapters are not runnable by the worker
   (fail closed). Running them needs a dedicated host/VM (§8.1) and a provider-egress design (WP-12).
3. **The provider key is visible to the agent process.** It is in the child's environment, so the agent's own read
   tools could read it (e.g. `/proc/self/environ`) and could encode it in output; scrubbing matches the exact value
   only. Mitigation today: dedicated, low-limit keys per adapter (runbook). Proper fix: a credential-injecting provider
   proxy so no key enters the agent process.
4. **Native tools are not mediated** by the jinxed tool gateway and native isolation is unverified (Pi has no
   permission system; read tools may read outside the workspace on a local host) → `mediatedTools: false`,
   `isolationMode: unverified`, locked for sensitive work by all four gate layers.
5. **Process-group kill** does not reach a descendant that calls `setsid`; on a dedicated host the VM/container
   boundary must contain it.
6. **Usage is provider/CLI self-reported** (`estimated`), not metered.
7. **Resume checkpoints** are HMAC-bound to session/org/project/provider session with a per-adapter-instance key
   (in-memory): resume works only within the same adapter instance.
8. **Unverified protocol details** (to confirm live): Pi `--session <id>` resume form, Codex `exec … resume <id>`
   argument order and `--experimental-json` stability, Claude `--bare` and the `init.permissionMode` field.
9. **The lease gate trusts the worker's harness declaration** at enrollment (operator infrastructure, ADR-0020); the
   worker re-applies the gate itself.
