import { describe, expect, it } from 'vitest';
import { EFFECT_RANK, type ActionRequest, type RiskClass } from '@jinxed/contracts';
import { ACTION_CATEGORIES, ACTION_REGISTRY, type ActionCategory } from './actions';
import {
  CHECK_PATH,
  evaluate,
  HARD_DENIES,
  policyRevision,
  type AutonomyLayer,
  type PolicyContext,
  type PresetCell,
} from './engine';
import { parsePolicyDocument, type BoundPolicy, type PolicyLevel, type PolicyRule } from './rules';

const ORG = '00000000-0000-4000-8000-00000000a001';
const PROJECT = '00000000-0000-4000-8000-00000000a201';
const ME = '00000000-0000-4000-8000-0000000000a1';
const TASK = '00000000-0000-4000-8000-0000000000f1';

const matrix = (cell: PresetCell, over: Partial<Record<ActionCategory, PresetCell>> = {}) =>
  ({
    ...Object.fromEntries(ACTION_CATEGORIES.map((c) => [c, cell])),
    protected_branch_bypass: 'deny',
    ...over,
  }) as Record<ActionCategory, PresetCell>;

const layer = (m = matrix('allow'), o: Partial<AutonomyLayer> = {}): AutonomyLayer => ({
  preset: 'test',
  presetVersion: 1,
  revision: 1,
  available: true,
  matrix: m,
  externalActionScope: { enabled: true, targets: ['repo:demo'] },
  ...o,
});

const ctx = (o: Partial<PolicyContext> = {}): PolicyContext => ({
  principal: {
    id: ME,
    kind: 'human',
    authenticated: true,
    projectRoles: ['project_owner'],
    capabilities: [],
  },
  scope: { organizationId: ORG, projectId: PROJECT },
  project: { lifecycle: 'ACTIVE' },
  autonomy: layer(),
  bindings: [],
  killSwitch: { engaged: false },
  budget: 'unavailable',
  lease: 'unavailable',
  now: new Date('2026-12-02T00:00:00Z'),
  ...o,
});

const req = (o: Partial<ActionRequest> = {}): ActionRequest => ({
  principalId: ME,
  organizationId: ORG,
  projectId: PROJECT,
  taskId: null,
  attemptId: null,
  action: 'internal.noop',
  resourceId: 'repo:demo/x',
  payloadHash: 'a'.repeat(64),
  riskClass: 'low',
  classification: 'internal',
  idempotencyKey: 'key-12345678',
  ...o,
});

let n = 0;
const bind = (
  level: PolicyLevel,
  rules: Omit<PolicyRule, 'id' | 'reasonCode'>[] & { reasonCode?: string }[],
  target: string | null = null,
): BoundPolicy => {
  const doc = parsePolicyDocument({
    schemaVersion: 1,
    rules: rules.map((r, i) => ({
      id: `r${i}`,
      reasonCode: `RULE_${level.toUpperCase()}_${i}`,
      ...r,
    })),
  });
  if (!doc) throw new Error('invalid test policy');
  return { level, target, policyId: `p-${++n}`, revision: 1, document: doc };
};

describe('check path (§8.3)', () => {
  it('evaluates exactly the spec order and records every stage', () => {
    expect(CHECK_PATH).toEqual([
      'AUTHN',
      'SCOPE_MEMBERSHIP',
      'HARD_DENY',
      'RULES',
      'ROLE_CAPABILITY',
      'CLASSIFICATION_REGION',
      'BUDGET_LEASE',
      'RISK',
      'OBLIGATIONS',
    ]);
    const e = evaluate(req(), ctx());
    expect(e.trace.map((t) => t.stage)).toEqual([...CHECK_PATH]);
    expect(e.decision.effect).toBe('ALLOW');
  });

  it('a DENY short-circuits: later stages are SKIPPED', () => {
    const e = evaluate(req({ projectId: '00000000-0000-4000-8000-00000000b201' }), ctx());
    expect(e.decision).toMatchObject({ effect: 'DENY', reasonCodes: ['SCOPE_MISMATCH'] });
    expect(e.trace.slice(2).every((t) => t.outcome === 'SKIPPED')).toBe(true);
  });
});

