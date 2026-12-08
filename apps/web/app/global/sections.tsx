import Link from 'next/link';
import type { ReactNode } from 'react';
import { AppShell, GLOBAL_NAV } from '../components/shell';
import {
  Badge,
  Empty,
  Failure,
  Kpi,
  Mono,
  Section,
  StateBox,
  Status,
  Table,
  Td,
  Unavailable,
} from '../components/ui';
import { API_URL, call, type GlobalOverview } from '../lib/api';
import { currentDevUser, devAuthUiEnabled } from '../lib/dev-auth';
import { fmtDuration, fmtInt, fmtMicros, fmtTime, shortId } from '../lib/format';
import { loadOverview } from '../lib/loaders';

/** Wraps a global view: shell + identity/overview loading states. */
export async function GlobalPage({
  title,
  path,
  children,
}: {
  title: string;
  path: string;
  children: (o: GlobalOverview) => Promise<ReactNode> | ReactNode;
}) {
  const user = await currentDevUser();
  const overview = user ? await loadOverview() : null;
  return (
    <AppShell
      nav={GLOBAL_NAV}
      navLabel="Global"
      crumbs={[
        { label: 'Global', href: '/global' },
        ...(path === '/global' ? [] : [{ label: title }]),
      ]}
      currentProject={null}
      back={path}
    >
      <p className="text-xs uppercase tracking-wide text-muted">
        Scope: Global (authorized read models)
      </p>
      <h1 className="mt-1 text-2xl font-semibold">{title}</h1>
      {!user ? (
        devAuthUiEnabled() ? (
          <StateBox tone="info" title="No identity selected." testId="no-identity">
            Choose a DEV identity in the top bar to see its authorized projects.
          </StateBox>
        ) : (
          <StateBox tone="warning" title="Sign-in unavailable:" testId="no-signin">
            production sign-in requires an OIDC provider, which is an open operator decision
            (ADR-0005).
          </StateBox>
        )
      ) : !overview!.ok ? (
        <Failure failure={overview!} what="the global overview" />
      ) : (
        await children(overview!.data)
      )}
    </AppShell>
  );
}

const sum = (o: Record<string, number>, keys: string[]) =>
  keys.reduce((a, k) => a + (o[k] ?? 0), 0);

export function GlobalKpis({ o }: { o: GlobalOverview }) {
  const t = o.totals;
  const u = t.usage;
  return (
    <div
      className="mt-4 grid grid-cols-2 gap-3 md:grid-cols-4 xl:grid-cols-6"
      data-testid="global-kpis"
    >
      <Kpi
        label="Active projects"
        value={t.activeProjects}
        hint={`${t.memberProjects} member projects`}
      />
      <Kpi label="Active agents" value={t.activeAgents} hint="active agent instances" />
      <Kpi label="Running sessions" value={t.activeSessions} />
      <Kpi label="Running tasks" value={sum(t.tasks, ['ASSIGNED', 'RUNNING', 'VERIFYING'])} />
      <Kpi label="Queued tasks" value={sum(t.tasks, ['READY', 'QUEUED'])} />
      <Kpi
        label="Blocked tasks"
        value={sum(t.tasks, ['BLOCKED', 'WAITING', 'APPROVAL_REQUIRED'])}
      />
      <Kpi label="Open approvals" value={t.openApprovals} />
      <Kpi
        label="Verification"
        value={`${t.verification.accepted} ✓ / ${t.verification.open + t.verification.escalated} open`}
        hint={`${t.verification.rejectedOrBlocked} rejected/blocked, ${t.verification.invalidated} invalidated`}
      />
      <Kpi
        label="Security findings"
        value="—"
        quality="unavailable"
        hint="Security Operations arrive with WP-11"
      />
      {u.knownRecords === 0 ? (
        // No run reported usage: "0 tok" would be a claim; the figure is unknown (review minor 3).
        <Kpi
          label="Usage (actual)"
          value="unknown"
          quality="unknown"
          hint="no run has reported provider usage yet"
        />
      ) : (
        <Kpi
          label="Usage (actual)"
          value={`${fmtInt(u.actual.tokens)} tok`}
          quality="actual"
          hint={`${fmtMicros(u.actual.costMicros)} from ${u.knownRecords} reported runs${u.unknownRecords ? ` (partial: ${u.unknownRecords} unknown)` : ''}`}
        />
      )}
      <Kpi
        label="Usage (estimated)"
        value={`${fmtInt(u.estimated.tokens)} tok`}
        quality="estimated"
        hint={`${fmtMicros(u.estimated.costMicros)} pre-run estimates`}
      />
      <Kpi
        label="Usage unknown"
        value={`${u.unknownRecords} runs`}
        quality="unknown"
        hint="runs whose provider reported no usage; never guessed"
      />
    </div>
  );
}

