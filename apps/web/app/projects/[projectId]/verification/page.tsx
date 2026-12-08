import Link from 'next/link';
import { Badge, Empty, Failure, Kpi, Section, Status, Table, Td } from '../../../components/ui';
import { call } from '../../../lib/api';
import { fmtTime, shortId } from '../../../lib/format';
import { pageProject, type ProjectParams } from '../../../lib/params';

/**
 * Verification Center (spec §16.3). Lists the project's verification runs as the API returns them. The API applies
 * the blind-isolation policies: a pending blind reviewer never sees its subject here, so nothing is disclosed early.
 */
export default async function VerificationPage({ params }: { params: ProjectParams }) {
  const p = await pageProject(params);
  if (!p) return null;
  const r = await call((c) =>
    c.get('/api/v1/projects/{projectId}/verification/runs', { path: { projectId: p.id } }),
  );
  if (!r.ok) return <Failure failure={r} what="verification runs" />;
  const runs = r.data.items;
  const count = (f: (s: (typeof runs)[number]) => boolean) => runs.filter(f).length;
  return (
    <>
      <div className="mt-6 grid grid-cols-2 gap-3 md:grid-cols-5" data-testid="verification-kpis">
        <Kpi label="Open" value={count((v) => v.outcome === null)} />
        <Kpi label="Accepted" value={count((v) => v.outcome === 'ACCEPTED')} />
        <Kpi label="Changes requested" value={count((v) => v.outcome === 'CHANGES_REQUESTED')} />
        <Kpi
          label="Rejected / blocked"
          value={count((v) => v.outcome === 'REJECTED' || v.outcome === 'BLOCKED')}
        />
        <Kpi label="Human escalation" value={count((v) => v.outcome === 'HUMAN_ESCALATION')} />
      </div>
      <Section
        title="Verification runs"
        id="verification"
        description="Standard, critical, peer_review (iterative rework), and council (3-seat adversarial consensus) verification runs per subject task. Gates are computed by the server; this view never overrides them."
      >
        {runs.length === 0 ? (
          <Empty>No verification runs yet. Runs start when an executor reports a result.</Empty>
        ) : (
          <Table
            caption="Verification runs"
            head={[
              'Run',
              'Subject task',
              'Round',
              'Profile',
              'Status',
              'Outcome',
              'Gates',
              'Candidate',
              'Created',
            ]}
          >
            {runs.map((v) => (
              <tr key={v.id} data-run-outcome={v.outcome ?? 'pending'}>
                <Td>
                  <Link
                    href={`/projects/${p.id}/verification/${v.id}`}
                    className="font-mono text-xs underline"
                  >
                    {shortId(v.id)}
                  </Link>
                </Td>
                <Td>
                  <Link
                    href={`/projects/${p.id}/tasks/${v.subjectTaskId}`}
                    className="font-mono text-xs underline"
                  >
                    {shortId(v.subjectTaskId)}
                  </Link>
                </Td>
                <Td>{v.round}</Td>
                <Td>
                  {v.profile}
                  {v.profile === 'council' && v.councilSize ? ` (${v.councilSize} seats)` : ''}
                </Td>
                <Td>
                  <Status value={v.status} />
                </Td>
                <Td>{v.outcome ? <Status value={v.outcome} /> : 'pending'}</Td>
                <Td>
                  {v.gatesPassed === null ? (
                    'pending'
                  ) : v.gatesPassed ? (
                    <Status value="PASSED" tone="ok" />
                  ) : (
                    <Status value="FAILED" tone="bad" />
                  )}
                </Td>
                <Td>
                  {v.candidateFake ? (
                    <Badge kind="fake">fake candidate</Badge>
                  ) : v.candidateDigest ? (
                    <span className="font-mono text-xs">{v.candidateDigest.slice(0, 12)}</span>
                  ) : (
                    '—'
                  )}
                </Td>
                <Td>{fmtTime(v.createdAt)}</Td>
              </tr>
            ))}
          </Table>
        )}
      </Section>
    </>
  );
}