describe('precedence (table-driven): DENY > REQUIRE_APPROVAL > ALLOW, lower levels never loosen', () => {
  const ALLOW = { effect: 'ALLOW' as const, actions: ['internal.noop'] };
  const DENY = { effect: 'DENY' as const, actions: ['internal.*'] };
  const RA = { effect: 'REQUIRE_APPROVAL' as const, actions: ['*'] };
  const cases: [string, PresetCell, BoundPolicy[], string][] = [
    ['no bindings, preset allow', 'allow', [], 'ALLOW'],
    [
      'org DENY beats project ALLOW',
      'allow',
      [bind('org', [DENY]), bind('project', [ALLOW])],
      'DENY',
    ],
    [
      'project DENY beats org ALLOW',
      'allow',
      [bind('org', [ALLOW]), bind('project', [DENY])],
      'DENY',
    ],
    [
      'action-level ALLOW cannot loosen org REQUIRE_APPROVAL',
      'allow',
      [bind('org', [RA]), bind('action', [ALLOW], 'internal.noop')],
      'REQUIRE_APPROVAL',
    ],
    [
      'task-level REQUIRE_APPROVAL tightens an org ALLOW (task bound)',
      'allow',
      [bind('org', [ALLOW]), bind('task', [RA], TASK)],
      'ALLOW', // request has no task → the task binding does not apply
    ],
    [
      'workspace REQUIRE_APPROVAL + project ALLOW',
      'allow',
      [bind('workspace', [RA]), bind('project', [ALLOW])],
      'REQUIRE_APPROVAL',
    ],
    ['policy-controlled without grant → approval', 'policy', [], 'REQUIRE_APPROVAL'],
    ['policy-controlled with project ALLOW → allow', 'policy', [bind('project', [ALLOW])], 'ALLOW'],
    [
      'policy-controlled, ALLOW + DENY → deny',
      'policy',
      [bind('project', [ALLOW]), bind('repo', [DENY], 'repo:demo')],
      'DENY',
    ],
    [
      'preset deny cannot be loosened by ALLOW at every level',
      'deny',
      (['org', 'workspace', 'project'] as const).map((l) => bind(l, [ALLOW])),
      'DENY',
    ],
    [
      'preset approval cannot be loosened by ALLOW',
      'approval',
      [bind('org', [ALLOW]), bind('project', [ALLOW])],
      'REQUIRE_APPROVAL',
    ],
    [
      'repo binding for another repo does not apply',
      'allow',
      [bind('repo', [DENY], 'repo:other')],
      'ALLOW',
    ],
    ['repo binding prefix match applies', 'allow', [bind('repo', [DENY], 'repo:demo')], 'DENY'],
    [
      'repo binding does not match a mere string prefix',
      'allow',
      [bind('repo', [DENY], 'repo:dem')],
      'ALLOW',
    ],
  ];
  it.each(cases)('%s', (_name, cell, bindings, expected) => {
    const e = evaluate(req(), ctx({ autonomy: layer(matrix(cell)), bindings }));
    expect(e.decision.effect).toBe(expected);
  });

  it('a task-level binding applies to that task only (with a valid lease)', () => {
    const bindings = [bind('task', [RA], TASK)];
    expect(evaluate(req({ taskId: TASK }), ctx({ bindings, lease: 'valid' })).decision.effect).toBe(
      'REQUIRE_APPROVAL',
    );
    expect(
      evaluate(
        req({ taskId: '00000000-0000-4000-8000-0000000000f2' }),
        ctx({ bindings, lease: 'valid' }),
      ).decision.effect,
    ).toBe('ALLOW');
  });

  it('rule conditions: riskAtLeast / principalKinds / classificationAtLeast / resourcePrefix', () => {
    const b = bind('project', [
      { effect: 'DENY', actions: ['*'], when: { classificationAtLeast: 'confidential' } },
      { effect: 'REQUIRE_APPROVAL', actions: ['*'], when: { riskAtLeast: 'medium' } },
    ]);
    expect(evaluate(req(), ctx({ bindings: [b] })).decision.effect).toBe('ALLOW');
    expect(evaluate(req({ riskClass: 'medium' }), ctx({ bindings: [b] })).decision.effect).toBe(
      'REQUIRE_APPROVAL',
    );
    expect(
      evaluate(req({ classification: 'confidential' }), ctx({ bindings: [b] })).decision.effect,
    ).toBe('DENY');
    const kinds = bind('org', [
      { effect: 'DENY', actions: ['*'], when: { principalKinds: ['agent'] } },
    ]);
    expect(evaluate(req(), ctx({ bindings: [kinds] })).decision.effect).toBe('ALLOW');
    const pre = bind('org', [
      { effect: 'DENY', actions: ['*'], when: { resourcePrefix: 'repo:demo/x' } },
    ]);
    expect(evaluate(req(), ctx({ bindings: [pre] })).decision.reasonCodes).toEqual(['RULE_ORG_0']);
  });
});

