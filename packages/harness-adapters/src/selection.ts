import type { SecretBroker } from '@jinxed/secret-broker';
import { SECRET_REF_RE } from '@jinxed/secret-broker';
import {
  CLAUDE_CODE_ADAPTER_ID,
  CODEX_ADAPTER_ID,
  FAKE_ADAPTER_ID,
  PI_ADAPTER_ID,
  REAL_ADAPTER_IDS,
  capabilityEntry,
  type RealAdapterId,
} from './capabilities';
import { gateTask, type GateDecision, type TaskSensitivity } from './gate';
import type { NativeAdapterOptions, NativeHarnessAdapter } from './native/base';
import { ClaudeCodeAdapter } from './native/claude-code';
import { CodexAdapter } from './native/codex';
import { PiAdapter } from './native/pi';

/**
 * Worker harness selection (WP-06). The worker runs the FakeHarness unless the operator explicitly selects a real
 * adapter AND every precondition holds (fail closed, all reasons reported at once):
 *   - not the production profile while the adapter is `unverified` (no live G06 evidence);
 *   - explicit acknowledgement of local native mode on a dedicated host (spec §8.1: native mode only on a trusted /
 *     dedicated user or VM) — real CLIs need provider egress, which the jinxed sandbox tiers refuse (ADR-0020);
 *   - an absolute executable path;
 *   - a Secret Broker reachable from the worker and exactly one registered credential reference.
 * The enrolled harness id is sent to the gateway, which then leases only non-sensitive tasks to a non-fake worker
 * (migration 0018); the per-task gate is applied again in the worker before a harness is started.
 */
export type WorkerHarnessKind = typeof FAKE_ADAPTER_ID | RealAdapterId;
export const WORKER_HARNESS_KINDS: readonly WorkerHarnessKind[] = [
  FAKE_ADAPTER_ID,
  ...REAL_ADAPTER_IDS,
];
export const NATIVE_MODE_ACK = 'dedicated-host';

export interface WorkerHarnessRequest {
  kind: string;
  profile: string | undefined;
  nativeModeAck?: string | undefined;
  executable?: string | undefined;
  credentialRef?: string | undefined;
  secrets?: SecretBroker | undefined;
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
  if (
    entry.validation === 'unverified' &&
    (r.profile === 'production' || r.profile === undefined)
  ) {
    reasons.push('UNVERIFIED_ADAPTER_IN_PRODUCTION');
  }
  if (r.nativeModeAck !== NATIVE_MODE_ACK) reasons.push('NATIVE_MODE_NOT_ACKNOWLEDGED');
  if (!r.executable || !r.executable.startsWith('/')) reasons.push('EXECUTABLE_NOT_ABSOLUTE');
  if (!r.secrets) reasons.push('NO_WORKER_SECRET_BROKER');
  if (!r.credentialRef || !SECRET_REF_RE.test(r.credentialRef))
    reasons.push('CREDENTIAL_REF_MISSING');
  if (reasons.length > 0) throw new HarnessSelectionError(reasons);
  return { kind };
}

/** Per-task gate of a selected harness kind (the worker applies it before starting the harness). */
export function gateForKind(kind: WorkerHarnessKind, task: TaskSensitivity): GateDecision {
  const e = capabilityEntry(kind);
  return gateTask({ validation: e.validation, capabilities: e.capabilities }, task);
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
    default:
      throw new HarnessSelectionError(['UNKNOWN_HARNESS']);
  }
}
