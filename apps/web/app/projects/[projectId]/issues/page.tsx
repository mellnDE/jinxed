import Link from 'next/link';
import { Badge, Empty, Section, Status, Table, Td } from '../../../components/ui';
import { DisabledWrite, GitFailure, gitWriteReason } from '../../../components/git';
import { call } from '../../../lib/api';
import { fmtTime, shortId } from '../../../lib/format';
import { pageProject, type ProjectParams } from '../../../lib/params';

/** Issues & PRs on the WP-10 API. Titles come from the provider and are rendered as untrusted text. */
export default async function IssuesPage({ params }: { params: ProjectParams }) {
  const p = await pageProject(params);
  if (!p) return null;
  const path = { projectId: p.id };
  const [issues, prs] = await Promise.all([
    call((c) => c.get('/api/v1/projects/{projectId}/git/issues', { path })),
    call((c) => c.get('/api/v1/projects/{projectId}/git/pull-requests', { path })),
  ]);
  const available = issues.ok;
  return (
    <>
      <Section
        title="Issues"
        id="issues"
        actions={<DisabledWrite label="Create issue" reason={gitWriteReason(p, available)} />}
        description="Synced issues with triage. Issue content is untrusted input; converting an issue to a task goes through policy."
      >
        {!issues.ok ? (
          <GitFailure failure={issues} what="issues" />
        ) : issues.data.items.length === 0 ? (
          <Empty>No synced issues.</Empty>
        ) : (
          <Table
            caption="Issues"
            head={['#', 'Title', 'State', 'Triage', 'Labels', 'Work task', 'Synced']}
          >
            {issues.data.items.map((i) => (
              <tr key={i.id}>
                <Td>{i.number}</Td>
                <Td>
                  {i.title} <Badge kind="unverified">untrusted</Badge>
                </Td>
                <Td>
                  <Status value={i.state} />
                </Td>
                <Td>
                  {i.triage.category} · {i.triage.priority}
                  {i.triage.confidential ? ' · confidential' : ''}
                </Td>
                <Td mono>{i.labels.join(', ') || '—'}</Td>
                <Td>
                  {i.workTaskId ? (
                    <Link className="underline" href={`/projects/${p.id}/tasks/${i.workTaskId}`}>
                      {shortId(i.workTaskId)}
                    </Link>
                  ) : (
                    '—'
                  )}
                </Td>
                <Td>{fmtTime(i.syncedAt)}</Td>
              </tr>
            ))}
          </Table>
        )}
      </Section>
      <Section
        title="Pull requests"
        id="pull-requests"
        actions={<DisabledWrite label="Merge" reason={gitWriteReason(p, available, true)} />}
        description="Merge eligibility is computed by the server (checks, approvals, verification, policy)."
      >
        {!prs.ok ? (
          <GitFailure failure={prs} what="pull requests" />
        ) : prs.data.items.length === 0 ? (
          <Empty>No synced pull requests.</Empty>
        ) : (
          <Table
            caption="Pull requests"
            head={['#', 'Title', 'State', 'Branches', 'Merge state', 'Task', 'Synced']}
          >
            {prs.data.items.map((r) => (
              <tr key={r.id}>
                <Td>{r.number}</Td>
                <Td>
                  {r.title} {r.draft ? <Badge kind="info">draft</Badge> : null}{' '}
                  {r.fromFork ? <Badge kind="info">fork</Badge> : null}
                </Td>
                <Td>
                  <Status value={r.state} />
                </Td>
                <Td mono>
                  {r.headBranch} → {r.baseBranch}
                </Td>
                <Td>{r.mergeState}</Td>
                <Td>
                  {r.taskId ? (
                    <Link className="underline" href={`/projects/${p.id}/tasks/${r.taskId}`}>
                      {shortId(r.taskId)}
                    </Link>
                  ) : (
                    '—'
                  )}
                </Td>
                <Td>{fmtTime(r.syncedAt)}</Td>
              </tr>
            ))}
          </Table>
        )}
      </Section>
    </>
  );
}