describe('fail closed and default deny', () => {
  it.each([
    ['unknown action', req({ action: 'shell.exec' }), ctx(), 'UNKNOWN_ACTION'],
    ['unknown classification', req({ classification: 'secret' }), ctx(), 'UNKNOWN_CLASSIFICATION'],
    ['policy bindings unavailable', req(), ctx({ bindings: null }), 'POLICY_UNAVAILABLE'],
    ['autonomy unavailable', req(), ctx({ autonomy: null }), 'POLICY_UNAVAILABLE'],
    [
      'kill switch state unknown',
      req(),
      ctx({ killSwitch: null }),
      'KILL_SWITCH_STATE_UNAVAILABLE',
    ],
    ['kill switch engaged', req(), ctx({ killSwitch: { engaged: true } }), 'KILL_SWITCH_ENGAGED'],
    [
      'unauthenticated',
      req(),
      ctx({ principal: { ...ctx().principal, authenticated: false } }),
      'UNAUTHENTICATED',
    ],
    [
      'forged principal id',
      req({ principalId: '00000000-0000-4000-8000-0000000000b1' }),
      ctx(),
      'PRINCIPAL_MISMATCH',
    ],
    [
      'forged organization',
      req({ organizationId: '00000000-0000-4000-8000-00000000b001' }),
      ctx(),
      'SCOPE_MISMATCH',
    ],
    [
      'not a member',
      req(),
      ctx({ principal: { ...ctx().principal, projectRoles: [] } }),
      'NOT_A_MEMBER',
    ],
    [
      'viewer cannot write',
      req(),
      ctx({ principal: { ...ctx().principal, projectRoles: ['viewer'] } }),
      'ROLE_REQUIRED',
    ],
    [
      'agent without capability',
      req(),
      ctx({ principal: { ...ctx().principal, kind: 'agent', projectRoles: [] } }),
      'CAPABILITY_MISSING',
    ],
    [
      'service principal',
      req(),
      ctx({ principal: { ...ctx().principal, kind: 'service' } }),
      'PRINCIPAL_KIND_NOT_ALLOWED',
    ],
    [
      'unavailable preset',
      req(),
      ctx({ autonomy: layer(matrix('allow'), { available: false }) }),
      'PRESET_UNAVAILABLE',
    ],
    ['task-bound action without lease service', req({ taskId: TASK }), ctx(), 'LEASE_UNAVAILABLE'],
    [
      'paused project starts no new work',
      req(),
      ctx({ project: { lifecycle: 'PAUSED' } }),
      'PROJECT_NOT_RUNNABLE',
    ],
  ])('%s → DENY', (_n, r, c, code) => {
    const e = evaluate(r, c);
    expect(e.decision.effect).toBe('DENY');
    expect(e.decision.reasonCodes).toContain(code);
  });

  it('an internal error is a DENY, never an ALLOW', () => {
    const broken = ctx();
    Object.defineProperty(broken, 'scope', {
      get() {
        throw new Error('boom');
      },
    });
    expect(evaluate(req(), broken).decision).toMatchObject({
      effect: 'DENY',
      reasonCodes: ['POLICY_ENGINE_ERROR'],
    });
  });
  it('reads remain possible while the kill switch is engaged; writes do not', () => {
    const k = ctx({ killSwitch: { engaged: true } });
    expect(evaluate(req({ action: 'repo.read' }), k).decision.effect).toBe('ALLOW');
    expect(evaluate(req({ action: 'workspace.patch.write' }), k).decision.effect).toBe('DENY');
  });
});

