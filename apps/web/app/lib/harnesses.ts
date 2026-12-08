/**
 * Catalog of all Jinxed execution harnesses, auth modes, execution modes, verification profiles,
 * and worker roles (ADR-0026). This module is informational UI metadata only; the API re-validates
 * every field and enforces policy/capability/production gates fail-closed.
 */

export const HARNESS_NAMES = [
  'anthropic-api',
  'openai-api',
  'gemini-api',
  'ollama',
  'vllm',
  'openai-compat',
  'claude-code',
  'codex',
  'antigravity',
  'gemini-cli',
  'pi',
  'opencode',
  'mcp-bridge',
  'fake',
] as const;
export type HarnessName = (typeof HARNESS_NAMES)[number];

export const AUTH_MODES = [
  'api_key',
  'local_no_auth',
  'operator_cli_session',
  'mcp_bridge',
  'fake',
] as const;
export type AuthMode = (typeof AUTH_MODES)[number];

export const EXECUTION_MODES = [
  'proxy_api',
  'headless_cli',
  'interactive_bridge',
  'in_process',
] as const;
export type ExecutionMode = (typeof EXECUTION_MODES)[number];

export const CAPABILITY_STATUSES = [
  'unverified',
  'operator_attested',
  'validated',
  'fake',
] as const;
export type CapabilityStatus = (typeof CAPABILITY_STATUSES)[number];

export const VERIFICATION_PROFILES = [
  'standard',
  'critical',
  'peer_review',
  'council',
] as const;
export type VerificationProfileName = (typeof VERIFICATION_PROFILES)[number];

export const WORKER_ROLES = [
  'primary_orchestrator',
  'co_orchestrator',
  'executor',
  'blind_reviewer',
  'adversarial_reviewer',
  'reviewer',
  'arbiter',
  'researcher',
  'qa',
  'security_analyst',
  'release_agent',
] as const;
export type WorkerRole = (typeof WORKER_ROLES)[number];

export type HarnessCategory =
  | 'Cloud API'
  | 'Local / Self-Hosted'
  | 'Subscription / Native CLI'
  | 'Interactive Bridge'
  | 'Test / Fake';

export interface HarnessCatalogEntry {
  harness: HarnessName;
  label: string;
  category: HarnessCategory;
  defaultAuthMode: AuthMode;
  defaultExecutionMode: ExecutionMode;
  defaultCapabilityStatus: CapabilityStatus;
  defaultModelFamily: string;
}

