import Link from 'next/link';
import type { ReactNode } from 'react';
import type { ApiFailure } from '../lib/api';

/**
 * Design-system primitives (spec §16.1). Colour is never the only signal: every status carries a text label and a
 * glyph; every state (loading, empty, error, permission-denied, offline, stale, unavailable) has its own wording.
 */

export type Tone = 'ok' | 'warn' | 'bad' | 'info' | 'neutral';
const TONE_CLASS: Record<Tone, string> = {
  ok: 'border-success text-success',
  warn: 'border-warning text-warning',
  bad: 'border-danger text-danger',
  info: 'border-accent text-accent',
  neutral: 'border-border text-muted',
};
const TONE_GLYPH: Record<Tone, string> = { ok: '✓', warn: '!', bad: '✕', info: '●', neutral: '○' };

const STATUS_TONE: Record<string, Tone> = {
  ACTIVE: 'ok',
  COMPLETED: 'ok',
  SUCCEEDED: 'ok',
  ACCEPTED: 'ok',
  DECIDED: 'info',
  approved: 'ok',
  consumed: 'neutral',
  executed: 'ok',
  ALLOW: 'ok',
  RUNNING: 'info',
  ASSIGNED: 'info',
  VERIFYING: 'info',
  QUEUED: 'neutral',
  READY: 'neutral',
  DRAFT: 'neutral',
  CONFIGURED: 'neutral',
  OPEN: 'info',
  WAITING: 'warn',
  RECOVERING: 'warn',
  PAUSED: 'warn',
  BLOCKED: 'bad',
  ESCALATED: 'warn',
  requested: 'warn',
  REQUIRE_APPROVAL: 'warn',
  APPROVAL_REQUIRED: 'warn',
  CHANGES_REQUESTED: 'warn',
  DRAINING: 'warn',
  FAILED: 'bad',
  TIMED_OUT: 'bad',
  LOST: 'bad',
  CANCELLED: 'neutral',
  REJECTED: 'bad',
  INVALIDATED: 'bad',
  REVOKED: 'bad',
  DENY: 'bad',
  denied: 'bad',
  expired: 'neutral',
  revoked: 'neutral',
  ARCHIVED: 'neutral',
};

export function toneOf(status: string): Tone {
  return STATUS_TONE[status] ?? 'neutral';
}

/** Status pill: glyph + text (never colour alone). */
export function Status({ value, tone }: { value: string; tone?: Tone }) {
  const t = tone ?? toneOf(value);
  return (
    <span
      className={`inline-flex items-center gap-1 rounded border px-1.5 py-0.5 text-xs font-medium ${TONE_CLASS[t]}`}
      data-status={value}
    >
      <span aria-hidden="true">{TONE_GLYPH[t]}</span>
      {value}
    </span>
  );
}

/** Labels for data provenance: FAKE provider/harness, DEV identity, UNVERIFIED capability, ESTIMATED values. */
export function Badge({
  kind,
  children,
  title,
}: {
  kind: 'fake' | 'dev' | 'unverified' | 'estimated' | 'actual' | 'unknown' | 'live' | 'info';
  children: ReactNode;
  title?: string;
}) {
  const cls =
    kind === 'fake' || kind === 'dev'
      ? 'bg-warning text-black'
      : kind === 'unverified' || kind === 'unknown'
        ? 'border border-border text-muted'
        : kind === 'estimated'
          ? 'border border-accent text-accent'
          : kind === 'actual' || kind === 'live'
            ? 'border border-success text-success'
            : 'border border-border text-text';
  return (
    <span
      className={`inline-block rounded px-1.5 py-0.5 text-[11px] font-bold uppercase tracking-wide ${cls}`}
      title={title}
    >
      {children}
    </span>
  );
}

export function Section({
  title,
  id,
  actions,
  children,
  description,
}: {
  title: string;
  id?: string;
  actions?: ReactNode;
  children: ReactNode;
  description?: ReactNode;
}) {
  const hid = id ? `${id}-title` : undefined;
  return (
    <section
      id={id}
      aria-labelledby={hid}
      className="mt-6 rounded-lg border border-border bg-surface p-4"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 id={hid} className="text-base font-semibold">
          {title}
        </h2>
        {actions}
      </div>
      {description ? <p className="mt-1 text-sm text-muted">{description}</p> : null}
      <div className="mt-3">{children}</div>
    </section>
  );
}