describe('hard denies are immutable', () => {
  const allowAll = [
    bind('org', [{ effect: 'ALLOW', actions: ['*'] }]),
    bind('project', [{ effect: 'ALLOW', actions: ['*'] }]),
  ];
  const all = ctx({
    autonomy: layer(matrix('allow', { protected_branch_bypass: 'allow' })),
    bindings: allowAll,
  });
  it.each([
    [
      'protected branch bypass',
      req({ action: 'git.branch.protection_bypass' }),
      all,
      'HARD_DENY_PROTECTED_BRANCH_BYPASS',
    ],
    [
      'agent modifies policy',
      req({ action: 'policy.modify' }),
      {
        ...all,
        principal: { ...all.principal, kind: 'agent' as const, capabilities: ['policy.modify'] },
      },
      'HARD_DENY_POLICY_SELF_MODIFICATION',
    ],
    [
      'agent changes autonomy',
      req({ action: 'autonomy.modify' }),
      {
        ...all,
        principal: { ...all.principal, kind: 'agent' as const, capabilities: ['autonomy.modify'] },
      },
      'HARD_DENY_POLICY_SELF_MODIFICATION',
    ],
    ['disable audit', req({ action: 'audit.disable' }), all, 'HARD_DENY_AUDIT_DISABLE'],
    [
      'raise own permissions',
      req({ action: 'iam.modify', resourceId: `principal:${ME}` }),
      all,
      'HARD_DENY_SELF_ELEVATION',
    ],
  ])('%s → DENY even with ALLOW everywhere', (_n, r, c, code) => {
    const e = evaluate(r, c);
    expect(e.decision.effect).toBe('DENY');
    expect(e.decision.reasonCodes).toContain(code);
  });
  it('the hard-deny list itself is frozen', () => {
    expect(Object.isFrozen(HARD_DENIES)).toBe(true);
    expect(() => (HARD_DENIES as unknown as unknown[]).pop()).toThrow();
  });
});

describe('risk classes', () => {
  it('a classifier hint may raise the risk', () => {
    const e = evaluate(req(), ctx({ classifierHint: 'critical' }));
    expect(e.effectiveRisk).toBe('critical');
    expect(e.decision).toMatchObject({
      effect: 'REQUIRE_APPROVAL',
      obligations: ['EXTERNAL_APPROVAL'],
    });
  });
  it.each<[string, RiskClass]>([
    ['deploy.production', 'critical'],
    ['pr.merge', 'high'],
    ['iam.modify', 'critical'],
  ])('a low hint / low request never lowers the base risk of %s', (action, base) => {
    const e = evaluate(
      req({ action, riskClass: 'low', resourceId: 'repo:demo/x' }),
      ctx({ classifierHint: 'low' }),
    );
    expect(e.effectiveRisk).toBe(base);
    expect(e.decision.effect).not.toBe('ALLOW');
  });
  it('protected operations always carry the EXTERNAL_APPROVAL obligation', () => {
    const e = evaluate(req({ action: 'deploy.production' }), ctx());
    expect(e.decision.effect).toBe('REQUIRE_APPROVAL');
    expect(e.decision.obligations).toContain('EXTERNAL_APPROVAL');
  });
});

