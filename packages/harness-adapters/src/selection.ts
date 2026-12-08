import { join } from 'node:path';
import type {
  AgentHarness,
  AuthMode,
  CapabilityStatus,
  ExecutionMode,
} from '@jinxed/contracts';
import type { SecretBroker } from '@jinxed/secret-broker';
import { SECRET_REF_RE } from '@jinxed/secret-broker';
import type { HandleRegistry, Sandbox } from '@jinxed/worker-runtime';
import {
  ANTIGRAVITY_ADAPTER_ID,
  CLAUDE_CODE_ADAPTER_ID,
  CODEX_ADAPTER_ID,
  FAKE_ADAPTER_ID,
  GEMINI_CLI_ADAPTER_ID,
  MODEL_API_ADAPTER_IDS,
  OLLAMA_ADAPTER_ID,
  OPENCODE_ADAPTER_ID,
  OPENAI_COMPAT_ADAPTER_ID,
  PI_ADAPTER_ID,
  REAL_ADAPTER_IDS,
  VLLM_ADAPTER_ID,
  capabilityEntry,
  type ModelApiAdapterId,
  type RealAdapterId,
} from './capabilities';
import { FakeHarness } from './fake-harness';
import { gateTask, type GateDecision, type TaskSensitivity } from './gate';
import { ModelApiHarness, type ModelApiChatFn } from './model-api/adapter';
import { AntigravityAdapter } from './native/antigravity';
import {
  NativeHarnessAdapter,
  type NativeAdapterOptions,
} from './native/base';
import { ClaudeCodeAdapter } from './native/claude-code';
import { CodexAdapter } from './native/codex';
import { GeminiCliAdapter } from './native/gemini-cli';
import { OpenCodeAdapter } from './native/opencode';
import { PiAdapter } from './native/pi';
import { SessionHomes } from './native/session-home';
import { LocalProcessTransport } from './native/transport';

/**
 * Worker harness selection (WP-06 + Track M2.5, ADR-0026).
 *
 * Fail-closed selection across all execution targets:
 *   - `fake`: FakeHarness (always allowed);
 *   - `MODEL_API_ADAPTER_IDS`: ModelApiHarness via control-plane `/api/v1/worker/llm/chat` proxy
 *     (`api_key` for cloud APIs; `local_no_auth` or `api_key` for Ollama/vLLM/OpenAI-compat);
 *   - `REAL_ADAPTER_IDS` (`pi`, `codex`, `claude-code`, `antigravity`, `gemini-cli`, `opencode`):
 *     native CLI execution requiring `nativeModeAck='dedicated-host'`, absolute `executable`, and one of:
 *       * `api_key`: Secret Broker + `credentialRef` OR control-plane proxy (`providerConnectionId` / `useControlPlaneProxy`),
 *       * `local_no_auth`: supported local-capable CLIs (`opencode`, `pi`, `codex`),
 *       * `operator_cli_session`: non-production ONLY (`development`/`test`), requires `operatorTermsAck` and `operatorHomeDir`.
 */
export type WorkerHarnessKind =
  | typeof FAKE_ADAPTER_ID
  | ModelApiAdapterId
  | RealAdapterId;
export const WORKER_HARNESS_KINDS: readonly WorkerHarnessKind[] = [
  FAKE_ADAPTER_ID,
  ...MODEL_API_ADAPTER_IDS,
  ...REAL_ADAPTER_IDS,
];
export const NATIVE_MODE_ACK = 'dedicated-host';

const MODEL_API_SET = new Set<string>(MODEL_API_ADAPTER_IDS);
const LOCAL_NO_AUTH_KINDS = new Set<string>([
  OLLAMA_ADAPTER_ID,
  VLLM_ADAPTER_ID,
  OPENAI_COMPAT_ADAPTER_ID,
  OPENCODE_ADAPTER_ID,
  PI_ADAPTER_ID,
  CODEX_ADAPTER_ID,
]);
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export interface WorkerHarnessRequest {
  kind: string;
  profile: string | undefined;
  nativeModeAck?: string | undefined;
  executable?: string | undefined;
  credentialRef?: string | undefined;
  secrets?: SecretBroker | undefined;
  authMode?: AuthMode | undefined;
  executionMode?: ExecutionMode | undefined;
  capabilityStatus?: CapabilityStatus | undefined;
  providerConnectionId?: string | undefined;
  useControlPlaneProxy?: boolean | undefined;
  operatorTermsAck?: boolean | undefined;
  operatorHomeDir?: string | undefined;
  allowOperatorAttested?: boolean | undefined;
}