export const HARNESS_CATALOG: readonly HarnessCatalogEntry[] = [
  {
    harness: 'anthropic-api',
    label: 'Anthropic API (Claude Messages)',
    category: 'Cloud API',
    defaultAuthMode: 'api_key',
    defaultExecutionMode: 'proxy_api',
    defaultCapabilityStatus: 'operator_attested',
    defaultModelFamily: 'anthropic',
  },
  {
    harness: 'openai-api',
    label: 'OpenAI API (Chat / Responses)',
    category: 'Cloud API',
    defaultAuthMode: 'api_key',
    defaultExecutionMode: 'proxy_api',
    defaultCapabilityStatus: 'operator_attested',
    defaultModelFamily: 'openai',
  },
  {
    harness: 'gemini-api',
    label: 'Google Gemini API',
    category: 'Cloud API',
    defaultAuthMode: 'api_key',
    defaultExecutionMode: 'proxy_api',
    defaultCapabilityStatus: 'operator_attested',
    defaultModelFamily: 'google',
  },
  {
    harness: 'ollama',
    label: 'Ollama (Local / LAN)',
    category: 'Local / Self-Hosted',
    defaultAuthMode: 'local_no_auth',
    defaultExecutionMode: 'proxy_api',
    defaultCapabilityStatus: 'operator_attested',
    defaultModelFamily: 'llama',
  },
  {
    harness: 'vllm',
    label: 'vLLM (OpenAI-compatible)',
    category: 'Local / Self-Hosted',
    defaultAuthMode: 'local_no_auth',
    defaultExecutionMode: 'proxy_api',
    defaultCapabilityStatus: 'operator_attested',
    defaultModelFamily: 'qwen',
  },
  {
    harness: 'openai-compat',
    label: 'OpenAI-compatible Endpoint (OpenRouter / LiteLLM)',
    category: 'Local / Self-Hosted',
    defaultAuthMode: 'api_key',
    defaultExecutionMode: 'proxy_api',
    defaultCapabilityStatus: 'operator_attested',
    defaultModelFamily: 'openai-compat',
  },
  {
    harness: 'claude-code',
    label: 'Claude Code CLI (API key or operator_cli_session subscription)',
    category: 'Subscription / Native CLI',
    defaultAuthMode: 'operator_cli_session',
    defaultExecutionMode: 'headless_cli',
    defaultCapabilityStatus: 'operator_attested',
    defaultModelFamily: 'anthropic-sub',
  },
  {
    harness: 'codex',
    label: 'Codex CLI (API key or operator_cli_session subscription)',
    category: 'Subscription / Native CLI',
    defaultAuthMode: 'operator_cli_session',
    defaultExecutionMode: 'headless_cli',
    defaultCapabilityStatus: 'operator_attested',
    defaultModelFamily: 'openai-sub',
  },
  {
    harness: 'antigravity',
    label: 'Antigravity CLI (operator_cli_session / API)',
    category: 'Subscription / Native CLI',
    defaultAuthMode: 'operator_cli_session',
    defaultExecutionMode: 'headless_cli',
    defaultCapabilityStatus: 'operator_attested',
    defaultModelFamily: 'google-sub',
  },
  {
    harness: 'gemini-cli',
    label: 'Gemini CLI (operator_cli_session / API)',
    category: 'Subscription / Native CLI',
    defaultAuthMode: 'operator_cli_session',
    defaultExecutionMode: 'headless_cli',
    defaultCapabilityStatus: 'operator_attested',
    defaultModelFamily: 'gemini-sub',
  },
  {
    harness: 'pi',
    label: 'Pi CLI (RPC headless harness)',
    category: 'Subscription / Native CLI',
    defaultAuthMode: 'operator_cli_session',
    defaultExecutionMode: 'headless_cli',
    defaultCapabilityStatus: 'operator_attested',
    defaultModelFamily: 'pi',
  },
  {
    harness: 'opencode',
    label: 'OpenCode CLI (headless harness)',
    category: 'Subscription / Native CLI',
    defaultAuthMode: 'operator_cli_session',
    defaultExecutionMode: 'headless_cli',
    defaultCapabilityStatus: 'operator_attested',
    defaultModelFamily: 'opencode',
  },
  {
    harness: 'mcp-bridge',
    label: 'Interactive MCP Bridge (Claude Desktop / IDE / CLI tools)',
    category: 'Interactive Bridge',
    defaultAuthMode: 'mcp_bridge',
    defaultExecutionMode: 'interactive_bridge',
    defaultCapabilityStatus: 'operator_attested',
    defaultModelFamily: 'interactive-mcp',
  },
  {
    harness: 'fake',
    label: 'fake (FAKE harness — deterministic simulator, no LLM)',
    category: 'Test / Fake',
    defaultAuthMode: 'fake',
    defaultExecutionMode: 'in_process',
    defaultCapabilityStatus: 'fake',
    defaultModelFamily: 'fake-family-a',
  },
] as const;

export const HARNESS_CATEGORIES: readonly HarnessCategory[] = [
  'Cloud API',
  'Local / Self-Hosted',
  'Subscription / Native CLI',
  'Interactive Bridge',
  'Test / Fake',
] as const;

export function capabilityBadgeKind(
  status: string,
): 'fake' | 'live' | 'info' | 'unverified' {
  if (status === 'fake') return 'fake';
  if (status === 'validated') return 'live';
  if (status === 'operator_attested') return 'info';
  return 'unverified';
}