describe('external actions need activation + explicit scope', () => {
  const ext = (o: Partial<ActionRequest> = {}) => req({ action: 'fake.external_write', ...o });
  it('DRAFT project → DENY', () => {
    expect(
      evaluate(ext(), ctx({ project: { lifecycle: 'DRAFT' } })).decision.reasonCodes,
    ).toContain('PROJECT_NOT_ACTIVE');
  });
  it('scope not enabled → DENY; outside targets → DENY; inside → ALLOW', () => {
    const off = layer(matrix('allow'), { externalActionScope: { enabled: false, targets: [] } });
    expect(evaluate(ext(), ctx({ autonomy: off })).decision.reasonCodes).toContain(
      'EXTERNAL_ACTIONS_NOT_ENABLED',
    );
    expect(evaluate(ext({ resourceId: 'repo:other' }), ctx()).decision.reasonCodes).toContain(
      'RESOURCE_OUTSIDE_EXTERNAL_SCOPE',
    );
    expect(evaluate(ext(), ctx()).decision.effect).toBe('ALLOW');
  });
  it('restricted data never leaves via an external action', () => {
    expect(evaluate(ext({ classification: 'restricted' }), ctx()).decision.reasonCodes).toContain(
      'CLASSIFICATION_EXCEEDS_ACTION',
    );
  });
});

describe('revision and determinism', () => {
  it('same input → identical decision; any rule/preset change → new revision', () => {
    const b = [bind('project', [{ effect: 'ALLOW', actions: ['*'] }])];
    const a1 = evaluate(req(), ctx({ bindings: b }));
    const a2 = evaluate(req(), ctx({ bindings: b }));
    expect(a1).toEqual(a2);
    const r0 = policyRevision(layer(), b);
    expect(policyRevision(layer(), [{ ...b[0]!, revision: 2 }])).not.toBe(r0);
    expect(policyRevision(layer(matrix('approval')), b)).not.toBe(r0);
    expect(policyRevision(layer(matrix('allow'), { revision: 2 }), b)).not.toBe(r0);
    expect(r0).toMatch(/^pr1:[0-9a-f]{32}$/);
  });
});