export class HarnessSelectionError extends Error {
  override name = 'HarnessSelectionError';
  constructor(readonly reasons: string[]) {
    super(`harness selection refused: ${reasons.join(', ')}`);
  }
}

export function selectWorkerHarness(r: WorkerHarnessRequest): { kind: WorkerHarnessKind } {
  if (!(WORKER_HARNESS_KINDS as readonly string[]).includes(r.kind)) {
    throw new HarnessSelectionError(['UNKNOWN_HARNESS']);
  }
  const kind = r.kind as WorkerHarnessKind;
  if (kind === FAKE_ADAPTER_ID) return { kind };
  const reasons: string[] = [];
  const entry = capabilityEntry(kind);
  if (r.providerConnectionId !== undefined && !UUID_RE.test(r.providerConnectionId)) {
    reasons.push('INVALID_PROVIDER_CONNECTION_ID');
  }
  if (
    entry.validation === 'unverified' &&
    (r.profile === 'production' || r.profile === undefined)
  ) {
    reasons.push('UNVERIFIED_ADAPTER_IN_PRODUCTION');
  }
  if (MODEL_API_SET.has(kind)) {
    if (r.executionMode !== undefined && r.executionMode !== 'proxy_api') {
      reasons.push('INCOMPATIBLE_EXECUTION_MODE');
    }
    if (r.authMode === 'operator_cli_session') {
      reasons.push('UNSUPPORTED_AUTH_MODE');
    } else if (r.authMode === 'local_no_auth' && !LOCAL_NO_AUTH_KINDS.has(kind)) {
      reasons.push('UNSUPPORTED_AUTH_MODE');
    } else if (
      r.authMode !== undefined &&
      r.authMode !== 'api_key' &&
      r.authMode !== 'local_no_auth'
    ) {
      reasons.push('UNSUPPORTED_AUTH_MODE');
    }
    if (reasons.length > 0) throw new HarnessSelectionError(reasons);
    return { kind };
  }

  if (r.executionMode !== undefined && r.executionMode !== 'headless_cli') {
    reasons.push('INCOMPATIBLE_EXECUTION_MODE');
  }
  if (r.nativeModeAck !== NATIVE_MODE_ACK) reasons.push('NATIVE_MODE_NOT_ACKNOWLEDGED');
  if (!r.executable || !r.executable.startsWith('/')) reasons.push('EXECUTABLE_NOT_ABSOLUTE');

  const authMode = r.authMode ?? 'api_key';
  if (authMode === 'operator_cli_session') {
    if (r.profile === 'production' || r.profile === undefined) {
      reasons.push('OPERATOR_SESSION_FORBIDDEN_IN_PRODUCTION');
    }
    if (r.operatorTermsAck !== true) {
      reasons.push('OPERATOR_TERMS_NOT_ACKNOWLEDGED');
    }
    if (
      !r.operatorHomeDir ||
      !r.operatorHomeDir.startsWith('/') ||
      r.operatorHomeDir.split('/').includes('..')
    ) {
      reasons.push('OPERATOR_HOME_REQUIRED');
    }
  } else if (authMode === 'local_no_auth') {
    if (!LOCAL_NO_AUTH_KINDS.has(kind)) {
      reasons.push('UNSUPPORTED_AUTH_MODE');
    }
  } else if (authMode === 'api_key') {
    if (!r.useControlPlaneProxy && !r.providerConnectionId) {
      if (!r.secrets) reasons.push('NO_WORKER_SECRET_BROKER');
      if (!r.credentialRef || !SECRET_REF_RE.test(r.credentialRef)) {
        reasons.push('CREDENTIAL_REF_MISSING');
      }
    }
  } else {
    reasons.push('UNSUPPORTED_AUTH_MODE');
  }
  if (reasons.length > 0) throw new HarnessSelectionError(reasons);
  return { kind };
}

