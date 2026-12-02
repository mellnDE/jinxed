import { AUTONOMY_PRESETS, JinxedError, type AutonomyPreset } from '@jinxed/contracts';
import type { ActionCategory, AutonomyLayer, PresetCell } from '@jinxed/policy-engine';

/**
 * Autonomy presets (spec §12): explicit, versioned start profiles expressed as policy-engine matrix layers — not
 * sandbox flags. observe/assist/supervised are enforced; autonomous/yolo are DEFINED but unavailable until the
 * WP-13 gate (G13): selecting them is refused, and a stored one would still evaluate to DENY (PRESET_UNAVAILABLE).
 */
export type Matrix = Readonly<Record<ActionCategory, PresetCell>>;

export interface PresetDefinition {
  id: AutonomyPreset;
  version: number;
  status: 'available' | 'unavailable';
  unavailableReason?: string;
  matrix: Matrix;
}

// Rows of the §12 table → cells per preset (observe, assist, supervised, autonomous, yolo).
const ROWS: Record<ActionCategory, [PresetCell, PresetCell, PresetCell, PresetCell, PresetCell]> = {
  read: ['allow', 'allow', 'allow', 'allow', 'allow'],
  // Observe may persist status, audit and reports internally.
  internal: ['allow', 'allow', 'allow', 'allow', 'allow'],
  local_patch: ['deny', 'allow', 'allow', 'allow', 'allow'],
  external_write: ['deny', 'approval', 'allow', 'allow', 'allow'],
  issue_write: ['deny', 'approval', 'policy', 'policy', 'policy'],
  pr_write: ['deny', 'approval', 'policy', 'policy', 'policy'],
  review_publish: ['deny', 'approval', 'policy', 'policy', 'policy'],
  merge: ['deny', 'deny', 'approval', 'policy', 'policy'],
  security_patch: ['deny', 'deny', 'approval', 'policy', 'policy'],
  release: ['deny', 'deny', 'approval', 'policy', 'policy'],
  production_deploy: ['deny', 'deny', 'external_approval', 'deny', 'deny'],
  governance: ['deny', 'deny', 'external_approval', 'external_approval', 'external_approval'],
  protected_branch_bypass: ['deny', 'deny', 'deny', 'deny', 'deny'],
};

const matrixFor = (i: number): Matrix =>
  Object.freeze(
    Object.fromEntries(Object.entries(ROWS).map(([k, cells]) => [k, cells[i]])) as Record<
      ActionCategory,
      PresetCell
    >,
  );

const UNAVAILABLE = 'not enabled before the WP-13 gate (G13)';

export const PRESETS: Readonly<Record<AutonomyPreset, PresetDefinition>> = Object.freeze({
  observe: { id: 'observe', version: 1, status: 'available', matrix: matrixFor(0) },
  assist: { id: 'assist', version: 1, status: 'available', matrix: matrixFor(1) },
  supervised: { id: 'supervised', version: 1, status: 'available', matrix: matrixFor(2) },
  autonomous: {
    id: 'autonomous',
    version: 1,
    status: 'unavailable',
    unavailableReason: UNAVAILABLE,
    matrix: matrixFor(3),
  },
  yolo: {
    id: 'yolo',
    version: 1,
    status: 'unavailable',
    unavailableReason: UNAVAILABLE,
    matrix: matrixFor(4),
  },
});

/** Ordering used to decide whether a change raises autonomy (raising needs project_owner). */
const LEVEL: Record<AutonomyPreset, number> = {
  observe: 0,
  assist: 1,
  supervised: 2,
  autonomous: 3,
  yolo: 4,
};

export const DEFAULT_PRESET: AutonomyPreset = 'supervised';

export interface AutonomyProfile {
  revision: number;
  preset: AutonomyPreset;
  presetVersion: number;
  externalActionScope: { enabled: boolean; targets: string[] };
}

/** New projects: Supervised, but external actions blocked until activation AND an explicit scope (§12). */
export const DEFAULT_PROFILE: AutonomyProfile = Object.freeze({
  revision: 0,
  preset: DEFAULT_PRESET,
  presetVersion: PRESETS[DEFAULT_PRESET].version,
  externalActionScope: Object.freeze({ enabled: false, targets: [] as string[] }),
}) as AutonomyProfile;