/** KPI tile. `quality` says whether the figure is actual, estimated or unknown — they are never mixed. */
export function Kpi({
  label,
  value,
  quality,
  hint,
  href,
}: {
  label: string;
  value: ReactNode;
  quality?: 'actual' | 'estimated' | 'unknown' | 'unavailable';
  hint?: ReactNode;
  href?: string;
}) {
  const body = (
    <>
      <div className="text-xs uppercase tracking-wide text-muted">{label}</div>
      <div className="mt-1 text-2xl font-semibold" data-kpi={label}>
        {value}
      </div>
      {quality ? (
        <div className="mt-1">
          <Badge kind={quality === 'unavailable' ? 'unknown' : quality}>{quality}</Badge>
        </div>
      ) : null}
      {hint ? <div className="mt-1 text-xs text-muted">{hint}</div> : null}
    </>
  );
  return (
    <div className="rounded-lg border border-border bg-elevated p-3">
      {href ? (
        <Link href={href} className="block hover:underline">
          {body}
        </Link>
      ) : (
        body
      )}
    </div>
  );
}

export function StateBox({
  tone,
  title,
  children,
  testId,
}: {
  tone: 'info' | 'warning' | 'error';
  title: string;
  children?: ReactNode;
  testId?: string;
}) {
  const color =
    tone === 'error' ? 'text-danger' : tone === 'warning' ? 'text-warning' : 'text-text';
  return (
    <div
      role={tone === 'error' ? 'alert' : 'status'}
      data-state={testId}
      className="mt-4 rounded-lg border border-border bg-elevated p-4 text-sm text-muted"
    >
      <strong className={color}>{title}</strong> {children}
    </div>
  );
}

export const Empty = ({ children }: { children: ReactNode }) => (
  <StateBox tone="info" title="Empty." testId="empty">
    {children}
  </StateBox>
);

/** Renders an API failure as the matching UI state. Never shows cached or demo data instead. */
export function Failure({ failure, what }: { failure: ApiFailure; what: string }) {
  switch (failure.kind) {
    case 'unauthenticated':
      return (
        <StateBox tone="warning" title="Not signed in." testId="unauthenticated">
          The API did not accept the identity, so {what} cannot be shown.
        </StateBox>
      );
    case 'forbidden':
      return (
        <StateBox tone="warning" title="Permission denied." testId="forbidden">
          Your roles do not allow reading {what} ({failure.code}). The server enforces this.
        </StateBox>
      );
    case 'not_found':
      return (
        <StateBox tone="warning" title="Not found." testId="not-found">
          {what} does not exist or you are not authorized for it.
        </StateBox>
      );
    case 'offline':
      return (
        <StateBox tone="error" title="Offline." testId="offline">
          The jinxed API is unreachable; {what} cannot be loaded. No cached data is shown.
        </StateBox>
      );
    case 'unavailable':
      return (
        <StateBox tone="warning" title="Unavailable." testId="unavailable">
          {what} is unavailable ({failure.code}).
        </StateBox>
      );
    case 'rate_limited':
      return (
        <StateBox tone="warning" title="Rate limited." testId="rate-limited">
          Too many requests; try again shortly.
        </StateBox>
      );
    default:
      return (
        <StateBox tone="error" title="Error." testId="error">
          Could not load {what} ({failure.code}).
        </StateBox>
      );
  }
}

/** Not-yet-implemented backend surface: an honest unavailable state with the owning work package. */
export function Unavailable({ title, children }: { title: string; children: ReactNode }) {
  return (
    <StateBox tone="info" title={`${title} — unavailable.`} testId="unavailable">
      {children}
    </StateBox>
  );
}

