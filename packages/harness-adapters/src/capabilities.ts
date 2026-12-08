import type { HarnessCapabilities } from '@jinxed/contracts';

/**
 * Capability matrix per adapter (WP-06, spec §5.3 / §6.1 / §6.2; docs/integrations/capabilities.md).
 *
 * `validation` is the adapter's overall evidence status:
 *   - `fake`        the deterministic FakeHarness (covered by the repository's contract tests; never a real model);
 *   - `unverified`  a real adapter implemented against DOCUMENTED interfaces and passing the MOCK contract suite
 *                   (protocol simulators), but NOT live-validated — live G06 is BLOCKED without operator-approved
 *                   provider accounts;
 *   - `validated`   reserved for adapters with recorded live G06 evidence. No adapter has it, and nothing in this
 *                   repository can set it (ADR-0022): it requires a reviewed code change that cites the evidence.
 * Every capability carries how it is known: `fake`, `documented` (official source, see docs), `unsupported`
 * (documented as absent, or deliberately disabled by jinxed), `unverified` (not documented / not reachable). `tested`
 * (live) is never used here.
 */
export type CapabilityValidation = 'fake' | 'unverified' | 'validated';
export type CapabilityKnowledge = 'fake' | 'documented' | 'unsupported' | 'unverified' | 'tested';
export type CapabilityName = Exclude<keyof HarnessCapabilities, 'isolationMode'>;

export interface AdapterCapabilityEntry {
  adapterId: string;
  displayName: string;
  /** Integration path (machine-readable interface) the adapter speaks. */
  interface: string;
  /** Version the documentation was read at (live version unverified). */
  documentedVersion: string;
  sources: readonly string[];
  validation: CapabilityValidation;
  capabilities: HarnessCapabilities;
  evidence: Readonly<Record<CapabilityName, CapabilityKnowledge>>;
  notes: readonly string[];
}

export const FAKE_ADAPTER_ID = 'fake';
export const PI_ADAPTER_ID = 'pi';
export const CODEX_ADAPTER_ID = 'codex';
export const CLAUDE_CODE_ADAPTER_ID = 'claude-code';
export const ANTIGRAVITY_ADAPTER_ID = 'antigravity';
export const GEMINI_CLI_ADAPTER_ID = 'gemini-cli';
export const OPENCODE_ADAPTER_ID = 'opencode';
export const REAL_ADAPTER_IDS = [
  PI_ADAPTER_ID,
  CODEX_ADAPTER_ID,
  CLAUDE_CODE_ADAPTER_ID,
  ANTIGRAVITY_ADAPTER_ID,
  GEMINI_CLI_ADAPTER_ID,
  OPENCODE_ADAPTER_ID,
] as const;
export type RealAdapterId = (typeof REAL_ADAPTER_IDS)[number];

export const ANTHROPIC_API_ADAPTER_ID = 'anthropic-api';
export const OPENAI_API_ADAPTER_ID = 'openai-api';
export const GEMINI_API_ADAPTER_ID = 'gemini-api';
export const OLLAMA_ADAPTER_ID = 'ollama';
export const VLLM_ADAPTER_ID = 'vllm';
export const OPENAI_COMPAT_ADAPTER_ID = 'openai-compat';
export const MODEL_API_ADAPTER_IDS = [
  ANTHROPIC_API_ADAPTER_ID,
  OPENAI_API_ADAPTER_ID,
  GEMINI_API_ADAPTER_ID,
  OLLAMA_ADAPTER_ID,
  VLLM_ADAPTER_ID,
  OPENAI_COMPAT_ADAPTER_ID,
] as const;
export type ModelApiAdapterId = (typeof MODEL_API_ADAPTER_IDS)[number];
export const MCP_BRIDGE_ADAPTER_ID = 'mcp-bridge';

function modelApiEntry(
  adapterId: ModelApiAdapterId,
  displayName: string,
  iface: string,
  notes: readonly string[],
): AdapterCapabilityEntry {
  return {
    adapterId,
    displayName,
    interface: iface,
    documentedVersion: '1',
    sources: ['docs/adr/0026-unified-multi-agent-providers-and-subscriptions.md'],
    validation: 'unverified',
    capabilities: {
      streaming: true,
      resume: false,
      interrupt: true,
      mediatedTools: true,
      nativeApprovals: false,
      usage: true,
      artifactExport: true,
      nativeSubagents: false,
      isolationMode: 'external-sandbox',
    },
    evidence: {
      streaming: 'documented',
      resume: 'unsupported',
      interrupt: 'documented',
      mediatedTools: 'documented',
      nativeApprovals: 'unsupported',
      usage: 'documented',
      artifactExport: 'documented',
      nativeSubagents: 'unsupported',
    },
    notes,
  };
}

