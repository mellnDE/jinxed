import Link from 'next/link';
import { randomUUID } from 'node:crypto';
import { LiveEvents } from '../../../components/live-events';
import { TaskForm } from '../../../components/task-form';
import {
  Empty,
  Failure,
  Kpi,
  Mono,
  Notice,
  Section,
  Status,
  Table,
  Td,
} from '../../../components/ui';
import { call } from '../../../lib/api';
import { fmtInt, fmtMicros, fmtTime, shortId } from '../../../lib/format';
import { loadOverview } from '../../../lib/loaders';
import {
  hasRole,
  one,
  pageProject,
  WRITERS,
  type ProjectParams,
  type SearchParams,
} from '../../../lib/params';

export default async function ProjectOverview({
  params,
  searchParams,
}: {
  params: ProjectParams;
  searchParams: SearchParams;
}) {
  const p = await pageProject(params);
  if (!p) return null;
  const sp = await searchParams;
  const [overview, tasks, budget] = await Promise.all([
    loadOverview(),
    call((c) =>
      c.get('/api/v1/projects/{projectId}/tasks', {
        path: { projectId: p.id },
        query: { limit: 25 },
      }),
    ),
    call((c) => c.get('/api/v1/projects/{projectId}/budget', { path: { projectId: p.id } })),
  ]);
  const a = overview.ok
    ? (overview.data.portfolio.find((x) => x.id === p.id)?.aggregates ?? null)
    : null;
  const loadedAt = new Date().toISOString().replace('T', ' ').slice(0, 19) + 'Z';
  const disabledReason =
    p.lifecycle !== 'ACTIVE'
      ? `Tasks can be submitted only to an ACTIVE project (current: ${p.lifecycle}).`
      : !hasRole(p.myRoles, WRITERS)
        ? `Submitting tasks requires ${WRITERS.join(', ')}.`
        : !budget.ok
          ? 'Set a project budget first (Project Settings).'
          : null;
  return (
    <>
      <Notice ok={one(sp.ok)} error={one(sp.error)} reasons={one(sp.reasons)} />
      {a ? (
        <div
          className="mt-4 grid grid-cols-2 gap-3 md:grid-cols-3 xl:grid-cols-6"
          data-testid="project-kpis"
        >
          <Kpi
            label="Tasks"
            value={a.tasks.total}
            hint={`${a.tasks.byState.COMPLETED ?? 0} completed`}
            href={`/projects/${p.id}/tasks`}
          />
          <Kpi
            label="Running"
            value={
              (a.tasks.byState.RUNNING ?? 0) +
              (a.tasks.byState.ASSIGNED ?? 0) +
              (a.tasks.byState.VERIFYING ?? 0)
            }
          />
          <Kpi
            label="Queued"
            value={(a.tasks.byState.QUEUED ?? 0) + (a.tasks.byState.READY ?? 0)}
          />
          <Kpi
            label="Open approvals"
            value={a.openApprovals}
            href={`/projects/${p.id}/autonomy#approvals`}
          />
          <Kpi
            label="Active sessions"
            value={a.activeSessions}
            href={`/projects/${p.id}/sessions`}
          />
          <Kpi
            label="Verification"
            value={`${a.verification.accepted} ✓`}
            hint={`${a.verification.open + a.verification.escalated} open`}
            href={`/projects/${p.id}/verification`}
          />
          <Kpi
            label="Usage (actual)"
            value={`${fmtInt(a.usage.actual.tokens)} tok`}
            quality="actual"
            hint={fmtMicros(a.usage.actual.costMicros)}
          />
          <Kpi
            label="Usage (estimated)"
            value={`${fmtInt(a.usage.estimated.tokens)} tok`}
            quality="estimated"
          />
          <Kpi label="Usage unknown" value={`${a.usage.unknownRecords} runs`} quality="unknown" />
        </div>
      ) : overview.ok ? null : (
        <Failure failure={overview} what="project KPIs" />
      )}
      <div className="grid gap-x-6 xl:grid-cols-5">
        <div className="xl:col-span-3">
          <Section
            title="New task"
            id="new-task"
            description="General or software task with goal, acceptance criteria, budget, risk and verification."
          >
            <TaskForm
              projectId={p.id}
              idempotencyKey={`web-${randomUUID()}`}
              disabledReason={disabledReason}
              remainingTokens={budget.ok ? budget.data.remaining.tokens : null}
            />
          </Section>
        </div>
        <div className="xl:col-span-2">
          <Section
            title="Live events"
            id="live"
            description="Server-Sent Events of this project only; reconnects with the last event id."
          >
            <LiveEvents key={p.id} projectId={p.id} loadedAt={loadedAt} />
          </Section>
        </div>
      </div>
      <Section
        title="Recent tasks"
        id="tasks"
        actions={
          <Link href={`/projects/${p.id}/tasks`} className="text-sm underline">
            Task graph
          </Link>
        }
      >
        {!tasks.ok ? (
          <Failure failure={tasks} what="tasks" />
        ) : tasks.data.items.length === 0 ? (
          <Empty>No tasks yet.</Empty>
        ) : (
          <Table
            caption="Recent tasks"
            head={['Task', 'State', 'Kind', 'Risk', 'Attempts', 'Updated']}
          >
            {[...tasks.data.items]
              .sort((x, y) => (x.createdAt < y.createdAt ? 1 : -1))
              .map((t) => (
                <tr key={t.id} data-task-row={t.id}>
                  <Td>
                    <Link href={`/projects/${p.id}/tasks/${t.id}`} className="underline">
                      {t.title}
                    </Link>{' '}
                    <Mono>{shortId(t.id)}</Mono>
                  </Td>
                  <Td>
                    <Status value={t.state} />
                  </Td>
                  <Td>{t.kind}</Td>
                  <Td>{t.riskClass}</Td>
                  <Td>{t.attemptCount}</Td>
                  <Td>{fmtTime(t.updatedAt)}</Td>
                </tr>
              ))}
          </Table>
        )}
      </Section>
    </>
  );
}
