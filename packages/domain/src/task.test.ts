import { describe, expect, it } from 'vitest';
import { TASK_STATES } from '@jinxed/contracts';
import {
  AUTO_RETRYABLE,
  backoffDelayMs,
  canTransition,
  classifyFailure,
  FAILURE_KINDS,
  TASK_DEFAULTS,
  TASK_TRANSITIONS,
  TERMINAL_TASK_STATES,
} from './task';

describe('task state machine (§7.1)', () => {
  it('covers every contract state; terminal states have no outgoing edge', () => {
    expect(Object.keys(TASK_TRANSITIONS).sort()).toEqual([...TASK_STATES].sort());
    for (const s of TERMINAL_TASK_STATES) expect(TASK_TRANSITIONS[s]).toEqual([]);
    for (const [from, tos] of Object.entries(TASK_TRANSITIONS)) {
      for (const to of tos) expect(TASK_STATES).toContain(to);
      expect(tos).not.toContain(from); // no self-loops
    }
  });

  it('the happy path is allowed; shortcuts are not', () => {
    const path = [
      'DRAFT',
      'READY',
      'QUEUED',
      'ASSIGNED',
      'RUNNING',
      'VERIFYING',
      'ACCEPTED',
      'COMPLETED',
    ] as const;
    for (let i = 1; i < path.length; i++) expect(canTransition(path[i - 1]!, path[i]!)).toBe(true);
    expect(canTransition('READY', 'RUNNING')).toBe(false);
    expect(canTransition('RUNNING', 'COMPLETED')).toBe(false);
    expect(canTransition('COMPLETED', 'READY')).toBe(false);
    expect(canTransition('CANCELLED', 'QUEUED')).toBe(false);
  });
});

describe('retry policy and failure taxonomy', () => {
  it('backoff is deterministic, exponential and capped', () => {
    const p = { baseDelayMs: 100, maxDelayMs: 1000 };
    expect([1, 2, 3, 4, 5, 6].map((n) => backoffDelayMs(n, p))).toEqual([
      100, 200, 400, 800, 1000, 1000,
    ]);
    expect(backoffDelayMs(0, p)).toBe(100);
    expect(backoffDelayMs(1_000, p)).toBe(1000);
  });

  it('auto-retryable kinds retry at most maxRetries times (default 2 → 3 attempts), then RETRY_LIMIT_EXCEEDED', () => {
    for (const k of AUTO_RETRYABLE) {
      expect(classifyFailure(k, 1, TASK_DEFAULTS.maxRetries).next).toBe('RETRY');
      expect(classifyFailure(k, 2, TASK_DEFAULTS.maxRetries).next).toBe('RETRY');
      expect(classifyFailure(k, 3, TASK_DEFAULTS.maxRetries)).toEqual({
        next: 'FAILED',
        kind: 'RETRY_LIMIT_EXCEEDED',
      });
    }
  });

  it('policy/permission denials block; every other kind fails without retry', () => {
    for (const k of FAILURE_KINDS) {
      const o = classifyFailure(k, 1, 2);
      if (AUTO_RETRYABLE.includes(k)) expect(o.next).toBe('RETRY');
      else if (k === 'POLICY_DENIED' || k === 'PERMISSION_DENIED')
        expect(o).toEqual({ next: 'BLOCKED', kind: k });
      else expect(o).toEqual({ next: 'FAILED', kind: k });
    }
  });
});
