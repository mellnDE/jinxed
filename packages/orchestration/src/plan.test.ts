import { describe, expect, it } from 'vitest';
import type { PlanProposalPlan, PlanStep } from '@jinxed/contracts';
import { foreignResource, parseProposal, planHash, validatePlan, type PlanLimits } from './plan';
import { allocateSteps, requiredTrust, type AllocationContext } from './allocation';

const step = (key: string, extra: Partial<PlanStep> = {}): PlanStep => ({
  key,
  role: 'executor',
  title: `step ${key}`,
  kind: 'general',
  goal: 'FAKE goal',
  acceptanceCriteria: ['done'],
  budget: { tokens: 100, costMicros: 0 },
  ...extra,
});
const plan = (steps: PlanStep[]): PlanProposalPlan => ({
  schemaVersion: 1,
  kind: 'plan',
  summary: 's',
  steps,
});
const limits: PlanLimits = {
  requestDepth: 0,
  maxDelegationDepth: 3,
  maxSubtasks: 5,
  existingDelegations: 0,
  remainingBudget: { tokens: 1000, costMicros: 0 },
  requestCapabilities: ['repo.read'],
};
const allow = () => 'ALLOW' as const;

describe('parseProposal (untrusted worker output)', () => {
  it('accepts plans and questions, rejects missing/oversized/off-schema proposals', () => {
    expect(parseProposal(plan([step('a')])).kind).toBe('plan');
    expect(
      parseProposal({ schemaVersion: 1, kind: 'questions', questions: [{ key: 'q', text: '?' }] })
        .kind,
    ).toBe('questions');
    expect(parseProposal(undefined)).toEqual({ kind: 'invalid', reasons: ['PROPOSAL_MISSING'] });
    expect(parseProposal({ ...plan([step('a')]), projectId: 'x' })).toEqual({
      kind: 'invalid',
      reasons: ['SCHEMA_INVALID'],
    });
    const big = plan([step('a', { goal: 'x'.repeat(17_000) })]);
    expect(parseProposal(big)).toEqual({ kind: 'invalid', reasons: ['PROPOSAL_TOO_LARGE'] });
    expect(
      parseProposal({
        schemaVersion: 1,
        kind: 'questions',
        questions: [
          { key: 'q', text: '1' },
          { key: 'q', text: '2' },
        ],
      }),
    ).toEqual({ kind: 'invalid', reasons: ['DUPLICATE_QUESTION_KEY'] });
  });
});

