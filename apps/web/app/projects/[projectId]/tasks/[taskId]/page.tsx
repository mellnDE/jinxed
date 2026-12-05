import Link from 'next/link';
import { notFound } from 'next/navigation';
import { randomUUID } from 'node:crypto';
import {
  Empty,
  Failure,
  Mono,
  Notice,
  Section,
  Status,
  Table,
  Td,
} from '../../../../components/ui';
import { cancelTask } from '../../../../lib/actions';
import { call } from '../../../../lib/api';
import { fmtDuration, fmtTime, isUuid, shortId, TERMINAL_STATES } from '../../../../lib/format';
import { hasRole, one, pageProject, WRITERS, type SearchParams } from '../../../../lib/params';

export default async function TaskDetail({
  params,
  searchParams,
}: {
  params: Promise<{ projectId: string; taskId: string }>;
  searchParams: SearchParams;
}) {
  const { taskId } = await params;
  const p = await pageProject(params);
  if (!p) return null;
  if (!isUuid(taskId)) notFound();
  const sp = await searchParams;
  const [t, sessions, runs] = await Promise.all([
    call((c) =>
      c.get('/api/v1/projects/{projectId}/tasks/{taskId}', { path: { projectId: p.id, taskId } }),
    ),
    call((c) =>
      c.get('/api/v1/projects/{projectId}/sessions', {
        path: { projectId: p.id },
        query: { taskId },
      }),
    ),
    call((c) =>
      c.get('/api/v1/projects/{projectId}/verification/runs', {
        path: { projectId: p.id },
        query: { taskId },
      }),
    ),
  ]);
  if (!t.ok && t.kind === 'not_found') notFound();
  if (!t.ok) return <Failure failure={t} what="the task" />;
  const task = t.data;
  const canCancel = hasRole(p.myRoles, WRITERS) && !TERMINAL_STATES.has(task.state);
  return (
    <>
      <Notice ok={one(sp.ok)} error={one(sp.error)} reasons={one(sp.reasons)} />
      <Section
        title={`Task: ${task.title}`}
        id="task"
        actions={
          <form action={cancelTask}>
            <input type="hidden" name="projectId" value={p.id} />
            <input type="hidden" name="taskId" value={task.id} />
            <input type="hidden" name="version" value={task.version} />
            <input type="hidden" name="section" value={`tasks/${task.id}`} />
            <input type="hidden" name="idempotencyKey" value={`web-${randomUUID()}`} />
            <button
              type="submit"
              disabled={!canCancel}
              title={canCancel ? undefined : 'terminal state or missing writer role'}
              className="rounded border border-border px-2.5 py-1 text-sm disabled:opacity-50"
            >
              Cancel task
            </button>
          </form>
        }
      >
        <dl className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-1 text-sm" data-testid="task-detail">
          <dt className="text-muted">Id</dt>
          <dd>
            <Mono>{task.id}</Mono>
          </dd>
          <dt className="text-muted">State</dt>
          <dd>
            <Status value={task.state} />{' '}
            {task.failureKind ? <Mono>{task.failureKind}</Mono> : null}
          </dd>
          <dt className="text-muted">Kind / risk / classification</dt>
          <dd>
            {task.kind} · {task.riskClass} · {task.classification}
          </dd>
          <dt className="text-muted">Origin / depth</dt>
          <dd>
            {task.origin} · depth {task.depth}
            {task.parentTaskId ? (
              <>
                {' '}
                · parent{' '}
                <Link className="underline" href={`/projects/${p.id}/tasks/${task.parentTaskId}`}>
                  {shortId(task.parentTaskId)}
                </Link>
              </>
            ) : null}
          </dd>
          <dt className="text-muted">Input snapshot</dt>
          <dd>
            v{task.inputSnapshot.version} <Mono>{task.inputSnapshot.hash}</Mono>
          </dd>
          <dt className="text-muted">Goal</dt>
          <dd className="whitespace-pre-wrap">
            {typeof task.input.goal === 'string' ? (
              task.input.goal
            ) : (
              <span className="text-muted">redacted for this caller</span>
            )}
          </dd>
          <dt className="text-muted">Acceptance criteria</dt>
          <dd>
            <ol className="list-decimal pl-5">
              {task.acceptanceCriteria.map((c, i) => (
                <li key={i}>{c}</li>
              ))}
            </ol>
          </dd>
          <dt className="text-muted">Attempts</dt>
          <dd>
            {task.attemptCount} of max {task.maxRetries + 1}
          </dd>
          <dt className="text-muted">Deadline</dt>
          <dd>{fmtTime(task.deadlineAt)}</dd>
        </dl>
      </Section>
      <Section title="Sessions of this task" id="sessions">
        {!sessions.ok ? (
          <Failure failure={sessions} what="sessions" />
        ) : sessions.data.items.length === 0 ? (
          <Empty>No session yet (the task is waiting for a worker).</Empty>
        ) : (
          <Table
            caption="Sessions of this task"
            head={['Session', 'Attempt', 'Role', 'Status', 'Duration']}
          >
            {sessions.data.items.map((s) => (
              <tr key={s.id}>
                <Td>
                  <Link
                    className="font-mono text-xs underline"
                    href={`/projects/${p.id}/sessions/${s.id}`}
                  >
                    {shortId(s.id)}
                  </Link>
                </Td>
                <Td>{s.attemptNo}</Td>
                <Td>{s.role}</Td>
                <Td>
                  <Status value={s.status} />
                </Td>
                <Td>{fmtDuration(s.durationMs)}</Td>
              </tr>
            ))}
          </Table>
        )}
      </Section>
      <Section title="Verification" id="verification">
        {!runs.ok ? (
          <Failure failure={runs} what="verification runs" />
        ) : runs.data.items.length === 0 ? (
          <Empty>No verification run for this task.</Empty>
        ) : (
          <Table caption="Verification runs" head={['Run', 'Round', 'Status', 'Outcome', 'Gates']}>
            {runs.data.items.map((r) => (
              <tr key={r.id}>
                <Td>
                  <Link
                    className="font-mono text-xs underline"
                    href={`/projects/${p.id}/verification/${r.id}`}
                  >
                    {shortId(r.id)}
                  </Link>
                </Td>
                <Td>{r.round}</Td>
                <Td>
                  <Status value={r.status} />
                </Td>
                <Td>{r.outcome ? <Status value={r.outcome} /> : '—'}</Td>
                <Td>{r.gatesPassed === null ? 'pending' : r.gatesPassed ? 'passed' : 'failed'}</Td>
              </tr>
            ))}
          </Table>
        )}
      </Section>
    </>
  );
}
