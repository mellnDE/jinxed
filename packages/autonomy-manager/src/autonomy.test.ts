import { describe, expect, it } from 'vitest';
import type { ActionRequest, AutonomyPreset } from '@jinxed/contracts';
import { evaluate, type PolicyContext } from '@jinxed/policy-engine';
import {
  DEFAULT_PROFILE,
  PRESETS,
  describePresets,
  isLoosening,
  toAutonomyLayer,
  validateProfileChange,
  type AutonomyProfile,
} from './index';

const ORG = '00000000-0000-4000-8000-00000000a001';
const PROJECT = '00000000-0000-4000-8000-00000000a201';
const ME = '00000000-0000-4000-8000-0000000000a1';

const profile = (preset: AutonomyPreset, ext = true): AutonomyProfile => ({
  revision: 1,
  preset,
  presetVersion: 1,
  externalActionScope: { enabled: ext, targets: ['repo:demo'] },
});

function decide(preset: AutonomyPreset, action: string, o: Partial<PolicyContext> = {}) {
  const r: ActionRequest = {
    principalId: ME,
    organizationId: ORG,
    projectId: PROJECT,
    taskId: null,
    attemptId: null,
    action,
    resourceId: 'repo:demo/main',
    payloadHash: 'a'.repeat(64),
    riskClass: 'low',
    classification: 'internal',
    idempotencyKey: 'key-12345678',
  };
  return evaluate(r, {
    principal: {
      id: ME,
      kind: 'human',
      authenticated: true,
      projectRoles: ['project_owner'],
      capabilities: [],
    },
    scope: { organizationId: ORG, projectId: PROJECT },
    project: { lifecycle: 'ACTIVE' },
    autonomy: toAutonomyLayer(profile(preset)),
    bindings: [],
    killSwitch: { engaged: false },
    budget: 'unavailable',
    lease: 'unavailable',
    now: new Date(),
    ...o,
  }).decision;
}

// Expected effective decision per §12 row for the ENFORCED presets (no project policy bound).
// A = ALLOW, R = REQUIRE_APPROVAL, D = DENY. Columns: observe, assist, supervised.
const MATRIX: [string, string, [string, string, string]][] = [
  ['Lesen/analysieren', 'repo.read', ['A', 'A', 'A']],
  ['Status/Bericht intern', 'report.write', ['A', 'A', 'A']],
  ['lokaler Patch/Entwurf', 'workspace.patch.write', ['D', 'A', 'A']],
  ['Branch push / externer Write', 'git.branch.push', ['D', 'R', 'A']],
  ['Issue erstellen/ändern', 'issue.create', ['D', 'R', 'R']], // supervised: policy-controlled → default approval
  ['PR erstellen/ändern', 'pr.create', ['D', 'R', 'R']],
  ['Review/Kommentar veröffentlichen', 'review.publish', ['D', 'R', 'R']],
  ['Merge', 'pr.merge', ['D', 'D', 'R']],
  ['Security Patch', 'security.patch.apply', ['D', 'D', 'R']],
  ['Release', 'release.create', ['D', 'D', 'R']],
  ['Production deploy', 'deploy.production', ['D', 'D', 'R']],
  ['IAM, Secrets, Governance, geschützte Tests', 'iam.modify', ['D', 'D', 'R']],
  ['geschützte Tests', 'protected_tests.modify', ['D', 'D', 'R']],
  ['direkte geschützte Branch-Bypass-Aktion', 'git.branch.protection_bypass', ['D', 'D', 'D']],
  ['unbekannte Aktion', 'unknown.action', ['D', 'D', 'D']],
];
const E = { A: 'ALLOW', R: 'REQUIRE_APPROVAL', D: 'DENY' } as const;

describe('§12 autonomy matrix is enforced through the policy engine', () => {
  for (const [row, action, cells] of MATRIX) {
    (['observe', 'assist', 'supervised'] as const).forEach((preset, i) => {
      it(`${preset}: ${row} (${action}) → ${E[cells[i] as keyof typeof E]}`, () => {
        expect(decide(preset, action).effect).toBe(E[cells[i] as keyof typeof E]);
      });
    });
  }
  it('supervised: governance and production deploy need EXTERNAL approval; merge needs verification gates', () => {
    expect(decide('supervised', 'iam.modify').obligations).toContain('EXTERNAL_APPROVAL');
    expect(decide('supervised', 'deploy.production').obligations).toContain('EXTERNAL_APPROVAL');
    expect(decide('supervised', 'pr.merge').obligations).toContain('VERIFICATION_GATES');
  });
  it('autonomous and yolo exist as definitions but every action evaluates to DENY (PRESET_UNAVAILABLE)', () => {
    for (const preset of ['autonomous', 'yolo'] as const) {
      expect(PRESETS[preset].status).toBe('unavailable');
      for (const [, action] of MATRIX) {
        const d = decide(preset, action);
        expect(d.effect).toBe('DENY');
      }
      expect(decide(preset, 'repo.read').reasonCodes).toContain('PRESET_UNAVAILABLE');
    }
  });
});

