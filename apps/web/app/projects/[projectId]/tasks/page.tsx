import Link from 'next/link';
import { TaskGraphView } from '../../../components/task-graph';
import { Empty, Failure, Mono, Section, Status, Table, Td } from '../../../components/ui';
import { call } from '../../../lib/api';
import { fmtTime, shortId } from '../../../lib/format';
import { one, pageProject, type ProjectParams, type SearchParams } from '../../../lib/params';

/** Task graph (DAG) with the accessible table alternative (same read model). */
export default async function TasksPage({
  params,
  searchParams,
}: {
  params: ProjectParams;
  searchParams: SearchParams;
}) {
  const p = await pageProject(params);
  if (!p) return null;
  const sp = await searchParams;
  const state = one(sp.state);
  const g = await call((c) =>
    c.get('/api/v1/projects/{projectId}/task-graph', { path: { projectId: p.id } }),
  );
  if (!g.ok) return <Failure failure={g} what="the task graph" />;
  const rows = g.data.nodes.filter((n) => !state || n.state === state);
  const states = [...new Set(g.data.nodes.map((n) => n.state))].sort();
  return (
    <>
      <Section
        title="Task graph"
        id="graph"
        description={`Delegation, dependency and verification edges.${g.data.truncated ? ' Showing the newest 500 tasks.' : ''}`}
      >
        {g.data.nodes.length === 0 ? (
          <Empty>No tasks yet.</Empty>
        ) : (
          <TaskGraphView projectId={p.id} nodes={g.data.nodes} edges={g.data.edges} />
        )}
      </Section>
      <Section
        title="Tasks (table view)"
        id="table"
        actions={
          <nav aria-label="State filter" className="flex flex-wrap gap-2 text-sm">
            <Link
              href={`/projects/${p.id}/tasks`}
              className="underline"
              aria-current={!state ? 'true' : undefined}
            >
              all
            </Link>
            {states.map((s) => (
              <Link
                key={s}
                href={`/projects/${p.id}/tasks?state=${s}`}
                className="underline"
                aria-current={state === s ? 'true' : undefined}
              >
                {s}
              </Link>
            ))}
          </nav>
        }
      >
        {rows.length === 0 ? (
          <Empty>No tasks match.</Empty>
        ) : (
          <Table
            caption="Tasks"
            head={[
              'Task',
              'Type',
              'State',
              'Parent',
              'Depends on / verifies',
              'Attempts',
              'Created',
            ]}
          >
            {rows.map((n) => {
              const incoming = g.data.edges.filter((e) => e.to === n.id);
              return (
                <tr key={n.id}>
                  <Td>
                    <Link href={`/projects/${p.id}/tasks/${n.id}`} className="underline">
                      {n.title}
                    </Link>{' '}
                    <Mono>{shortId(n.id)}</Mono>
                  </Td>
                  <Td>{n.nodeType}</Td>
                  <Td>
                    <Status value={n.state} />
                  </Td>
                  <Td mono>{n.parentTaskId ? shortId(n.parentTaskId) : '—'}</Td>
                  <Td mono>
                    {incoming
                      .filter((e) => e.type !== 'delegation')
                      .map((e) => `${e.type}:${shortId(e.from)}`)
                      .join(' ') || '—'}
                  </Td>
                  <Td>{n.attempts}</Td>
                  <Td>{fmtTime(n.createdAt)}</Td>
                </tr>
              );
            })}
          </Table>
        )}
      </Section>
    </>
  );
}