export function Table({
  caption,
  head,
  children,
}: {
  caption: string;
  head: string[];
  children: ReactNode;
}) {
  return (
    <>
      {/* Focusable scroll region: keyboard users can scroll wide tables on small screens (WCAG 2.1.1). The edge
          shadows (.scroll-cue) show that more columns are off-screen. */}
      <div
        className="scroll-cue relative overflow-x-auto"
        tabIndex={0}
        role="region"
        aria-label={caption}
      >
        <table className="w-full min-w-[32rem] text-left text-sm">
          <caption className="sr-only">{caption}</caption>
          <thead className="text-xs text-muted">
            <tr>
              {head.map((h) => (
                <th key={h} scope="col" className="whitespace-nowrap py-2 pr-3 font-medium">
                  {h}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>{children}</tbody>
        </table>
      </div>
      <p className="mt-1 text-xs text-muted md:hidden" aria-hidden="true">
        Scroll sideways for more columns →
      </p>
    </>
  );
}

export const Td = ({
  children,
  mono,
  className = '',
  title,
}: {
  children: ReactNode;
  mono?: boolean;
  className?: string;
  title?: string;
}) => (
  <td
    className={`border-t border-border py-2 pr-3 align-top ${mono ? 'font-mono text-xs' : ''} ${className}`}
    title={title}
  >
    {children}
  </td>
);

export function Mono({ children }: { children: ReactNode }) {
  return <code className="font-mono text-xs text-muted">{children}</code>;
}

/** Fixed-message notice from a redirect (?ok= / ?error=); never echoes free text from the query string. */
export function Notice({ ok, error, reasons }: { ok?: string; error?: string; reasons?: string }) {
  const CODE = /^[A-Z][A-Z0-9_]{0,63}$/;
  const OK = /^[a-z][a-z0-9_.-]{0,40}$/;
  if (ok && OK.test(ok)) {
    return (
      <StateBox tone="info" title="Done." testId="notice-ok">
        <span data-ok={ok}>{OK_TEXT[ok] ?? 'The request was accepted by the server.'}</span>
      </StateBox>
    );
  }
  if (error && CODE.test(error)) {
    const rs = (reasons ?? '')
      .split(',')
      .filter((r) => CODE.test(r))
      .slice(0, 10);
    return (
      <StateBox tone="error" title="The server refused the request." testId="notice-error">
        <span data-error={error}>{ERROR_TEXT[error] ?? error}</span>
        {rs.length ? (
          <span className="mt-1 block">
            Reason codes: <Mono>{rs.join(', ')}</Mono>
          </span>
        ) : null}
      </StateBox>
    );
  }
  return null;
}

const OK_TEXT: Record<string, string> = {
  'task.created': 'Task submitted.',
  'project.activated': 'Project activated.',
  'project.paused': 'Project paused.',
  'project.resumed': 'Project resumed.',
  'project.archived': 'Project archived.',
  'profile.saved': 'Orchestration profile saved (new immutable revision).',
  'budget.saved': 'Budget saved.',
  'agent.registered': 'Agent definition registered.',
  'assignment.created': 'Role assignment created.',
  'member.added': 'Member added.',
  'approval.approved': 'Approval granted (bound to the exact action shown).',
  'approval.denied': 'Approval denied.',
  'approval.requested':
    'Approval requested: the change is applied only after a second person approves it.',
  'autonomy.applied': 'Autonomy profile changed.',
  'killswitch.engaged': 'Kill switch engaged: every non-read action is denied.',
  'killswitch.released': 'Kill switch released.',
  'task.cancelled': 'Task cancelled.',
  'token.issued': 'Enrollment token issued.',
  'provider.created': 'Provider connection created.',
  'provider.updated': 'Provider connection updated.',
  'provider.deleted': 'Provider connection deleted.',
  'grant.created': 'Provider granted to project.',
  'grant.revoked': 'Provider grant revoked.',
  'project.policy_saved': 'Project operator-attested policy updated.',
};
const ERROR_TEXT: Record<string, string> = {
  VALIDATION_ERROR: 'The input was rejected by validation.',
  CONFLICT: 'Conflict: the resource changed or a precondition is not met.',
  FORBIDDEN: 'Your roles do not allow this action.',
  NOT_FOUND: 'Not found or not authorized.',
  POLICY_DENIED: 'Denied by policy.',
  APPROVAL_REQUIRED: 'This action needs an approval.',
  BUDGET_EXCEEDED: 'The budget does not allow this.',
  UNSUPPORTED: 'Not supported yet.',
  RATE_LIMITED: 'Too many requests.',
  DEPENDENCY_UNAVAILABLE: 'A dependency is unavailable.',
  UNAUTHENTICATED: 'Not signed in.',
};