// ---------------------------------------------------------------------------------------------------------------
// Property-style tests: random rule sets (seeded, reproducible) — a DENY is never overridden.
function rng(seed: number) {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = s;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const ACTIONS = [...Object.keys(ACTION_REGISTRY), 'shell.exec', 'audit.disable', 'policy.modify'];
const PATTERNS = ['*', 'internal.*', 'git.*', 'pr.*', 'fake.*', ...Object.keys(ACTION_REGISTRY)];
const EFFECTS = ['ALLOW', 'DENY', 'REQUIRE_APPROVAL'] as const;
const LEVELS: PolicyLevel[] = ['org', 'workspace', 'project', 'repo', 'task', 'action'];
const CELLS: PresetCell[] = ['allow', 'approval', 'policy', 'external_approval', 'deny'];

function randomWorld(r: () => number) {
  const pick = <T>(xs: readonly T[]) => xs[Math.floor(r() * xs.length)]!;
  const bindings: BoundPolicy[] = [];
  const nb = Math.floor(r() * 6);
  for (let i = 0; i < nb; i++) {
    const level = pick(LEVELS);
    const target =
      level === 'repo'
        ? pick(['repo:demo', 'repo:other'])
        : level === 'task'
          ? TASK
          : level === 'action'
            ? pick(PATTERNS)
            : null;
    const rules = Array.from({ length: 1 + Math.floor(r() * 3) }, () => ({
      effect: pick(EFFECTS),
      actions: [pick(PATTERNS)],
    }));
    bindings.push(bind(level, rules, target));
  }
  const m = Object.fromEntries(ACTION_CATEGORIES.map((c) => [c, pick(CELLS)])) as Record<
    ActionCategory,
    PresetCell
  >;
  const request = req({
    action: pick(ACTIONS),
    riskClass: pick(['low', 'medium', 'high', 'critical'] as const),
    classification: pick(['public', 'internal', 'confidential', 'restricted']),
    taskId: r() < 0.3 ? TASK : null,
  });
  const c = ctx({
    autonomy: layer(m),
    bindings,
    lease: r() < 0.5 ? 'valid' : 'unavailable',
    principal: {
      ...ctx().principal,
      projectRoles: [pick(['project_owner', 'contributor', 'viewer'] as const)],
    },
  });
  return { request, c, pick };
}

describe('property: random rule sets never override a DENY', () => {
  const ITER = 3000;
  it(`adding an applicable DENY rule at any level always yields DENY (${ITER} cases)`, () => {
    const r = rng(0xdecaf);
    for (let i = 0; i < ITER; i++) {
      const { request, c, pick } = randomWorld(r);
      const level = pick(['org', 'workspace', 'project'] as const);
      const withDeny = {
        ...c,
        bindings: [...c.bindings!, bind(level, [{ effect: 'DENY', actions: ['*'] }])],
      };
      expect(evaluate(request, withDeny).decision.effect, `case ${i}`).toBe('DENY');
    }
  });
  it(`adding ALLOW rules never turns a DENY into anything else (${ITER} cases)`, () => {
    const r = rng(0xbeef);
    for (let i = 0; i < ITER; i++) {
      const { request, c } = randomWorld(r);
      const before = evaluate(request, c).decision;
      const loosened = {
        ...c,
        bindings: [
          ...c.bindings!,
          ...LEVELS.map((l) =>
            bind(
              l,
              [{ effect: 'ALLOW', actions: ['*'] }],
              l === 'repo' ? 'repo:demo' : l === 'task' ? TASK : l === 'action' ? '*' : null,
            ),
          ),
        ],
      };
      const after = evaluate(request, loosened).decision;
      if (before.effect === 'DENY') expect(after.effect, `case ${i}`).toBe('DENY');
      // ALLOW can only resolve the "policy-controlled default approval"; anything else stays at least as strict
      if (before.effect === 'REQUIRE_APPROVAL' && after.effect === 'ALLOW') {
        expect(before.reasonCodes, `case ${i}`).toEqual(['POLICY_CONTROLLED_DEFAULT_APPROVAL']);
      }
    }
  });
  it(`adding any rule never makes a hard-denied or unknown action pass (${ITER} cases)`, () => {
    const r = rng(0xc0ffee);
    for (let i = 0; i < ITER; i++) {
      const { c, pick } = randomWorld(r);
      const request = req({
        action: pick([
          'git.branch.protection_bypass',
          'audit.disable',
          'shell.exec',
          'unknown.thing',
        ]),
      });
      expect(evaluate(request, c).decision.effect, `case ${i}`).toBe('DENY');
    }
  });
  it(`restrictiveness is monotone when adding DENY/REQUIRE_APPROVAL rules (${ITER} cases)`, () => {
    const r = rng(0x5eed);
    for (let i = 0; i < ITER; i++) {
      const { request, c, pick } = randomWorld(r);
      const before = evaluate(request, c).decision.effect;
      const tighter = {
        ...c,
        bindings: [
          ...c.bindings!,
          bind(pick(['org', 'project'] as const), [
            { effect: pick(['DENY', 'REQUIRE_APPROVAL'] as const), actions: [pick(PATTERNS)] },
          ]),
        ],
      };
      const after = evaluate(request, tighter).decision.effect;
      expect(EFFECT_RANK[after] >= EFFECT_RANK[before], `case ${i}: ${before} → ${after}`).toBe(
        true,
      );
    }
  });
});

describe('canonical resource ids (review WP-03 MAJOR 2)', () => {
  const denySecret = () =>
    bind('repo', [{ effect: 'DENY', actions: ['*'], reasonCode: 'NO_SECRET' }], 'repo:demo/secret');

  it.each([
    'repo:demo/other/../secret',
    'repo:demo//secret',
    'repo:demo/./secret',
    'repo:demo/secret/',
    '/repo:demo/secret',
    'repo:demo/%2e%2e/secret',
    'repo:demo%2fsecret',
    'repo:demo\\secret',
    'repo:demo/..',
    '',
  ])('a non-canonical id (%j) is DENIED before any rule is consulted', (resourceId) => {
    const e = evaluate(req({ resourceId }), ctx({ bindings: [denySecret()] }));
    expect(e.decision.effect).toBe('DENY');
    expect(e.decision.reasonCodes).toEqual(['RESOURCE_ID_NOT_CANONICAL']);
  });

  it('binding and rule prefixes are segment-aware', () => {
    const c = ctx({ bindings: [denySecret()] });
    expect(evaluate(req({ resourceId: 'repo:demo/secret' }), c).decision.reasonCodes).toContain(
      'NO_SECRET',
    );
    expect(evaluate(req({ resourceId: 'repo:demo/secret/a' }), c).decision.effect).toBe('DENY');
    expect(
      evaluate(req({ resourceId: 'repo:demo/secretX' }), c).decision.reasonCodes,
    ).not.toContain('NO_SECRET');
    const rule = ctx({
      bindings: [
        bind('project', [
          {
            effect: 'DENY',
            actions: ['*'],
            reasonCode: 'NO_SINK',
            when: { resourcePrefix: 'repo:demo/sink' },
          },
        ]),
      ],
    });
    expect(
      evaluate(req({ resourceId: 'repo:demo/sinkX' }), rule).decision.reasonCodes,
    ).not.toContain('NO_SINK');
    expect(evaluate(req({ resourceId: 'repo:demo/sink/a' }), rule).decision.reasonCodes).toContain(
      'NO_SINK',
    );
    // external scope `fake:sink` does not cover `fake:sinkX`
    const ext = ctx({
      autonomy: layer(matrix('allow'), {
        externalActionScope: { enabled: true, targets: ['fake:sink'] },
      }),
    });
    expect(
      evaluate(req({ action: 'fake.external_write', resourceId: 'fake:sinkX/a' }), ext).decision
        .reasonCodes,
    ).toContain('RESOURCE_OUTSIDE_EXTERNAL_SCOPE');
  });

  it('non-canonical rule prefixes, repo targets and scope targets fail closed', () => {
    expect(
      parsePolicyDocument({
        schemaVersion: 1,
        rules: [
          {
            id: 'a',
            effect: 'DENY',
            actions: ['*'],
            reasonCode: 'X_X_X',
            when: { resourcePrefix: 'repo:demo/' },
          },
        ],
      }),
    ).toBeNull();
    const badTarget = ctx({ bindings: [{ ...denySecret(), target: 'repo:demo//secret' }] });
    expect(evaluate(req(), badTarget).decision.reasonCodes).toEqual([
      'POLICY_TARGET_NOT_CANONICAL',
    ]);
    const badScope = ctx({
      autonomy: layer(matrix('allow'), {
        externalActionScope: { enabled: true, targets: ['repo:demo/'] },
      }),
    });
    expect(evaluate(req(), badScope).decision.reasonCodes).toEqual(['POLICY_TARGET_NOT_CANONICAL']);
  });

  const ITER = 3000;
  it(`property: no spelling of a denied resource evades a segment DENY (${ITER} cases)`, () => {
    const r = rng(0x5ec);
    const segs = [
      'repo:demo',
      'secret',
      'other',
      '.',
      '..',
      '',
      '%2e',
      '%2F',
      'a\\b',
      'secretX',
      'x',
    ];
    const c = ctx({ bindings: [denySecret()] });
    for (let i = 0; i < ITER; i++) {
      const len = 1 + Math.floor(r() * 5);
      const parts = Array.from({ length: len }, () => segs[Math.floor(r() * segs.length)]!);
      const resourceId = parts.join('/');
      // the "naive" path normalization an attacker relies on
      const norm: string[] = [];
      for (const p of parts) {
        if (p === '' || p === '.' || p === '%2e') continue;
        if (p === '..') norm.pop();
        else norm.push(...p.split(/%2F/i));
      }
      const normalized = norm.join('/');
      const e = evaluate(req({ resourceId }), c).decision;
      const targetsSecret =
        normalized === 'repo:demo/secret' || normalized.startsWith('repo:demo/secret/');
      if (targetsSecret) expect(e.effect, `${resourceId} → ${normalized}`).toBe('DENY');
      if (e.effect !== 'DENY') {
        // anything not denied is canonical and really outside the denied subtree
        expect(resourceId).toBe(normalized);
        expect(targetsSecret).toBe(false);
      }
    }
  });
});
