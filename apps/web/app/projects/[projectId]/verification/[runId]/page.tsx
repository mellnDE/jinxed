import Link from 'next/link';
import { notFound } from 'next/navigation';
import { Badge, Empty, Failure, Mono, Section, Status, Table, Td } from '../../../../components/ui';
import { call } from '../../../../lib/api';
import { fmtTime, isUuid, shortId } from '../../../../lib/format';
import { pageProject } from '../../../../lib/params';

const GATES = [
  ['blindLocked', 'Blind review locked before disclosure'],
  ['adversarialReviewed', 'Adversarial review done'],
  ['runnerPassed', 'Runner evidence passed'],
  ['claimsSupported', 'Every claim supported by evidence'],
  ['familySeparated', 'Model families separated'],
  ['policyCurrent', 'Policy revision current'],
  ['independent', 'Reviews independent'],
] as const;

/** One verification run: gates, independence, reviews (no report bodies), claims, evidence and decisions. */
export default async function VerificationRunPage({
  params,
}: {
  params: Promise<{ projectId: string; runId: string }>;
}) {
  const { runId } = await params;
  const p = await pageProject(params);
  if (!p) return null;
  if (!isUuid(runId)) notFound();
  const path = { projectId: p.id, runId };
  const [run, claims, evidence] = await Promise.all([
    call((c) => c.get('/api/v1/projects/{projectId}/verification/runs/{runId}', { path })),
    call((c) => c.get('/api/v1/projects/{projectId}/verification/runs/{runId}/claims', { path })),
    call((c) => c.get('/api/v1/projects/{projectId}/verification/runs/{runId}/evidence', { path })),
  ]);
  if (!run.ok && run.kind === 'not_found') notFound();
  if (!run.ok) return <Failure failure={run} what="this verification run" />;
  const v = run.data;
  return (
    <>
      <nav aria-label="Verification breadcrumb" className="mt-4 text-sm text-muted">
        <Link href={`/projects/${p.id}/verification`} className="underline">
          Verification
        </Link>{' '}
        / <span className="font-mono">{shortId(v.id)}</span>
      </nav>
      <Section
        title={`Verification run ${shortId(v.id)} (round ${v.round} / ${v.maxReviewRounds})`}
        id="run"
      >
        <dl className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-1 text-sm" data-testid="run-summary">
          <dt className="text-muted">Subject task</dt>
          <dd>
            <Link className="underline" href={`/projects/${p.id}/tasks/${v.subjectTaskId}`}>
              {v.subjectTaskId}
            </Link>
          </dd>
          <dt className="text-muted">Status / outcome</dt>
          <dd data-testid="run-outcome">
            <Status value={v.status} /> {v.outcome ? <Status value={v.outcome} /> : 'pending'}
          </dd>
          <dt className="text-muted">Profile</dt>
          <dd>
            {v.profile}
            {v.profile === 'council' ? ` (${v.councilSize} seats)` : ''} · runner{' '}
            {v.requiresRunner ? 'required' : 'not required'} · family separation{' '}
            {v.requiresFamilySeparation ? 'required' : 'not required'} · human{' '}
            {v.requiresHuman ? 'required' : 'not required'}
          </dd>
          <dt className="text-muted">Bound hashes</dt>
          <dd>
            <Mono>
              input {v.inputHash.slice(0, 12)} · criteria {v.criteriaHash.slice(0, 12)} · snapshot{' '}
              {v.snapshotHash.slice(0, 12)} · lock {v.lockHash ? v.lockHash.slice(0, 12) : 'none'} ·
              bundle {v.bundleHash ? v.bundleHash.slice(0, 12) : 'none'}
            </Mono>
          </dd>
          <dt className="text-muted">Policy revision</dt>
          <dd>
            <Mono>{v.policyRevision}</Mono>
          </dd>
          <dt className="text-muted">Candidate</dt>
          <dd>
            {v.candidateDigest ? <Mono>{v.candidateDigest}</Mono> : 'none'}{' '}
            {v.candidateFake ? <Badge kind="fake">fake</Badge> : null}
          </dd>
          <dt className="text-muted">Reason codes</dt>
          <dd>
            <Mono>{v.reasonCodes.join(', ') || '—'}</Mono>
          </dd>
        </dl>
      </Section>
      {v.reworkFeedback && typeof v.reworkFeedback === 'object' ? (
        <Section
          title="Rework feedback"
          id="rework-feedback"
          description="Structured feedback forwarded to the executor on CHANGES_REQUESTED."
        >
          <ReworkFeedbackCard feedback={v.reworkFeedback} />
        </Section>
      ) : null}
      <Section
        title="Gates"
        id="gates"
        description="All gates must pass for ACCEPTED. Computed server-side when the run is decided."
      >
        {!v.gates ? (
          <Empty>Gates are evaluated when the run is decided.</Empty>
        ) : (
          <ul className="grid gap-1 text-sm md:grid-cols-2" data-testid="gates">
            {GATES.map(([k, label]) => {
              const val = v.gates?.[k];
              return (
                <li key={k}>
                  {val === undefined ? (
                    <Status value="N/A" />
                  ) : val ? (
                    <Status value="PASS" tone="ok" />
                  ) : (
                    <Status value="FAIL" tone="bad" />
                  )}{' '}
                  {label}
                </li>
              );
            })}
          </ul>
        )}
        {v.independence ? (
          <p className="mt-2 text-xs text-muted">
            Independence scoring {v.independence.scoring} · contaminated reviews{' '}
            {v.independence.contaminatedReviews}
            {v.independence.blind ? (
              <>
                {' '}
                · blind reviewer saw solution:{' '}
                {v.independence.blind.sawExecutionSolution ? 'yes' : 'no'}, separate family:{' '}
                {v.independence.blind.separateModelFamily}
              </>
            ) : null}
          </p>
        ) : null}
      </Section>
      <Section
        title="Reviews"
        id="reviews"
        description="Report bodies are not shown; only their hashes. Blind reviewers see nothing of the subject until their report is locked."
      >
        {v.reviews.length === 0 ? (
          <Empty>No reviews yet.</Empty>
        ) : (
          <Table
            caption="Reviews"
            head={['Review', 'Kind', 'Status', 'Reviewer session', 'Report hash', 'Reason codes']}
          >
            {v.reviews.map((rv) => (
              <tr key={rv.id} data-review-kind={rv.kind}>
                <Td mono>{shortId(rv.id)}</Td>
                <Td>
                  {rv.kind} {rv.fake ? <Badge kind="fake">fake</Badge> : null}
                </Td>
                <Td>
                  <Status value={rv.status} />
                </Td>
                <Td>
                  {rv.taskId ? (
                    <Link className="underline" href={`/projects/${p.id}/tasks/${rv.taskId}`}>
                      task {shortId(rv.taskId)}
                    </Link>
                  ) : (
                    '—'
                  )}
                </Td>
                <Td mono>{rv.reportHash ? rv.reportHash.slice(0, 16) : 'not yet locked'}</Td>
                <Td mono>{rv.reasonCodes.join(', ') || '—'}</Td>
              </tr>
            ))}
          </Table>
        )}
      </Section>
      <Section
        title="Claims"
        id="claims"
        description="One claim per acceptance criterion; status derives from evidence only."
      >
        {!claims.ok ? (
          <Failure failure={claims} what="claims" />
        ) : claims.data.items.length === 0 ? (
          <Empty>No claims recorded.</Empty>
        ) : (
          <Table
            caption="Claims"
            head={['Criterion', 'Statement', 'Type', 'Source', 'Status', 'Evidence']}
          >
            {claims.data.items.map((c) => (
              <tr key={c.id}>
                <Td>#{c.criterion}</Td>
                <Td>{c.statement}</Td>
                <Td>{c.claimType}</Td>
                <Td>{c.source}</Td>
                <Td>
                  <Status
                    value={c.status}
                    tone={
                      c.status === 'supported' || c.status === 'verified'
                        ? 'ok'
                        : c.status === 'contradicted'
                          ? 'bad'
                          : 'warn'
                    }
                  />
                </Td>
                <Td>{c.evidenceIds.length}</Td>
              </tr>
            ))}
          </Table>
        )}
      </Section>
      <Section title="Evidence" id="evidence">
        {!evidence.ok ? (
          <Failure failure={evidence} what="evidence" />
        ) : evidence.data.items.length === 0 ? (
          <Empty>No evidence recorded.</Empty>
        ) : (
          <Table
            caption="Evidence"
            head={['Type', 'Producer', 'Retrieval', 'Content hash', 'Created']}
          >
            {evidence.data.items.map((e) => (
              <tr key={e.id}>
                <Td>
                  {e.type} {e.fake ? <Badge kind="fake">fake</Badge> : null}
                </Td>
                <Td>{e.producer}</Td>
                <Td>{e.retrievalMethod}</Td>
                <Td mono>{e.contentHash.slice(0, 16)}…</Td>
                <Td>{fmtTime(e.createdAt)}</Td>
              </tr>
            ))}
          </Table>
        )}
      </Section>
      <Section title="Decisions" id="decisions">
        {v.decisions.length === 0 ? (
          <Empty>No arbitration decision yet.</Empty>
        ) : (
          <Table
            caption="Decisions"
            head={['Time', 'Source', 'Decision', 'Reason codes', 'Bundle', 'Decided by']}
          >
            {v.decisions.map((d) => (
              <tr key={d.id}>
                <Td>{fmtTime(d.createdAt)}</Td>
                <Td>{d.source}</Td>
                <Td>
                  <Status value={d.decision} />
                </Td>
                <Td mono>{d.reasonCodes.join(', ') || '—'}</Td>
                <Td mono>{d.bundleHash.slice(0, 12)}</Td>
                <Td mono>{shortId(d.decidedBy)}</Td>
              </tr>
            ))}
          </Table>
        )}
      </Section>
    </>
  );
}

