import type { CapabilityStatus, HarnessCapabilities } from '@jinxed/contracts';
import type { CapabilityValidation } from './capabilities';

export const SENSITIVE_ROLES: ReadonlySet<string> = new Set([
  'primary_orchestrator',
  'co_orchestrator',
  'blind_reviewer',
  'adversarial_reviewer',
  'arbiter',
  'security_analyst',
  // the worker's own role name for blind (zone B) attempts
  'verifier',
]);

export interface TaskSensitivity {
  classification?: string | undefined;
  riskClass?: string | undefined;
  requestedCapabilities?: readonly string[] | undefined;
  zone?: string | undefined;
  role?: string | undefined;
}

export function isSensitiveTask(t: TaskSensitivity): boolean {
  if (t.classification !== 'public' && t.classification !== 'internal') return true;
  if (t.riskClass !== 'low') return true;
  if (!Array.isArray(t.requestedCapabilities) || t.requestedCapabilities.length > 0) return true;
  if (t.zone !== 'A_EXECUTION') return true;
  if (t.role !== undefined && SENSITIVE_ROLES.has(t.role)) return true;
  return false;
}

export interface HarnessGateSubject {
  validation: CapabilityValidation;
  capabilities: HarnessCapabilities;
  capabilityStatus?: CapabilityStatus | undefined;
  allowOperatorAttested?: boolean | undefined;
}

export type GateDecision = { allowed: true } | { allowed: false; reason: string };

function isEvidenced(h: HarnessGateSubject): boolean {
  if (h.capabilityStatus === 'fake' || h.capabilityStatus === 'validated') return true;
  if (h.capabilityStatus === 'operator_attested' && h.allowOperatorAttested === true) return true;
  return h.validation !== 'unverified';
}

function isOperatorAttested(h: HarnessGateSubject): boolean {
  return h.capabilityStatus === 'operator_attested' && h.allowOperatorAttested === true;
}

/** True when the harness may run sensitive work at all. */
export function harnessMayRunSensitive(h: HarnessGateSubject): boolean {
  if (isOperatorAttested(h)) return true;
  return (
    isEvidenced(h) &&
    h.capabilities.mediatedTools &&
    h.capabilities.isolationMode !== 'unverified'
  );
}

export function gateTask(h: HarnessGateSubject, t: TaskSensitivity): GateDecision {
  if (!isSensitiveTask(t)) return { allowed: true };
  if (isOperatorAttested(h)) return { allowed: true };
  if (!isEvidenced(h)) return { allowed: false, reason: 'CAPABILITY_UNVERIFIED' };
  if (!h.capabilities.mediatedTools) return { allowed: false, reason: 'TOOLS_NOT_MEDIATED' };
  if (h.capabilities.isolationMode === 'unverified')
    return { allowed: false, reason: 'ISOLATION_UNVERIFIED' };
  return { allowed: true };
}