/** Per-task gate of a selected harness kind (the worker applies it before starting the harness). */
export function gateForKind(
  kind: WorkerHarnessKind,
  task: TaskSensitivity,
  opts?: { capabilityStatus?: CapabilityStatus; allowOperatorAttested?: boolean },
): GateDecision {
  const e = capabilityEntry(kind);
  return gateTask(
    {
      validation: e.validation,
      capabilities: e.capabilities,
      ...(opts?.capabilityStatus !== undefined ? { capabilityStatus: opts.capabilityStatus } : {}),
      ...(opts?.allowOperatorAttested !== undefined
        ? { allowOperatorAttested: opts.allowOperatorAttested }
        : {}),
    },
    task,
  );
}

export function createNativeAdapter(
  id: RealAdapterId,
  opts: NativeAdapterOptions,
): NativeHarnessAdapter {
  switch (id) {
    case PI_ADAPTER_ID:
      return new PiAdapter(opts);
    case CODEX_ADAPTER_ID:
      return new CodexAdapter(opts);
    case CLAUDE_CODE_ADAPTER_ID:
      return new ClaudeCodeAdapter(opts);
    case ANTIGRAVITY_ADAPTER_ID:
      return new AntigravityAdapter(opts);
    case GEMINI_CLI_ADAPTER_ID:
      return new GeminiCliAdapter(opts);
    case OPENCODE_ADAPTER_ID:
      return new OpenCodeAdapter(opts);
    default:
      throw new HarnessSelectionError(['UNKNOWN_HARNESS']);
  }
}

export interface SelectedHarnessDeps {
  sandbox: Sandbox;
  handles: HandleRegistry;
  toolsDir: string;
  workspaceRoot: string;
  maxRunMs: number;
  llmChat?: ModelApiChatFn;
}

export function createSelectedWorkerHarness(
  req: WorkerHarnessRequest,
  deps: SelectedHarnessDeps,
): AgentHarness {
  const { kind } = selectWorkerHarness(req);
  if (kind === FAKE_ADAPTER_ID) {
    return new FakeHarness({
      sandbox: deps.sandbox,
      handles: deps.handles,
      toolsDir: deps.toolsDir,
      limits: { wallMs: deps.maxRunMs },
    });
  }
  if (MODEL_API_SET.has(kind)) {
    return new ModelApiHarness({
      adapterId: kind as ModelApiAdapterId,
      handles: deps.handles,
      ...(deps.llmChat ? { llmChat: deps.llmChat } : {}),
      ...(req.allowOperatorAttested !== undefined
        ? { allowOperatorAttested: req.allowOperatorAttested }
        : {}),
      ...(req.providerConnectionId
        ? { defaultProviderConnectionId: req.providerConnectionId }
        : {}),
    });
  }
  return createNativeAdapter(kind as RealAdapterId, {
    executable: { command: req.executable! },
    transport: new LocalProcessTransport(),
    handles: deps.handles,
    homes: new SessionHomes(join(deps.workspaceRoot, '.sessions')),
    profile: req.profile,
    ...(req.secrets ? { secrets: req.secrets } : {}),
    ...(req.operatorTermsAck !== undefined ? { operatorTermsAck: req.operatorTermsAck } : {}),
    ...(req.operatorHomeDir !== undefined ? { operatorHomeDir: req.operatorHomeDir } : {}),
    ...(req.allowOperatorAttested !== undefined
      ? { allowOperatorAttested: req.allowOperatorAttested }
      : {}),
  });
}

export function getHarnessOutputSecretScan(
  harness: AgentHarness,
): ((sessionId: string) => ((bytes: Buffer) => boolean) | null) | undefined {
  if (harness instanceof NativeHarnessAdapter || harness instanceof ModelApiHarness) {
    return (sessionId) => harness.outputSecretScan(sessionId);
  }
  return undefined;
}