function listStrings(v: unknown): string[] {
  return Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : [];
}

function ReworkFeedbackCard({ feedback }: { feedback: Record<string, unknown> }) {
  const summary = typeof feedback.summary === 'string' ? feedback.summary : null;
  const round = typeof feedback.reviewRound === 'number' ? feedback.reviewRound : null;
  const blockerClaims = listStrings(feedback.blockerClaims);
  const suggestedFixes = listStrings(feedback.suggestedFixes);
  const reviewerNotes = listStrings(feedback.reviewerNotes);
  return (
    <div
      className="space-y-2 rounded border border-border p-3 text-sm"
      data-testid="rework-feedback"
    >
      {round !== null ? <div className="text-xs text-muted">Review round {round}</div> : null}
      {summary ? <p>{summary}</p> : null}
      {blockerClaims.length > 0 ? (
        <div>
          <div className="text-xs font-semibold text-muted">Blocker claims</div>
          <ul className="list-disc pl-5 text-xs">
            {blockerClaims.map((b, i) => (
              <li key={i}>{b}</li>
            ))}
          </ul>
        </div>
      ) : null}
      {suggestedFixes.length > 0 ? (
        <div>
          <div className="text-xs font-semibold text-muted">Suggested fixes</div>
          <ul className="list-disc pl-5 text-xs">
            {suggestedFixes.map((s, i) => (
              <li key={i}>{s}</li>
            ))}
          </ul>
        </div>
      ) : null}
      {reviewerNotes.length > 0 ? (
        <div>
          <div className="text-xs font-semibold text-muted">Reviewer notes</div>
          <ul className="list-disc pl-5 text-xs">
            {reviewerNotes.map((n, i) => (
              <li key={i}>{n}</li>
            ))}
          </ul>
        </div>
      ) : null}
    </div>
  );
}