export const CAPABILITY_MATRIX: Readonly<Record<string, AdapterCapabilityEntry>> = Object.freeze({
  [FAKE_ADAPTER_ID]: {
    adapterId: FAKE_ADAPTER_ID,
    displayName: 'FakeHarness (FAKE, deterministic)',
    interface: 'in-process fake + sandboxed fake agent program',
    documentedVersion: '1',
    sources: ['packages/harness-adapters/src/fake-harness.ts'],
    validation: 'fake',
    capabilities: {
      streaming: false,
      resume: false,
      interrupt: true,
      mediatedTools: true,
      nativeApprovals: false,
      usage: true,
      artifactExport: true,
      nativeSubagents: false,
      isolationMode: 'external-sandbox',
    },
    evidence: {
      streaming: 'unsupported',
      resume: 'unsupported',
      interrupt: 'fake',
      mediatedTools: 'fake',
      nativeApprovals: 'unsupported',
      usage: 'fake',
      artifactExport: 'fake',
      nativeSubagents: 'unsupported',
    },
    notes: ['usage source "fake"; provenance.fake = true'],
  },
  [PI_ADAPTER_ID]: {
    adapterId: PI_ADAPTER_ID,
    displayName: 'Pi Coding Agent',
    interface: '`pi --mode rpc` (strict JSONL commands/responses/events over stdin/stdout)',
    documentedVersion: '@mariozechner/pi-coding-agent 0.73.1 (docs/rpc.md, README.md)',
    sources: ['S1'],
    validation: 'unverified',
    capabilities: {
      streaming: true,
      resume: true,
      interrupt: true,
      // Pi runs its own read/edit/write tools in-process: NOT mediated by the jinxed tool gateway.
      mediatedTools: false,
      // "No permission popups" (S1): no native approval mode.
      nativeApprovals: false,
      usage: true,
      artifactExport: false,
      nativeSubagents: false,
      // Native mode: no jinxed sandbox around the CLI, Pi itself has no isolation (S1 "run in a container").
      isolationMode: 'unverified',
    },
    evidence: {
      streaming: 'documented',
      resume: 'documented',
      interrupt: 'documented',
      mediatedTools: 'unsupported',
      nativeApprovals: 'unsupported',
      usage: 'documented',
      artifactExport: 'unsupported',
      nativeSubagents: 'unsupported',
    },
    notes: [
      'bash tool disabled (--tools read,grep,find,ls,edit,write); extensions/skills/templates/context files disabled',
      'usage from per-message usage on message_end (cost USD → estimated micros)',
    ],
  },
  [CODEX_ADAPTER_ID]: {
    adapterId: CODEX_ADAPTER_ID,
    displayName: 'OpenAI Codex CLI',
    interface:
      '`codex exec --experimental-json` (prompt on stdin, ThreadEvent JSONL on stdout; one process per turn)',
    documentedVersion: '@openai/codex-sdk 0.173.0 (dist/index.d.ts ThreadEvent, exec argv)',
    sources: ['S2', 'S3'],
    validation: 'unverified',
    capabilities: {
      streaming: true,
      resume: true,
      // exec mode: the turn process is terminated (SDK AbortSignal semantics); the thread stays resumable.
      interrupt: true,
      mediatedTools: false,
      // exec mode runs with approval_policy="never" inside Codex's own sandbox policy: no interactive approvals.
      nativeApprovals: false,
      usage: true,
      artifactExport: false,
      nativeSubagents: false,
      // provider-boundary sandbox (read-only / workspace-write) is documented but untested.
      isolationMode: 'unverified',
    },
    evidence: {
      streaming: 'documented',
      resume: 'documented',
      interrupt: 'documented',
      mediatedTools: 'unsupported',
      nativeApprovals: 'unsupported',
      usage: 'documented',
      artifactExport: 'unsupported',
      nativeSubagents: 'unverified',
    },
    notes: [
      'never --dangerously-bypass-approvals-and-sandbox / danger-full-access; network_access=false; web_search disabled',
      '`codex exec --json` event schema of the CLI itself is unverified (source unreachable 2026-12-02); the SDK types are used',
    ],
  },
  [CLAUDE_CODE_ADAPTER_ID]: {
    adapterId: CLAUDE_CODE_ADAPTER_ID,
    displayName: 'Claude Code CLI',
    interface:
      '`claude --bare -p --input-format stream-json --output-format stream-json --verbose` (SDK message JSONL)',
    documentedVersion: 'CLI 2.1.334 / @anthropic-ai/claude-agent-sdk 0.3.334 (sdk.d.ts SDKMessage)',
    sources: ['S6', 'S7', 'S8'],
    validation: 'unverified',
    capabilities: {
      streaming: true,
      resume: true,
      interrupt: true,
      mediatedTools: false,
      // permission mode `dontAsk` + explicit allow/deny tool lists (native permission mode, never bypassPermissions)
      nativeApprovals: true,
      usage: true,
      artifactExport: false,
      // subagents are DISABLED (Task/Agent disallowed); any subagent frame fails the session.
      nativeSubagents: false,
      isolationMode: 'unverified',
    },
    evidence: {
      streaming: 'documented',
      resume: 'documented',
      interrupt: 'documented',
      mediatedTools: 'unsupported',
      nativeApprovals: 'documented',
      usage: 'documented',
      artifactExport: 'unsupported',
      nativeSubagents: 'unsupported',
    },
    notes: [
      'supports api_key (--bare / proxy) AND non-production operator_cli_session (--setting-sources user under operatorTermsAck without OAuth extraction)',
      'usage/cost are client-side estimates (S6) → usage.source "estimated"',
    ],
  },
  [ANTIGRAVITY_ADAPTER_ID]: {
    adapterId: ANTIGRAVITY_ADAPTER_ID,
    displayName: 'Google Antigravity CLI',
    interface: '`agy -p --output-format stream-json --sandbox <mode>` (stream JSONL)',
    documentedVersion: 'CLI 1.x',
    sources: ['S11'],
    validation: 'unverified',
    capabilities: {
      streaming: true,
      resume: true,
      interrupt: true,
      mediatedTools: false,
      nativeApprovals: true,
      usage: true,
      artifactExport: false,
      nativeSubagents: false,
      isolationMode: 'unverified',
    },
    evidence: {
      streaming: 'documented',
      resume: 'documented',
      interrupt: 'documented',
      mediatedTools: 'unsupported',
      nativeApprovals: 'documented',
      usage: 'documented',
      artifactExport: 'unsupported',
      nativeSubagents: 'unsupported',
    },
    notes: [
      'supports API key / proxy-token AND non-production operator_cli_session via operator session home without OAuth extraction',
      'Shell/WebFetch/WebSearch/RunCommand disallowed; any subagent activity fails the session',
    ],
  },
  [GEMINI_CLI_ADAPTER_ID]: {
    adapterId: GEMINI_CLI_ADAPTER_ID,
    displayName: 'Google Gemini CLI',
    interface: '`gemini -p --output-format stream-json` (stream JSONL)',
    documentedVersion: 'CLI 0.1.x',
    sources: ['S9'],
    validation: 'unverified',
    capabilities: {
      streaming: true,
      resume: true,
      interrupt: true,
      mediatedTools: false,
      nativeApprovals: true,
      usage: true,
      artifactExport: false,
      nativeSubagents: false,
      isolationMode: 'unverified',
    },
    evidence: {
      streaming: 'documented',
      resume: 'documented',
      interrupt: 'documented',
      mediatedTools: 'unsupported',
      nativeApprovals: 'documented',
      usage: 'documented',
      artifactExport: 'unsupported',
      nativeSubagents: 'unsupported',
    },
    notes: [
      'supports GEMINI_API_KEY / gateway GOOGLE_GEMINI_BASE_URL AND non-production operator_cli_session',
      'run_shell_command/shell/web_fetch/google_web_search disallowed; any subagent activity fails the session',
    ],
  },
  [OPENCODE_ADAPTER_ID]: {
    adapterId: OPENCODE_ADAPTER_ID,
    displayName: 'OpenCode CLI',
    interface: '`opencode run --format json` (JSONL events)',
    documentedVersion: 'CLI 0.2.x',
    sources: ['S12'],
    validation: 'unverified',
    capabilities: {
      streaming: true,
      resume: true,
      interrupt: true,
      mediatedTools: false,
      nativeApprovals: true,
      usage: true,
      artifactExport: false,
      nativeSubagents: false,
      isolationMode: 'unverified',
    },
    evidence: {
      streaming: 'documented',
      resume: 'documented',
      interrupt: 'documented',
      mediatedTools: 'unsupported',
      nativeApprovals: 'documented',
      usage: 'documented',
      artifactExport: 'unsupported',
      nativeSubagents: 'unsupported',
    },
    notes: [
      'supports API key, local_no_auth (OpenAI-compatible base URL), and non-production operator_cli_session',
      'bash/webfetch/task disallowed; any subagent activity fails the session',
    ],
  },
  [ANTHROPIC_API_ADAPTER_ID]: modelApiEntry(
    ANTHROPIC_API_ADAPTER_ID,
    'Anthropic Messages API (Control-Plane Proxy)',
    'worker-gateway `/api/v1/worker/llm/chat` -> `/v1/messages`',
    [
      'credentials injected only in control-plane proxy; workspace tools strictly PathGuard-confined',
    ],
  ),
  [OPENAI_API_ADAPTER_ID]: modelApiEntry(
    OPENAI_API_ADAPTER_ID,
    'OpenAI Chat Completions API (Control-Plane Proxy)',
    'worker-gateway `/api/v1/worker/llm/chat` -> `/v1/chat/completions`',
    [
      'credentials injected only in control-plane proxy; workspace tools strictly PathGuard-confined',
    ],
  ),
  [GEMINI_API_ADAPTER_ID]: modelApiEntry(
    GEMINI_API_ADAPTER_ID,
    'Google Gemini API (Control-Plane Proxy)',
    'worker-gateway `/api/v1/worker/llm/chat` -> `generateContent`',
    [
      'credentials injected only in control-plane proxy; workspace tools strictly PathGuard-confined',
    ],
  ),
  [OLLAMA_ADAPTER_ID]: modelApiEntry(
    OLLAMA_ADAPTER_ID,
    'Ollama Local / LAN Server (Control-Plane Proxy)',
    'worker-gateway `/api/v1/worker/llm/chat` -> OpenAI-compat /api/tags + /v1/chat/completions',
    ['local_no_auth or optional api_key; SSRF allowlist enforced in control-plane proxy'],
  ),
  [VLLM_ADAPTER_ID]: modelApiEntry(
    VLLM_ADAPTER_ID,
    'vLLM Inference Server (Control-Plane Proxy)',
    'worker-gateway `/api/v1/worker/llm/chat` -> `/v1/chat/completions`',
    ['local_no_auth or api_key; SSRF allowlist enforced in control-plane proxy'],
  ),
  [OPENAI_COMPAT_ADAPTER_ID]: modelApiEntry(
    OPENAI_COMPAT_ADAPTER_ID,
    'OpenAI-Compatible Endpoint (Control-Plane Proxy)',
    'worker-gateway `/api/v1/worker/llm/chat` -> `/v1/chat/completions`',
    ['SSRF allowlist and HTTPS (in production) enforced in control-plane proxy'],
  ),
  [MCP_BRIDGE_ADAPTER_ID]: {
    adapterId: MCP_BRIDGE_ADAPTER_ID,
    displayName: 'Interactive IDE / CLI Bridge (@jinxed/mcp-bridge)',
    interface: 'MCP STDIO server over authenticated WorkerGatewayClient',
    documentedVersion: '1',
    sources: ['docs/adr/0026-unified-multi-agent-providers-and-subscriptions.md'],
    validation: 'unverified',
    capabilities: {
      streaming: false,
      resume: false,
      interrupt: true,
      mediatedTools: true,
      nativeApprovals: true,
      usage: false,
      artifactExport: true,
      nativeSubagents: false,
      isolationMode: 'unverified',
    },
    evidence: {
      streaming: 'unsupported',
      resume: 'unsupported',
      interrupt: 'documented',
      mediatedTools: 'documented',
      nativeApprovals: 'documented',
      usage: 'unsupported',
      artifactExport: 'documented',
      nativeSubagents: 'unsupported',
    },
    notes: [
      'pull-only worker bridge for operator interactive IDE/CLI agents; Zone B isolation enforced by server',
    ],
  },
});

export function capabilityEntry(adapterId: string): AdapterCapabilityEntry {
  const e = CAPABILITY_MATRIX[adapterId];
  if (!e || !Object.prototype.hasOwnProperty.call(CAPABILITY_MATRIX, adapterId)) {
    throw new Error(`unknown harness adapter ${adapterId}`);
  }
  return e;
}