export const isPreset = (v: string): v is AutonomyPreset =>
  (AUTONOMY_PRESETS as readonly string[]).includes(v);

/** Converts a stored profile into the policy-engine layer. Unknown presets/versions fail closed (null). */
export function toAutonomyLayer(p: AutonomyProfile | null): AutonomyLayer | null {
  const profile = p ?? DEFAULT_PROFILE;
  if (!isPreset(profile.preset)) return null;
  const def = PRESETS[profile.preset];
  if (def.version !== profile.presetVersion) return null;
  return {
    preset: def.id,
    presetVersion: def.version,
    revision: profile.revision,
    available: def.status === 'available',
    matrix: def.matrix,
    externalActionScope: {
      enabled: profile.externalActionScope.enabled,
      targets: [...profile.externalActionScope.targets].sort(),
    },
  };
}

const TARGET_RE = /^[a-z][a-z0-9_-]{0,31}:[A-Za-z0-9._:/@-]{1,200}$/;

/**
 * Validates a requested profile change. Rules: autonomous/yolo → UNSUPPORTED; only human principals; raising the
 * preset or widening the external scope requires project_owner; lowering is allowed for owners and admins.
 */
export function validateProfileChange(
  current: AutonomyProfile,
  requested: { preset: string; externalActionScope?: { enabled: boolean; targets: string[] } },
  actor: { kind: string; projectRoles: readonly string[] },
): AutonomyProfile {
  if (actor.kind !== 'human') {
    throw new JinxedError('FORBIDDEN', 'only human principals may change autonomy', {
      reason: 'HARD_DENY_POLICY_SELF_MODIFICATION',
    });
  }
  if (!isPreset(requested.preset)) {
    throw new JinxedError('VALIDATION_ERROR', 'unknown autonomy preset');
  }
  const def = PRESETS[requested.preset];
  if (def.status !== 'available') {
    throw new JinxedError(
      'UNSUPPORTED',
      `preset ${def.id} is unavailable: ${def.unavailableReason}`,
      {
        reason: 'PRESET_UNAVAILABLE_UNTIL_G13',
      },
    );
  }
  const scope = requested.externalActionScope ?? current.externalActionScope;
  const targets = [...new Set(scope.targets)].sort();
  if (targets.length > 50 || targets.some((t) => !TARGET_RE.test(t))) {
    throw new JinxedError('VALIDATION_ERROR', 'invalid external action scope target');
  }
  const isOwner = actor.projectRoles.includes('project_owner');
  const isManager = isOwner || actor.projectRoles.includes('project_admin');
  if (!isManager) throw new JinxedError('FORBIDDEN', 'not permitted', { reason: 'ROLE_REQUIRED' });
  const next: AutonomyProfile = {
    revision: current.revision + 1,
    preset: def.id,
    presetVersion: def.version,
    externalActionScope: { enabled: scope.enabled, targets },
  };
  if (isLoosening(current, next) && !isOwner) {
    throw new JinxedError(
      'FORBIDDEN',
      'raising autonomy or widening the external scope requires project_owner',
      {
        reason: 'OWNER_REQUIRED_TO_RAISE_AUTONOMY',
      },
    );
  }
  return next;
}

/**
 * True when `next` grants anything `current` did not: a higher preset, enabling external actions or adding an
 * external target. Loosening changes are governance actions (§12: external approval); tightening is direct.
 */
export function isLoosening(current: AutonomyProfile, next: AutonomyProfile): boolean {
  const scope = next.externalActionScope;
  return (
    LEVEL[next.preset] > LEVEL[current.preset] ||
    (scope.enabled && !current.externalActionScope.enabled) ||
    (scope.enabled && scope.targets.some((t) => !current.externalActionScope.targets.includes(t)))
  );
}

export function describePresets() {
  return (Object.values(PRESETS) as PresetDefinition[]).map((p) => ({
    id: p.id,
    version: p.version,
    status: p.status,
    ...(p.unavailableReason ? { unavailableReason: p.unavailableReason } : {}),
    matrix: { ...p.matrix },
  }));
}