export function Portfolio({ o }: { o: GlobalOverview }) {
  if (o.portfolio.length === 0)
    return (
      <Empty>
        This identity has no authorized projects.{' '}
        <Link href="/projects/new" className="underline">
          Create one
        </Link>{' '}
        (org owner/admin only).
      </Empty>
    );
  return (
    <Table
      caption="Project portfolio"
      head={[
        'Project',
        'Organization',
        'Lifecycle',
        'Progress',
        'Autonomy',
        'Budget (tokens)',
        'Verification',
        'Last activity',
      ]}
    >
      {o.portfolio.map((p) => {
        const a = p.aggregates;
        const done = a ? (a.tasks.byState.COMPLETED ?? 0) : 0;
        return (
          <tr key={p.id} data-project-row={p.id}>
            <Td>
              {p.access === 'member' ? (
                <Link href={`/projects/${p.id}/overview`} className="font-medium underline">
                  {p.name}
                </Link>
              ) : (
                <span>{p.name}</span>
              )}
              <div>
                <Mono>{p.id}</Mono>
              </div>
              {p.access === 'metadata' ? (
                <div className="text-xs text-muted">metadata only — no project membership</div>
              ) : (
                <div className="text-xs text-muted">{p.myRoles.join(', ')}</div>
              )}
            </Td>
            <Td>{p.organizationName}</Td>
            <Td>
              <Status value={p.lifecycle} />
              {a?.killSwitchEngaged ? (
                <div className="mt-1">
                  <Status value="KILL SWITCH" tone="bad" />
                </div>
              ) : null}
            </Td>
            <Td>
              {a ? (
                <span data-testid="progress">
                  {done} / {a.tasks.total} tasks completed
                  <span className="block text-xs text-muted">
                    all tasks, incl. internal verification &amp; orchestration tasks
                  </span>
                </span>
              ) : (
                <span className="text-muted">not authorized</span>
              )}
            </Td>
            <Td>{a ? (a.autonomyPreset ?? 'supervised (default)') : '—'}</Td>
            <Td>
              {a?.budget
                ? `${fmtInt(a.budget.consumed.tokens + a.budget.reserved.tokens)} / ${fmtInt(a.budget.limit.tokens)}`
                : a
                  ? 'not set'
                  : '—'}
            </Td>
            <Td>
              {a
                ? `${a.verification.accepted} accepted, ${a.verification.open + a.verification.escalated} open`
                : '—'}
            </Td>
            <Td>{a ? fmtTime(a.lastActivityAt) : '—'}</Td>
          </tr>
        );
      })}
    </Table>
  );
}

export async function RecentSessions({ limit }: { limit: number }) {
  const r = await call((c) => c.get('/api/v1/global/sessions', { query: { limit } }));
  if (!r.ok) return <Failure failure={r} what="sessions" />;
  if (r.data.items.length === 0) return <Empty>No sessions yet in your projects.</Empty>;
  return (
    <Table
      caption="Recent sessions"
      head={['Session', 'Project', 'Task', 'Role', 'Status', 'Worker', 'Duration']}
    >
      {r.data.items.map((s) => (
        <tr key={s.id}>
          <Td>
            <Link
              href={`/projects/${s.projectId}/sessions/${s.id}`}
              className="font-mono text-xs underline"
            >
              {shortId(s.id)}
            </Link>
          </Td>
          <Td mono>{shortId(s.projectId)}</Td>
          <Td className="max-w-[18rem] truncate" title={s.taskTitle}>
            {s.taskTitle}
          </Td>
          <Td className="whitespace-nowrap">{s.role}</Td>
          <Td>
            <Status value={s.status} />
          </Td>
          <Td>
            {s.worker ? (
              <>
                {s.worker.name} {s.worker.fake ? <Badge kind="fake">fake</Badge> : null}
              </>
            ) : (
              <span className="text-muted">not visible to your role</span>
            )}
          </Td>
          <Td className="whitespace-nowrap">{fmtDuration(s.durationMs)}</Td>
        </tr>
      ))}
    </Table>
  );
}

export async function RecentActivity({
  limit,
  typePrefix,
}: {
  limit: number;
  typePrefix?: string;
}) {
  const r = await call((c) =>
    c.get('/api/v1/global/activity', { query: { limit, ...(typePrefix ? { typePrefix } : {}) } }),
  );
  if (!r.ok) return <Failure failure={r} what="activity" />;
  if (r.data.items.length === 0) return <Empty>No activity yet.</Empty>;
  return (
    <Table
      caption="Global activity"
      head={['Time', 'Project', 'Event', 'Aggregate', 'Correlation']}
    >
      {r.data.items.map((e) => (
        <tr key={e.eventId}>
          <Td>{fmtTime(e.occurredAt)}</Td>
          <Td>
            <Link
              href={`/projects/${e.projectId}/overview`}
              className="font-mono text-xs underline"
            >
              {shortId(e.projectId)}
            </Link>
          </Td>
          <Td mono>{e.type}</Td>
          <Td mono>{shortId(e.aggregateId)}</Td>
          <Td mono>{e.correlationId.slice(0, 12)}</Td>
        </tr>
      ))}
    </Table>
  );
}

