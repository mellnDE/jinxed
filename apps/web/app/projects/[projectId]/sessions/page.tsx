import Link from 'next/link';
import { Badge, Empty, Failure, Section, Status, Table, Td } from '../../../components/ui';
import { call } from '../../../lib/api';
import { fmtDuration, fmtTime, shortId } from '../../../lib/format';
import { pageProject, type ProjectParams } from '../../../lib/params';

export default async function SessionsPage({ params }: { params: ProjectParams }) {
  const p = await pageProject(params);
  if (!p) return null;
  const r = await call((c) =>
    c.get('/api/v1/projects/{projectId}/sessions', {
      path: { projectId: p.id },
      query: { limit: 200 },
    }),
  );
  return (
    <Section
      title="Sessions"
      id="sessions"
      description="Every execution session (task attempt) of this project: executor, blind reviewer, adversarial reviewer, arbiter and orchestration sessions."
    >
      {!r.ok ? (
        <Failure failure={r} what="sessions" />
      ) : r.data.items.length === 0 ? (
        <Empty>No sessions yet.</Empty>
      ) : (
        <Table
          caption="Sessions"
          head={['Session', 'Task', 'Role / zone', 'Status', 'Worker', 'Started', 'Duration']}
        >
          {r.data.items.map((s) => (
            <tr key={s.id} data-session-role={s.role}>
              <Td>
                <Link
                  href={`/projects/${p.id}/sessions/${s.id}`}
                  className="font-mono text-xs underline"
                >
                  {shortId(s.id)}
                </Link>
              </Td>
              <Td>{s.taskTitle}</Td>
              <Td>
                {s.role} <span className="text-xs text-muted">({s.zone})</span>
              </Td>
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
              <Td>{fmtTime(s.startedAt ?? s.createdAt)}</Td>
              <Td>{fmtDuration(s.durationMs)}</Td>
            </tr>
          ))}
        </Table>
      )}
    </Section>
  );
}
