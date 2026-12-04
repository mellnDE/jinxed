import { describe, expect, it } from 'vitest';
import {
  LIFECYCLE_COMMANDS,
  PROJECT_LIFECYCLES,
  isReadOnlyLifecycle,
  transition,
  type LifecycleCommand,
  type LifecycleGuards,
  type ProjectLifecycle,
} from './lifecycle';
import { validateOrchestrationConfig } from './orchestration';

const allOk: LifecycleGuards = { hasValidConfig: true, hasActiveOwner: true, actorIsMember: true };

// The complete set of valid (from, command) → to transitions. Every other pair must be rejected.
const VALID: [ProjectLifecycle, LifecycleCommand, ProjectLifecycle][] = [
  ['DRAFT', 'configure', 'CONFIGURED'],
  ['CONFIGURED', 'unconfigure', 'DRAFT'],
  ['CONFIGURED', 'activate', 'ACTIVE'],
  ['ACTIVE', 'pause', 'PAUSED'],
  ['PAUSED', 'resume', 'ACTIVE'],
  ['DRAFT', 'archive', 'ARCHIVED'],
  ['CONFIGURED', 'archive', 'ARCHIVED'],
  ['PAUSED', 'archive', 'ARCHIVED'],
];

describe('project lifecycle machine', () => {
  it.each(VALID)('%s --%s--> %s', (from, cmd, to) => {
    expect(transition(from, cmd, allOk)).toEqual({ ok: true, from, to });
  });

  const invalid: [ProjectLifecycle, LifecycleCommand][] = [];
  for (const from of PROJECT_LIFECYCLES)
    for (const cmd of LIFECYCLE_COMMANDS)
      if (!VALID.some(([f, c]) => f === from && c === cmd)) invalid.push([from, cmd]);

  it('covers all state × command pairs', () => {
    expect(invalid.length + VALID.length).toBe(
      PROJECT_LIFECYCLES.length * LIFECYCLE_COMMANDS.length,
    );
  });
  it.each(invalid)('%s --%s--> rejected as INVALID_TRANSITION', (from, cmd) => {
    expect(transition(from, cmd, allOk)).toMatchObject({ ok: false, reason: 'INVALID_TRANSITION' });
  });

  it.each([
    ['activate', 'CONFIGURED', { hasValidConfig: false }, ['hasValidConfig']],
    ['activate', 'CONFIGURED', { hasActiveOwner: false }, ['hasActiveOwner']],
    ['activate', 'CONFIGURED', { actorIsMember: false }, ['actorIsMember']],
    ['resume', 'PAUSED', { hasValidConfig: false }, ['hasValidConfig']],
    ['configure', 'DRAFT', { hasValidConfig: false }, ['hasValidConfig']],
    ['pause', 'ACTIVE', { actorIsMember: false }, ['actorIsMember']],
    [
      'activate',
      'CONFIGURED',
      { hasValidConfig: false, hasActiveOwner: false, actorIsMember: false },
      ['hasValidConfig', 'hasActiveOwner', 'actorIsMember'],
    ],
  ] as const)('%s from %s fails closed when guard missing %j', (cmd, from, override, failed) => {
    expect(transition(from, cmd, { ...allOk, ...override })).toEqual({
      ok: false,
      from,
      reason: 'GUARD_FAILED',
      failedGuards: failed,
    });
  });

  it('guards are fail closed for non-boolean truthy values', () => {
    const weird = { ...allOk, hasValidConfig: 'yes' as unknown as boolean };
    expect(transition('CONFIGURED', 'activate', weird).ok).toBe(false);
  });

  it('archived and deletion states are read-only and terminal for all commands', () => {
    for (const s of ['ARCHIVED', 'DELETING', 'DELETED'] as const) {
      expect(isReadOnlyLifecycle(s)).toBe(true);
      for (const c of LIFECYCLE_COMMANDS) expect(transition(s, c, allOk).ok).toBe(false);
    }
    expect(isReadOnlyLifecycle('ACTIVE')).toBe(false);
  });
});

describe('orchestration config validity', () => {
  const b = { harness: 'fake-harness', modelFamily: 'fake-family' };
  it('requires both primary and co-orchestrator', () => {
    expect(
      validateOrchestrationConfig({ primary: b, coOrchestrator: b, verificationProfile: null }),
    ).toEqual({
      valid: true,
      problems: [],
    });
    expect(
      validateOrchestrationConfig({ primary: b, coOrchestrator: null, verificationProfile: null })
        .valid,
    ).toBe(false);
    expect(
      validateOrchestrationConfig({
        primary: null,
        coOrchestrator: null,
        verificationProfile: null,
      }).problems,
    ).toHaveLength(2);
  });

  it('security/release profiles and requireIndependentCoFamily demand another Co model family (WP-07)', () => {
    const co = { harness: 'fake-harness', modelFamily: 'fake-family-b' };
    const same = { primary: b, coOrchestrator: b, verificationProfile: null };
    expect(validateOrchestrationConfig(same, 'security').problems).toEqual([
      'co-orchestrator must use a different model family than the primary',
    ]);
    expect(validateOrchestrationConfig(same, 'release').valid).toBe(false);
    expect(validateOrchestrationConfig(same, 'development').valid).toBe(true);
    expect(
      validateOrchestrationConfig({ ...same, allocation: { requireIndependentCoFamily: true } })
        .valid,
    ).toBe(false);
    expect(validateOrchestrationConfig({ ...same, coOrchestrator: co }, 'security').valid).toBe(
      true,
    );
    expect(
      validateOrchestrationConfig({ ...same, allocation: { maxPlanSteps: 0 } }).problems,
    ).toEqual(['allocation.maxPlanSteps must be between 1 and 50']);
  });
});