async function apiReadiness(): Promise<{
  status: string;
  dependencies: Record<string, string>;
} | null> {
  try {
    const r = await fetch(`${API_URL}/health/ready`, {
      cache: 'no-store',
      signal: AbortSignal.timeout(3000),
    });
    return (await r.json()) as { status: string; dependencies: Record<string, string> };
  } catch {
    return null;
  }
}

export async function Infrastructure({ o }: { o: GlobalOverview }) {
  const ready = await apiReadiness();
  const orgs = o.organizations.filter((x) => x.canReadWorkers);
  const workers = await Promise.all(
    orgs.map(async (org) => ({
      org,
      r: await call((c) => c.get('/api/v1/orgs/{orgId}/workers', { path: { orgId: org.id } })),
    })),
  );
  return (
    <div className="space-y-4">
      <div className="grid grid-cols-2 gap-3 md:grid-cols-4">
        <Kpi
          label="Control plane"
          value={ready ? ready.status : 'unreachable'}
          hint={
            ready
              ? Object.entries(ready.dependencies)
                  .map(([k, v]) => `${k}: ${v}`)
                  .join(' · ')
              : 'offline'
          }
        />
        <Kpi
          label="Queue lag"
          value={
            o.totals.oldestQueuedSeconds === null
              ? 'none'
              : fmtDuration(o.totals.oldestQueuedSeconds * 1000)
          }
          hint="age of the oldest queued task (member projects)"
        />
        <Kpi label="Kill switches engaged" value={o.totals.killSwitchesEngaged} />
        <Kpi
          label="Git providers"
          value="not configured"
          quality="unavailable"
          hint="no provider is wired in this deployment (G10b BLOCKED)"
        />
      </div>
      {orgs.length === 0 ? (
        <StateBox tone="warning" title="Permission denied." testId="forbidden">
          The worker registry is visible to organization owners/admins only.
        </StateBox>
      ) : (
        workers.map(({ org, r }) =>
          !r.ok ? (
            <Failure key={org.id} failure={r} what={`workers of ${org.name}`} />
          ) : r.data.items.length === 0 ? (
            <Empty key={org.id}>No workers enrolled in {org.name}.</Empty>
          ) : (
            <Table
              key={org.id}
              caption={`Workers of ${org.name}`}
              head={['Worker', 'Status', 'Sandbox', 'Projects', 'Last heartbeat']}
            >
              {r.data.items.map((w) => (
                <tr key={w.id}>
                  <Td>
                    {w.name} <Mono>{shortId(w.id)}</Mono>
                  </Td>
                  <Td>
                    <Status value={w.status} />
                  </Td>
                  <Td>{w.sandboxTier}</Td>
                  <Td>{w.projectIds.length}</Td>
                  <Td>{fmtTime(w.lastHeartbeatAt)}</Td>
                </tr>
              ))}
            </Table>
          ),
        )
      )}
      <Unavailable title="Storage, audit checkpoint and capacity metrics">
        No read model exposes them yet (operations dashboards are part of WP-12); the readiness
        probe above is the only live health signal.
      </Unavailable>
    </div>
  );
}

export function OrgSettings({ o }: { o: GlobalOverview }) {
  return (
    <div className="space-y-4">
      <Table caption="Organizations" head={['Organization', 'Your roles', 'Workers visible']}>
        {o.organizations.map((org) => (
          <tr key={org.id}>
            <Td>
              {org.name} <Mono>{org.id}</Mono>
            </Td>
            <Td>{org.myRoles.join(', ')}</Td>
            <Td>{org.canReadWorkers ? 'yes' : 'no (owner/admin only)'}</Td>
          </tr>
        ))}
      </Table>
      <Unavailable title="Users, teams, global policies, budgets and retention">
        Provider connections, API keys, local endpoints and subscription CLI presets live under{' '}
        <Link href="/global/providers" className="underline">
          Providers &amp; LLMs
        </Link>
        . Organization user/team/retention management APIs are not editable from the UI yet.
      </Unavailable>
    </div>
  );
}

export function SectionLink({ href, children }: { href: string; children: ReactNode }) {
  return (
    <Link href={href} className="text-sm underline">
      {children}
    </Link>
  );
}

export { Section };
