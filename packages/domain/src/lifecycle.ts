/**
 * Project lifecycle state machine (spec §5.2). Pure and infrastructure-free.
 *
 *   DRAFT ⇄ CONFIGURED → ACTIVE ⇄ PAUSED → ARCHIVED       (DRAFT/CONFIGURED may also be archived directly)
 *
 * DELETING/DELETED exist in the schema but are only reachable through a retention/legal process that is not part of
 * WP-02; no command leads there. The same transition set is enforced by the DB trigger
 * `jinxed.projects_lifecycle_guard` (migration 0004) as defence in depth.
 */
export const PROJECT_LIFECYCLES = [
  'DRAFT',
  'CONFIGURED',
  'ACTIVE',
  'PAUSED',
  'ARCHIVED',
  'DELETING',
  'DELETED',
] as const;
export type ProjectLifecycle = (typeof PROJECT_LIFECYCLES)[number];

export const LIFECYCLE_COMMANDS = [
  'configure',
  'unconfigure',
  'activate',
  'pause',
  'resume',
  'archive',
] as const;
export type LifecycleCommand = (typeof LIFECYCLE_COMMANDS)[number];

/** Facts the caller must establish server-side before asking for a transition. */
export interface LifecycleGuards {
  /** The current orchestration profile revision is valid (primary + co-orchestrator configured). */
  hasValidConfig: boolean;
  /** The project has at least one active project_owner membership. */
  hasActiveOwner: boolean;
  /** The acting principal holds an active membership in this project. */
  actorIsMember: boolean;
}

export type TransitionResult =
  | { ok: true; from: ProjectLifecycle; to: ProjectLifecycle }
  | {
      ok: false;
      from: ProjectLifecycle;
      reason: 'INVALID_TRANSITION' | 'GUARD_FAILED';
      failedGuards: (keyof LifecycleGuards)[];
    };

interface Rule {
  from: readonly ProjectLifecycle[];
  to: ProjectLifecycle;
  guards: readonly (keyof LifecycleGuards)[];
}

/** Explicit transition table. Anything not listed is invalid (default deny). */
export const TRANSITIONS: Readonly<Record<LifecycleCommand, Rule>> = {
  configure: { from: ['DRAFT'], to: 'CONFIGURED', guards: ['hasValidConfig', 'actorIsMember'] },
  unconfigure: { from: ['CONFIGURED'], to: 'DRAFT', guards: ['actorIsMember'] },
  // "Ohne Projektmitgliedschaft und gültige Policy keine Aktivierung" (§5.2).
  activate: {
    from: ['CONFIGURED'],
    to: 'ACTIVE',
    guards: ['hasValidConfig', 'hasActiveOwner', 'actorIsMember'],
  },
  pause: { from: ['ACTIVE'], to: 'PAUSED', guards: ['actorIsMember'] },
  // Resume revalidates configuration and membership (§5.2; leases/budgets arrive with WP-04).
  resume: {
    from: ['PAUSED'],
    to: 'ACTIVE',
    guards: ['hasValidConfig', 'hasActiveOwner', 'actorIsMember'],
  },
  // An ACTIVE project must be paused first so that running work is stopped before archiving.
  archive: { from: ['DRAFT', 'CONFIGURED', 'PAUSED'], to: 'ARCHIVED', guards: ['actorIsMember'] },
};

export function isLifecycleCommand(v: string): v is LifecycleCommand {
  return (LIFECYCLE_COMMANDS as readonly string[]).includes(v);
}

export function transition(
  from: ProjectLifecycle,
  command: LifecycleCommand,
  guards: LifecycleGuards,
): TransitionResult {
  const rule = TRANSITIONS[command];
  if (!rule || !rule.from.includes(from)) {
    return { ok: false, from, reason: 'INVALID_TRANSITION', failedGuards: [] };
  }
  const failedGuards = rule.guards.filter((g) => guards[g] !== true);
  if (failedGuards.length > 0) return { ok: false, from, reason: 'GUARD_FAILED', failedGuards };
  return { ok: true, from, to: rule.to };
}

/** Projects in these states accept no further content mutations. */
export function isReadOnlyLifecycle(s: ProjectLifecycle): boolean {
  return s === 'ARCHIVED' || s === 'DELETING' || s === 'DELETED';
}
