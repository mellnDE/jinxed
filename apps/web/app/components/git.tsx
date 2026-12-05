import type { ApiFailure, Project } from '../lib/api';
import { hasRole, MANAGERS, WRITERS } from '../lib/params';
import { Failure, Mono, StateBox } from './ui';

/** True when the API reports that no git provider is configured (503 DEPENDENCY_UNAVAILABLE / GIT_NOT_CONFIGURED). */
export const gitNotConfigured = (f: ApiFailure) =>
  f.status === 503 &&
  (f.reasons.includes('GIT_NOT_CONFIGURED') || f.code === 'DEPENDENCY_UNAVAILABLE');

/** The honest state for a git read model that failed: "not configured" is a real unavailable state, not an error. */
export function GitFailure({ failure, what }: { failure: ApiFailure; what: string }) {
  if (gitNotConfigured(failure)) {
    return (
      <StateBox tone="warning" title="Git integration unavailable." testId="git-unavailable">
        This deployment has no git provider configured (<Mono>GIT_NOT_CONFIGURED</Mono>), so {what}{' '}
        cannot be loaded and nothing is shown as connected. An operator configures a GitHub App
        installation to enable it.
      </StateBox>
    );
  }
  return <Failure failure={failure} what={what} />;
}

/**
 * Why a git write button is disabled. The UI never offers a git write that the server would refuse: without a
 * provider every write is unavailable; otherwise roles are checked here only as a hint (the API enforces policy,
 * approvals and branch protection).
 */
export function gitWriteReason(p: Project, available: boolean, manager = false): string | null {
  if (!available) return 'Git provider not configured (GIT_NOT_CONFIGURED)';
  if (p.lifecycle !== 'ACTIVE') return `Project is ${p.lifecycle}`;
  if (!hasRole(p.myRoles, manager ? MANAGERS : WRITERS))
    return `Requires ${(manager ? MANAGERS : WRITERS).join(' or ')}`;
  return null;
}

export function DisabledWrite({ label, reason }: { label: string; reason: string | null }) {
  return (
    <span className="inline-flex items-center gap-2">
      <button
        type="button"
        disabled
        className="rounded border border-border px-2 py-1 text-sm text-muted disabled:cursor-not-allowed"
        title={reason ?? undefined}
      >
        {label}
      </button>
      <span className="text-xs text-muted" data-disabled-reason={label}>
        {reason ??
          'Performed by agents through the policy broker (pr.create / pr.merge / git.branch.push need approval per policy); not a direct UI write.'}
      </span>
    </span>
  );
}