describe('validatePlan', () => {
  it('orders a valid DAG parents/dependencies first and hashes canonically', () => {
    const p = plan([step('b', { dependsOn: ['a'] }), step('a'), step('c', { parent: 'a' })]);
    const v = validatePlan(p, limits, allow);
    expect(v.ok).toBe(true);
    if (!v.ok) return;
    const order = v.order.map((s) => s.key);
    expect(order.indexOf('a')).toBeLessThan(order.indexOf('b'));
    expect(order.indexOf('a')).toBeLessThan(order.indexOf('c'));
    expect(v.hash).toBe(planHash(JSON.parse(JSON.stringify(p)) as PlanProposalPlan));
    expect(v.hash).toMatch(/^[0-9a-f]{64}$/);
  });

  it.each<[string, PlanStep[], Partial<PlanLimits>, string]>([
    ['cycle', [step('a', { dependsOn: ['b'] }), step('b', { dependsOn: ['a'] })], {}, 'DAG_CYCLE'],
    ['parent cycle', [step('a', { parent: 'b' }), step('b', { parent: 'a' })], {}, 'DAG_CYCLE'],
    ['self dependency', [step('a', { dependsOn: ['a'] })], {}, 'SELF_DEPENDENCY'],
    ['unknown dependency', [step('a', { dependsOn: ['zz'] })], {}, 'UNKNOWN_DEPENDENCY'],
    [
      'unknown parent (cross-project id)',
      [step('a', { parent: 'a1b2c3d4-0000' })],
      {},
      'UNKNOWN_PARENT',
    ],
    ['duplicate key', [step('a'), step('a')], {}, 'DUPLICATE_STEP_KEY'],
    [
      'ancestor dependency',
      [step('a'), step('b', { parent: 'a', dependsOn: ['a'] })],
      {},
      'DEPENDS_ON_ANCESTOR',
    ],
    [
      'depth bomb',
      [
        step('a'),
        step('b', { parent: 'a' }),
        step('c', { parent: 'b' }),
        step('d', { parent: 'c' }),
      ],
      {},
      'MAX_DELEGATION_DEPTH',
    ],
    [
      'too many subtasks',
      [step('a'), step('b'), step('c')],
      { existingDelegations: 3 },
      'MAX_SUBTASKS',
    ],
    ['plan size', [step('a'), step('b')], { maxPlanSteps: 1 }, 'MAX_PLAN_STEPS'],
    [
      'over budget',
      [
        step('a', { budget: { tokens: 900, costMicros: 0 } }),
        step('b', { budget: { tokens: 200, costMicros: 0 } }),
      ],
      {},
      'BUDGET_EXCEEDED',
    ],
    [
      'children over the parent budget',
      [step('a'), step('b', { parent: 'a', budget: { tokens: 101, costMicros: 0 } })],
      {},
      'BUDGET_EXCEEDED',
    ],
    [
      'capability escalation',
      [step('a', { requestedCapabilities: ['iam.modify'] })],
      {},
      'CAPABILITY_NOT_INHERITED',
    ],
    [
      'tool action outside the step capabilities',
      [step('a', { toolActions: [{ action: 'repo.read', resourceId: 'repo:x' }] })],
      {},
      'TOOL_ACTION_NOT_REQUESTED',
    ],
  ])('rejects %s', (_n, steps, l, reason) => {
    const v = validatePlan(plan(steps), { ...limits, ...l }, allow);
    expect(v.ok).toBe(false);
    if (!v.ok) expect(v.reasons).toContain(reason);
  });

  it("governance/protected tools and other projects' resources are never plannable", () => {
    const P = '11111111-1111-4111-8111-111111111111';
    const other = '22222222-2222-4222-8222-222222222222';
    const mk = (action: string, resourceId: string) =>
      plan([step('a', { requestedCapabilities: [action], toolActions: [{ action, resourceId }] })]);
    const l = {
      ...limits,
      projectId: P,
      requestCapabilities: ['iam.modify', 'policy.modify', 'repo.read', 'x.y'],
    };
    for (const a of ['iam.modify', 'policy.modify', 'x.y']) {
      const v = validatePlan(mk(a, 'repo:main'), l, allow);
      expect(v.ok ? [] : v.reasons).toContain('FORBIDDEN_TOOL_ACTION');
    }
    const cross = validatePlan(mk('repo.read', `project:${other}/repo/main`), l, allow);
    expect(cross.ok ? [] : cross.reasons).toEqual(['CROSS_PROJECT_TARGET']);
    expect(validatePlan(mk('repo.read', `project:${P}/repo/main`), l, allow).ok).toBe(true);
  });

  it('a policy DENY (or a throwing check) on an intended tool action rejects the plan (fail closed)', () => {
    const s = step('a', {
      requestedCapabilities: ['repo.read'],
      toolActions: [{ action: 'repo.read', resourceId: 'repo:x' }],
    });
    expect(validatePlan(plan([s]), limits, () => 'DENY')).toMatchObject({
      ok: false,
      reasons: ['POLICY_DENIED'],
    });
    expect(
      validatePlan(plan([s]), limits, () => {
        throw new Error('boom');
      }),
    ).toMatchObject({ ok: false, reasons: ['POLICY_DENIED'] });
    expect(validatePlan(plan([s]), limits, () => 'REQUIRE_APPROVAL').ok).toBe(true);
  });
});

