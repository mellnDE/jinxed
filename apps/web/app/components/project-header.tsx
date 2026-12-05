import Link from 'next/link';
import { randomUUID } from 'node:crypto';
import { killSwitch, projectLifecycle } from '../lib/actions';
import { call, type Project } from '../lib/api';
import { fmtInt } from '../lib/format';
import { Badge, Mono, Status } from './ui';

const btn =
  'rounded border border-border px-2.5 py-1 text-sm hover:bg-elevated disabled:cursor-not-allowed disabled:opacity-50';

function can(p: Project, roles: string[]) {
  return p.myRoles.some((r) => roles.includes(r));
}

/** A lifecycle button that is disabled (with the reason) when the caller's roles or the state do not allow it. */
function LifecycleButton({
  p,
  command,
  label,
  states,
  roles,
}: {
  p: Project;
  command: 'activate' | 'pause' | 'resume' | 'archive';
  label: string;
  states: string[];
  roles: string[];
}) {
  const reason = !states.includes(p.lifecycle)
    ? `not possible in state ${p.lifecycle}`
    : !can(p, roles)
      ? `requires ${roles.join(' or ')}`
      : null;
  return (
    <form action={projectLifecycle}>
      <input type="hidden" name="projectId" value={p.id} />
      <input type="hidden" name="command" value={command} />
      <input type="hidden" name="version" value={p.version} />
      <input type="hidden" name="section" value="overview" />
      <input type="hidden" name="idempotencyKey" value={`web-${randomUUID()}`} />
      <button
        type="submit"
        className={btn}
        disabled={reason !== null}
        title={reason ?? undefined}
        aria-describedby={reason ? `why-${command}` : undefined}
      >
        {label}
      </button>
      {reason ? (
        <span id={`why-${command}`} className="sr-only">
          {label} unavailable: {reason}
        </span>
      ) : null}
    </form>
  );
}

/** Project header (spec §16.3): name, id, health, autonomy, budget, lifecycle + kill switch, New Task. */
export async function ProjectHeader({ p }: { p: Project }) {
  const [policy, budget] = await Promise.all([
    call((c) => c.get('/api/v1/projects/{projectId}/policy', { path: { projectId: p.id } })),
    call((c) => c.get('/api/v1/projects/{projectId}/budget', { path: { projectId: p.id } })),
  ]);
  const ks = policy.ok ? policy.data.killSwitch : null;
  const engaged = ks?.engaged === true;
  const ksRoles = engaged
    ? ['project_owner', 'project_admin']
    : ['project_owner', 'project_admin', 'operator'];
  const ksReason = !can(p, ksRoles) ? `requires ${ksRoles.join(' or ')}` : null;
  return (
    <header className="rounded-lg border border-border bg-surface p-4" data-testid="project-header">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <p className="text-xs uppercase tracking-wide text-muted">Scope: Project</p>
          <h1 className="text-2xl font-semibold" data-testid="project-name">
            {p.name}
          </h1>
          <p className="mt-0.5">
            <Mono>{p.id}</Mono>
          </p>
          <div className="mt-2 flex flex-wrap items-center gap-2 text-sm">
            <Status value={p.lifecycle} />
            {engaged ? <Status value="KILL SWITCH ENGAGED" tone="bad" /> : null}
            <span className="text-muted">
              autonomy: {policy.ok ? policy.data.autonomy.preset : 'unknown'}
              {policy.ok && !policy.data.autonomy.externalActionScope.enabled
                ? ' (external actions off)'
                : ''}
            </span>
            <span className="text-muted">
              budget:{' '}
              {budget.ok
                ? `${fmtInt(budget.data.remaining.tokens)} of ${fmtInt(budget.data.limit.tokens)} tokens remaining`
                : budget.kind === 'not_found'
                  ? 'not set'
                  : 'unknown'}
            </span>
            <span className="text-muted">roles: {p.myRoles.join(', ')}</span>
          </div>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <Link
            href={`/projects/${p.id}/overview#new-task`}
            className="rounded bg-primary px-2.5 py-1 text-sm font-semibold text-black"
          >
            New task
          </Link>
          <LifecycleButton
            p={p}
            command="activate"
            label="Activate"
            states={['DRAFT', 'CONFIGURED']}
            roles={['project_owner', 'project_admin']}
          />
          <LifecycleButton
            p={p}
            command="pause"
            label="Pause"
            states={['ACTIVE']}
            roles={['project_owner', 'project_admin', 'operator']}
          />
          <LifecycleButton
            p={p}
            command="resume"
            label="Resume"
            states={['PAUSED']}
            roles={['project_owner', 'project_admin']}
          />
          {/* Two-step (review minor 6): the disclosure opens a confirmation form; a reason and an explicit
              confirmation are required before the server action runs. */}
          <details className="relative" data-testid="kill-switch">
            <summary
              className={`${btn} cursor-pointer list-none ${engaged ? '' : 'border-danger text-danger'} ${ksReason !== null || !policy.ok ? 'pointer-events-none opacity-50' : ''}`}
              title={ksReason ?? undefined}
              aria-disabled={ksReason !== null || !policy.ok}
            >
              {engaged ? 'Release kill switch…' : 'Kill switch…'}
            </summary>
            {ksReason === null && policy.ok ? (
              <form
                action={killSwitch}
                aria-label={engaged ? 'Confirm kill switch release' : 'Confirm kill switch'}
                className="absolute right-0 z-10 mt-2 w-72 max-w-[calc(100vw-2rem)] space-y-2 rounded-lg border border-border bg-elevated p-3 text-sm shadow-lg"
              >
                <input type="hidden" name="projectId" value={p.id} />
                <input type="hidden" name="engaged" value={engaged ? 'false' : 'true'} />
                <input type="hidden" name="revision" value={ks?.revision ?? 0} />
                <input type="hidden" name="section" value="overview" />
                <input type="hidden" name="idempotencyKey" value={`web-${randomUUID()}`} />
                <p>
                  {engaged
                    ? 'Releasing lets the scheduler lease work again.'
                    : 'Engaging stops all new leases and external actions of this project immediately.'}
                </p>
                <label className="block">
                  <span className="text-xs text-muted">Reason (required, audited)</span>
                  <textarea
                    name="reason"
                    required
                    minLength={3}
                    maxLength={500}
                    rows={2}
                    className="mt-1 w-full rounded border border-border bg-bg px-2 py-1"
                  />
                </label>
                <label className="flex items-start gap-2">
                  <input type="checkbox" name="confirm" value="yes" required className="mt-1" />
                  <span>
                    {engaged ? 'I confirm the release.' : 'I confirm: stop this project now.'}
                  </span>
                </label>
                <button
                  type="submit"
                  className={`${btn} ${engaged ? '' : 'border-danger text-danger'}`}
                >
                  {engaged ? 'Release kill switch' : 'Engage kill switch'}
                </button>
              </form>
            ) : null}
          </details>
          {p.lifecycle === 'DRAFT' || p.lifecycle === 'CONFIGURED' ? (
            <Badge kind="info">activation needs a valid orchestration profile</Badge>
          ) : null}
        </div>
      </div>
    </header>
  );
}
