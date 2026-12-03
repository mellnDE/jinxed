import type { TaskState } from '@jinxed/contracts';

/**
 * Task state machine (spec §7.1). Pure and infrastructure-free. The SAME set is stored in
 * `jinxed.task_state_transitions` (migration 0011) and enforced by the trigger `jinxed.tasks_guard`; a test keeps
 * both identical. No free status updates: every change goes through one of these edges with an optimistic version.
 *
 *   DRAFT → READY → QUEUED → ASSIGNED → RUNNING → VERIFYING → ACCEPTED → COMPLETED
 *   RUNNING → WAITING | RECOVERING → QUEUED;  VERIFYING → CHANGES_REQUESTED → READY;  ACCEPTED → APPROVAL_REQUIRED
 *   any non-terminal → BLOCKED | TIMED_OUT | FAILED | CANCELLED (where listed); BLOCKED | TIMED_OUT | FAILED → READY
 *   (explicit retry, guarded by the failure taxonomy and the retry limit). COMPLETED and CANCELLED are terminal.
 */
export const TASK_TRANSITIONS: Readonly<Record<TaskState, readonly TaskState[]>> = Object.freeze({
  DRAFT: ['READY', 'CANCELLED'],
  READY: ['QUEUED', 'BLOCKED', 'TIMED_OUT', 'CANCELLED'],
  QUEUED: ['ASSIGNED', 'BLOCKED', 'TIMED_OUT', 'FAILED', 'CANCELLED'],
  ASSIGNED: ['RUNNING', 'RECOVERING', 'TIMED_OUT', 'FAILED', 'CANCELLED'],
  RUNNING: ['VERIFYING', 'WAITING', 'RECOVERING', 'BLOCKED', 'TIMED_OUT', 'FAILED', 'CANCELLED'],
  WAITING: ['QUEUED', 'TIMED_OUT', 'FAILED', 'CANCELLED'],
  RECOVERING: ['QUEUED', 'TIMED_OUT', 'FAILED', 'CANCELLED'],
  VERIFYING: ['ACCEPTED', 'CHANGES_REQUESTED', 'BLOCKED', 'TIMED_OUT', 'FAILED', 'CANCELLED'],
  CHANGES_REQUESTED: ['READY', 'FAILED', 'CANCELLED'],
  ACCEPTED: ['COMPLETED', 'APPROVAL_REQUIRED', 'BLOCKED', 'CANCELLED'],
  APPROVAL_REQUIRED: ['COMPLETED', 'BLOCKED', 'FAILED', 'CANCELLED'],
  COMPLETED: [],
  BLOCKED: ['READY', 'FAILED', 'CANCELLED'],
  TIMED_OUT: ['READY', 'CANCELLED'],
  FAILED: ['READY', 'CANCELLED'],
  CANCELLED: [],
});

export const TERMINAL_TASK_STATES: readonly TaskState[] = ['COMPLETED', 'CANCELLED'];
/** States in which no further work happens without an explicit command (retry/cancel). */
export const SETTLED_TASK_STATES: readonly TaskState[] = [
  'COMPLETED',
  'CANCELLED',
  'FAILED',
  'TIMED_OUT',
];
/** States with a (possibly) active lease holder. */
export const LEASED_TASK_STATES: readonly TaskState[] = ['ASSIGNED', 'RUNNING'];

export function canTransition(from: TaskState, to: TaskState): boolean {
  return (TASK_TRANSITIONS[from] ?? []).includes(to);
}

/**
 * Failure taxonomy (§7.1 "Timeout, fehlende Berechtigung, Policy-Deny und fachlicher Fehler getrennt"). Only the
 * kinds in AUTO_RETRYABLE are retried automatically, and only within the retry limit.
 */
export const FAILURE_KINDS = [
  'TRANSIENT',
  'TIMEOUT',
  'PERMISSION_DENIED',
  'POLICY_DENIED',
  'BUSINESS_ERROR',
  'LEASE_LOST',
  'RETRY_LIMIT_EXCEEDED',
  'BUDGET_EXCEEDED',
  'DEPENDENCY_FAILED',
  'VERIFICATION_FAILED',
  'INTERNAL',
] as const;
export type FailureKind = (typeof FAILURE_KINDS)[number];

export const AUTO_RETRYABLE: readonly FailureKind[] = ['TRANSIENT', 'LEASE_LOST'];
/** Kinds a human may explicitly retry (POST …/retry); policy/permission/business failures are never retried. */
export const MANUALLY_RETRYABLE: readonly FailureKind[] = [
  'TRANSIENT',
  'TIMEOUT',
  'LEASE_LOST',
  'DEPENDENCY_FAILED',
  'INTERNAL',
];

export type FailureOutcome =
  | { next: 'RETRY'; delayMs: number }
  | { next: 'FAILED'; kind: FailureKind }
  | { next: 'BLOCKED'; kind: FailureKind };

export interface RetryPolicy {
  baseDelayMs: number;
  maxDelayMs: number;
}
export const DEFAULT_RETRY_POLICY: RetryPolicy = { baseDelayMs: 1000, maxDelayMs: 60_000 };

/** Exponential backoff without randomness (deterministic and testable): base · 2^(attempt-1), capped. */
export function backoffDelayMs(
  attemptNo: number,
  policy: RetryPolicy = DEFAULT_RETRY_POLICY,
): number {
  const exp = Math.min(Math.max(attemptNo - 1, 0), 30);
  return Math.min(policy.baseDelayMs * 2 ** exp, policy.maxDelayMs);
}

/**
 * Decides what a failed attempt leads to. `attemptCount` counts attempts made so far (including the failed one);
 * `maxRetries` is the number of RETRIES allowed after the first attempt (§7.2 default 2 → at most 3 attempts).
 */
export function classifyFailure(
  kind: FailureKind,
  attemptCount: number,
  maxRetries: number,
  policy: RetryPolicy = DEFAULT_RETRY_POLICY,
): FailureOutcome {
  if (AUTO_RETRYABLE.includes(kind)) {
    if (attemptCount <= maxRetries)
      return { next: 'RETRY', delayMs: backoffDelayMs(attemptCount, policy) };
    return { next: 'FAILED', kind: 'RETRY_LIMIT_EXCEEDED' };
  }
  if (kind === 'PERMISSION_DENIED' || kind === 'POLICY_DENIED') return { next: 'BLOCKED', kind };
  return { next: 'FAILED', kind };
}

/** §7.2 MVP defaults (configurable within the project quota on the root budget). */
export const TASK_DEFAULTS = Object.freeze({
  maxDelegationDepth: 3,
  maxSubtasks: 5,
  maxParallel: 4,
  maxRetries: 2,
  maxRuntimeSeconds: 1800,
});