describe('allocateSteps', () => {
  const def = (ref: string, extra: Record<string, unknown> = {}) => ({
    id: `id-${ref}`,
    ref,
    harness: 'fake',
    model_family: 'fake-family-c',
    capabilities: ['repo.read'],
    capability_status: 'fake' as 'fake' | 'unverified' | 'operator_attested' | 'validated',
    trust_level: 'standard' as const,
    regions: ['eu'],
    max_instances: 2,
    ...extra,
  });
  const ctx = (o: Partial<AllocationContext> = {}): AllocationContext => ({
    assignments: [{ role: 'executor', mode: 'DYNAMIC', agent_definition_ref: null }],
    definitions: [def('a'), def('b', { trust_level: 'high' })],
    usage: new Map(),
    existing: new Map(),
    policy: {},
    independentReviewers: false,
    primaryModelFamily: 'fake-family-a',
    ...o,
  });

  it('DYNAMIC picks deterministically (highest trust first) and honours capabilities/trust/residency', () => {
    expect(allocateSteps([step('x')], ctx())).toMatchObject({
      ok: true,
      allocations: [{ definitionId: 'id-b' }],
    });
    expect(allocateSteps([step('x', { requestedCapabilities: ['net.fetch'] })], ctx())).toEqual({
      ok: false,
      reasons: ['NO_ELIGIBLE_AGENT'],
    });
    expect(allocateSteps([step('x')], ctx({ policy: { residency: ['us'] } })).ok).toBe(false);
    expect(requiredTrust({}, 'restricted')).toBe('high');
    expect(requiredTrust({ minTrust: 'standard' }, 'public')).toBe('standard');
  });

  it('requires an assignment per routed role, respects quotas, DEDICATED exclusivity and reviewer independence', () => {
    expect(allocateSteps([step('x', { role: 'qa' })], ctx())).toEqual({
      ok: false,
      reasons: ['ROLE_NOT_ASSIGNED'],
    });
    const shared = ctx({
      assignments: [{ role: 'executor', mode: 'SHARED_TEMPLATE', agent_definition_ref: 'a' }],
      usage: new Map([
        ['id-a', { activeInstances: 2, boundElsewhere: true, dedicatedElsewhere: false }],
      ]),
    });
    expect(allocateSteps([step('x')], shared)).toEqual({ ok: false, reasons: ['QUOTA_EXHAUSTED'] });
    // reuse of the project's existing instance costs no quota
    expect(
      allocateSteps([step('x')], {
        ...shared,
        existing: new Map([['executor', new Set(['id-a'])]]),
      }).ok,
    ).toBe(true);
    const dedicated = ctx({
      assignments: [{ role: 'executor', mode: 'DEDICATED', agent_definition_ref: 'a' }],
      usage: new Map([
        ['id-a', { activeInstances: 1, boundElsewhere: true, dedicatedElsewhere: false }],
      ]),
    });
    expect(allocateSteps([step('x')], dedicated)).toEqual({
      ok: false,
      reasons: ['DEFINITION_DEDICATED_ELSEWHERE'],
    });
    const reviewer = ctx({
      assignments: [{ role: 'blind_reviewer', mode: 'SHARED_TEMPLATE', agent_definition_ref: 'a' }],
      independentReviewers: true,
      primaryModelFamily: 'fake-family-c',
    });
    expect(allocateSteps([step('x', { role: 'blind_reviewer' })], reviewer)).toEqual({
      ok: false,
      reasons: ['REVIEWER_NOT_INDEPENDENT'],
    });
  });

  it('review WP-07 MINOR: unverified capabilities serve only capability-free, non-sensitive, low-risk steps', () => {
    const c = ctx({
      definitions: [def('u', { capability_status: 'unverified', trust_level: 'high' })],
    });
    expect(allocateSteps([step('x', { requestedCapabilities: ['repo.read'] })], c)).toEqual({
      ok: false,
      reasons: ['NO_ELIGIBLE_AGENT'],
    });
    expect(allocateSteps([step('x', { classification: 'confidential' })], c).ok).toBe(false);
    expect(allocateSteps([step('x', { riskClass: 'medium' })], c).ok).toBe(false);
    expect(allocateSteps([step('x')], c).ok).toBe(true);
    // WP-06: reviewer roles never go to an unverified harness
    for (const role of ['blind_reviewer', 'adversarial_reviewer', 'security_analyst'] as const) {
      expect(allocateSteps([step('x', { role })], c).ok).toBe(false);
    }
    const fixed = ctx({
      assignments: [{ role: 'executor', mode: 'SHARED_TEMPLATE', agent_definition_ref: 'u' }],
      definitions: [def('u', { capability_status: 'unverified' })],
    });
    expect(allocateSteps([step('x', { requestedCapabilities: ['repo.read'] })], fixed)).toEqual({
      ok: false,
      reasons: ['CAPABILITY_UNVERIFIED'],
    });
  });

  it('M2.5: validated and opted-in operator_attested definitions serve sensitive & reviewer roles', () => {
    const attestedCtx = ctx({
      definitions: [
        def('att', {
          harness: 'claude-code',
          capability_status: 'operator_attested',
          trust_level: 'high',
        }),
      ],
      allowOperatorAttested: false,
    });
    expect(
      allocateSteps(
        [step('x', { riskClass: 'high', requestedCapabilities: ['repo.read'] })],
        attestedCtx,
      ).ok,
    ).toBe(false);
    expect(
      allocateSteps([step('x', { riskClass: 'high', requestedCapabilities: ['repo.read'] })], {
        ...attestedCtx,
        allowOperatorAttested: true,
      }).ok,
    ).toBe(true);
    const valCtx = ctx({
      assignments: [{ role: 'blind_reviewer', mode: 'DYNAMIC', agent_definition_ref: null }],
      definitions: [
        def('val', {
          harness: 'anthropic-api',
          capability_status: 'validated',
          trust_level: 'high',
        }),
      ],
    });
    expect(
      allocateSteps(
        [step('x', { role: 'blind_reviewer', requestedCapabilities: ['repo.read'] })],
        valCtx,
      ).ok,
    ).toBe(true);
  });
});

