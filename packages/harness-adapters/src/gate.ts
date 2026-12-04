import type { HarnessCapabilities } from '@jinxed/contracts';
import type { CapabilityValidation } from './capabilities';

/**
 * Sensitive-task gate (WP-06, spec §8.1 "Capability `unverified` nie für sensible Aufgaben", §18 WP-06 "Adapter ohne
 * sichere tool mediation für sensible Tasks sperren"). Same rule as the database (migration 0018
 * `harness_unverified_task_ok`): a task is NON-sensitive only when it is classified public/internal, risk class low,
 * requests no capabilities, runs in execution zone A and has no orchestration/reviewer role. Missing attributes count
 * as sensitive (fail closed).
 *
 * A harness may run a SENSITIVE task only when it is evidenced (`fake`, or `validated` with live evidence) AND its
 * tools are mediated by the jinxed tool gateway AND its isolation is not `unverified`. Real adapters today are
 * `unverified` with unmediated native tools → they run non-sensitive work only.
 */
export const SENSITIVE_ROLES: ReadonlySet<string> = new Set([
  'primary_orchestrator',
  'co_orchestrator',
  'blind_reviewer',
  'adversarial_reviewer',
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
}

export type GateDecision = { allowed: true } | { allowed: false; reason: string };

/** True when the harness may run sensitive work at all. */
export function harnessMayRunSensitive(h: HarnessGateSubject): boolean {
  return (
    h.validation !== 'unverified' &&
    h.capabilities.mediatedTools &&
    h.capabilities.isolationMode !== 'unverified'
  );
}

export function gateTask(h: HarnessGateSubject, t: TaskSensitivity): GateDecision {
  if (!isSensitiveTask(t)) return { allowed: true };
  if (h.validation === 'unverified') return { allowed: false, reason: 'CAPABILITY_UNVERIFIED' };
  if (!h.capabilities.mediatedTools) return { allowed: false, reason: 'TOOLS_NOT_MEDIATED' };
  if (h.capabilities.isolationMode === 'unverified')
    return { allowed: false, reason: 'ISOLATION_UNVERIFIED' };
  return { allowed: true };
}
