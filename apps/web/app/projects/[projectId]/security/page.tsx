import Link from 'next/link';
import {
  Empty,
  Failure,
  Mono,
  Section,
  Status,
  Table,
  Td,
  Unavailable,
} from '../../../components/ui';
import { call } from '../../../lib/api';
import { fmtTime, shortId } from '../../../lib/format';
import { one, pageProject, type ProjectParams, type SearchParams } from '../../../lib/params';

/** Security & audit: the project audit trail (owner/admin/auditor; details withheld) and policy denials. */
export default async function SecurityPage({
  params,
  searchParams,
}: {
  params: ProjectParams;
  searchParams: SearchParams;
}) {
  const p = await pageProject(params);
  if (!p) return null;
  const sp = await searchParams;
  const deny = one(sp.decision) === 'deny';
  const r = await call((c) =>
    c.get('/api/v1/projects/{projectId}/audit/events', {
      path: { projectId: p.id },
      query: { limit: 200 },
    }),
  );
  const rows = r.ok
    ? r.data.items.filter((e) => !deny || /deny|denied|refused/i.test(e.decision))
    : [];
  const base = `/projects/${p.id}/security`;
  return (
    <>
      <Section
        title="Audit trail"
        id="audit"
        description="Append-only, hash-chained project audit events (action, resource, decision). Details are not returned."
        actions={
          <nav aria-label="Audit filter" className="flex gap-3 text-sm">
            <Link href={base} className="underline" aria-current={!deny ? 'true' : undefined}>
              all
            </Link>
            <Link
              href={`${base}?decision=deny`}
              className="underline"
              aria-current={deny ? 'true' : undefined}
            >
              denials only
            </Link>
          </nav>
        }
      >
        {!r.ok ? (
          <Failure failure={r} what="the audit trail" />
        ) : rows.length === 0 ? (
          <Empty>No audit events{deny ? ' with a denial' : ''}.</Empty>
        ) : (
          <Table
            caption="Audit events"
            head={['Time', 'Action', 'Resource', 'Version', 'Decision', 'Actor', 'Request']}
          >
            {rows.map((e) => (
              <tr key={e.id} data-audit-action={e.action}>
                <Td>{fmtTime(e.occurredAt)}</Td>
                <Td mono>{e.action}</Td>
                <Td mono>
                  {e.resourceType}:{shortId(e.resourceId)}
                </Td>
                <Td>{e.resourceVersion ?? '—'}</Td>
                <Td>
                  <Status value={e.decision} />
                </Td>
                <Td mono>{shortId(e.actorId)}</Td>
                <Td mono>{e.requestId.slice(0, 12)}</Td>
              </tr>
            ))}
          </Table>
        )}
      </Section>
      <Section title="Security findings" id="findings">
        <Unavailable title="Findings, scans and secret detection">
          No security scanning backend exists before WP-11; no finding is shown as clean or open.
          See the policy simulator under{' '}
          <Link className="underline" href={`/projects/${p.id}/autonomy#simulator`}>
            Autonomy & Policies
          </Link>{' '}
          for enforced denials.
        </Unavailable>
        <p className="mt-2 text-xs text-muted">
          Audit checkpoint verification status: <Mono>unavailable</Mono> from the UI.
        </p>
      </Section>
    </>
  );
}