describe('review WP-07 MAJOR 1: classification / risk floors', () => {
  it('a step without (or with a lower) classification inherits the request floor everywhere', () => {
    const seen: string[] = [];
    const v = validatePlan(
      plan([
        step('a', {
          classification: 'public',
          requestedCapabilities: ['repo.read'],
          toolActions: [{ action: 'repo.read', resourceId: 'repo:main', classification: 'public' }],
        }),
        step('b', { parent: 'a', riskClass: 'low', budget: { tokens: 10, costMicros: 0 } }),
      ]),
      { ...limits, baseClassification: 'restricted', baseRiskClass: 'high' },
      (st, a) => {
        seen.push(`${st.classification}/${a.classification}/${a.riskClass}`);
        return 'ALLOW';
      },
    );
    expect(v.ok).toBe(true);
    if (!v.ok) return;
    expect(seen).toEqual(['restricted/restricted/high']);
    expect(v.order.map((x) => [x.key, x.classification, x.riskClass])).toEqual([
      ['a', 'restricted', 'high'],
      ['b', 'restricted', 'high'],
    ]);
    // the allocation sees the effective classification: restricted needs a high-trust definition
    const std = {
      assignments: [{ role: 'executor', mode: 'DYNAMIC' as const, agent_definition_ref: null }],
      definitions: [
        {
          id: 'id-std',
          ref: 'std',
          harness: 'fake',
          model_family: 'f',
          capabilities: ['repo.read'],
          capability_status: 'fake' as const,
          trust_level: 'standard' as const,
          regions: [],
          max_instances: 5,
        },
      ],
      usage: new Map(),
      existing: new Map(),
      policy: {},
      independentReviewers: false,
      primaryModelFamily: 'x',
    };
    expect(allocateSteps(v.order, std)).toEqual({ ok: false, reasons: ['NO_ELIGIBLE_AGENT'] });
    // the declared (lower) plan step alone would have passed — the floor is what refuses it
    expect(allocateSteps([step('a', { classification: 'public' })], std).ok).toBe(true);
  });

  it('cross-project references: scope prefixes and foreign UUIDs are refused, local ids pass', () => {
    const own = '11111111-1111-4111-8111-111111111111';
    const org = '22222222-2222-4222-8222-222222222222';
    const other = '33333333-3333-4333-8333-333333333333';
    const local = '44444444-4444-4444-8444-444444444444';
    const scope = { projectId: own, organizationId: org, localIds: new Set([local]) };
    expect(foreignResource(`project:${own}/repo/main`, scope)).toBe(false);
    expect(foreignResource(`task:${local}`, scope)).toBe(false);
    expect(foreignResource('repo:main', scope)).toBe(false);
    expect(foreignResource(`project:${other}/repo`, scope)).toBe(true);
    expect(foreignResource(`PROJECT:${other.toUpperCase()}`, scope)).toBe(true);
    expect(foreignResource('project:someone-else', scope)).toBe(true);
    expect(foreignResource(`org:${other}`, scope)).toBe(true);
    expect(foreignResource(`organization:${org}`, scope)).toBe(false);
    expect(foreignResource(`artifact:${other}`, scope)).toBe(true);
    expect(foreignResource(`repo:x/task:${other}`, scope)).toBe(true);
  });
});