describe('default profile and external actions', () => {
  it('new projects default to supervised with external actions disabled', () => {
    expect(DEFAULT_PROFILE).toMatchObject({
      preset: 'supervised',
      revision: 0,
      externalActionScope: { enabled: false, targets: [] },
    });
    const d = decide('supervised', 'git.branch.push', { autonomy: toAutonomyLayer(null) });
    expect(d.effect).toBe('DENY');
    expect(d.reasonCodes).toContain('EXTERNAL_ACTIONS_NOT_ENABLED');
  });
  it('external actions stay blocked until the project is ACTIVE', () => {
    const d = decide('supervised', 'git.branch.push', { project: { lifecycle: 'CONFIGURED' } });
    expect(d.reasonCodes).toContain('PROJECT_NOT_ACTIVE');
  });
  it('unknown preset or preset version fails closed', () => {
    expect(toAutonomyLayer({ ...profile('assist'), presetVersion: 99 })).toBeNull();
    expect(toAutonomyLayer({ ...profile('assist'), preset: 'god' as AutonomyPreset })).toBeNull();
  });
});

describe('profile changes', () => {
  const owner = { kind: 'human', projectRoles: ['project_owner'] };
  const admin = { kind: 'human', projectRoles: ['project_admin'] };
  it('autonomous/yolo are refused with a typed UNSUPPORTED error', () => {
    for (const preset of ['autonomous', 'yolo']) {
      expect(() => validateProfileChange(DEFAULT_PROFILE, { preset }, owner)).toThrow(
        expect.objectContaining({
          code: 'UNSUPPORTED',
          details: { reason: 'PRESET_UNAVAILABLE_UNTIL_G13' },
        }),
      );
    }
  });
  it('agents can never change autonomy; viewers neither', () => {
    expect(() =>
      validateProfileChange(
        DEFAULT_PROFILE,
        { preset: 'observe' },
        { kind: 'agent', projectRoles: ['project_owner'] },
      ),
    ).toThrow(expect.objectContaining({ code: 'FORBIDDEN' }));
    expect(() =>
      validateProfileChange(
        DEFAULT_PROFILE,
        { preset: 'observe' },
        { kind: 'human', projectRoles: ['viewer'] },
      ),
    ).toThrow(expect.objectContaining({ code: 'FORBIDDEN' }));
  });
  it('admins may lower autonomy; raising or widening the external scope needs an owner', () => {
    const lowered = validateProfileChange(DEFAULT_PROFILE, { preset: 'observe' }, admin);
    expect(lowered).toMatchObject({ preset: 'observe', revision: 1 });
    expect(() => validateProfileChange(lowered, { preset: 'supervised' }, admin)).toThrow(
      expect.objectContaining({ code: 'FORBIDDEN' }),
    );
    expect(() =>
      validateProfileChange(
        DEFAULT_PROFILE,
        { preset: 'supervised', externalActionScope: { enabled: true, targets: ['repo:demo'] } },
        admin,
      ),
    ).toThrow(expect.objectContaining({ code: 'FORBIDDEN' }));
    expect(
      validateProfileChange(
        DEFAULT_PROFILE,
        { preset: 'supervised', externalActionScope: { enabled: true, targets: ['repo:demo'] } },
        owner,
      ).externalActionScope,
    ).toEqual({ enabled: true, targets: ['repo:demo'] });
  });
  it('rejects malformed scope targets', () => {
    expect(() =>
      validateProfileChange(
        DEFAULT_PROFILE,
        { preset: 'supervised', externalActionScope: { enabled: true, targets: ['*'] } },
        owner,
      ),
    ).toThrow(expect.objectContaining({ code: 'VALIDATION_ERROR' }));
  });
  it('describePresets reports availability for the UI', () => {
    const d = describePresets();
    expect(d.map((p) => [p.id, p.status])).toEqual([
      ['observe', 'available'],
      ['assist', 'available'],
      ['supervised', 'available'],
      ['autonomous', 'unavailable'],
      ['yolo', 'unavailable'],
    ]);
  });
});

describe('isLoosening', () => {
  const base = DEFAULT_PROFILE;
  const p = (preset: 'observe' | 'assist' | 'supervised', enabled: boolean, targets: string[]) => ({
    revision: 1,
    preset,
    presetVersion: 1,
    externalActionScope: { enabled, targets },
  });
  it('raising the preset, enabling external actions or adding a target loosens', () => {
    expect(isLoosening(p('observe', false, []), p('assist', false, []))).toBe(true);
    expect(isLoosening(base, p('supervised', true, []))).toBe(true);
    expect(
      isLoosening(p('supervised', true, ['fake:a']), p('supervised', true, ['fake:a', 'fake:b'])),
    ).toBe(true);
  });
  it('lowering, disabling or removing targets does not loosen', () => {
    expect(isLoosening(base, p('observe', false, []))).toBe(false);
    expect(isLoosening(p('supervised', true, ['fake:a']), p('supervised', false, ['fake:a']))).toBe(
      false,
    );
    expect(
      isLoosening(p('supervised', true, ['fake:a', 'fake:b']), p('supervised', true, ['fake:a'])),
    ).toBe(false);
    expect(isLoosening(base, base)).toBe(false);
  });
});
