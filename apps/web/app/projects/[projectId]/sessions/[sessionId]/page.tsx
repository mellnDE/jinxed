import Link from 'next/link';
import { notFound } from 'next/navigation';
import {
  Badge,
  Empty,
  Failure,
  Kpi,
  Mono,
  Section,
  Status,
  Table,
  Td,
} from '../../../../components/ui';
import { call, type SessionDetail } from '../../../../lib/api';
import { fmtDuration, fmtInt, fmtMicros, fmtTime, isUuid, shortId } from '../../../../lib/format';
import { one, pageProject, type SearchParams } from '../../../../lib/params';

const TABS = [
  ['timeline', 'Timeline'],
  ['tools', 'Tools'],
  ['messages', 'Messages'],
  ['context', 'Context'],
  ['artifacts', 'Artifacts'],
  ['costs', 'Costs / Usage'],
  ['verify', 'Verify'],
] as const;
type Tab = (typeof TABS)[number][0];

/**
 * Deep Inspection (spec §16.4) of one session in its project scope. Deep-linkable tabs (?tab=) and timeline filter
 * (?kind=). Only the redacted read model is shown: no payloads, no tool parameters, no hidden reasoning. Where the
 * backend has no data yet the tab says so instead of inventing it.
 */
export default async function SessionInspector({
  params,
  searchParams,
}: {
  params: Promise<{ projectId: string; sessionId: string }>;
  searchParams: SearchParams;
}) {
  const { sessionId } = await params;
  const p = await pageProject(params);
  if (!p) return null;
  if (!isUuid(sessionId)) notFound();
  const sp = await searchParams;
  const tab = (TABS.some(([t]) => t === one(sp.tab)) ? one(sp.tab) : 'timeline') as Tab;
  const r = await call((c) =>
    c.get('/api/v1/projects/{projectId}/sessions/{sessionId}', {
      path: { projectId: p.id, sessionId },
    }),
  );
  if (!r.ok && r.kind === 'not_found') notFound();
  if (!r.ok) return <Failure failure={r} what="this session" />;
  const d = r.data;
  const s = d.session;
  const base = `/projects/${p.id}/sessions/${s.id}`;
  return (
    <>
      <nav aria-label="Session breadcrumb" className="mt-4 text-sm text-muted">
        <Link href={`/projects/${p.id}/sessions`} className="underline">
          Sessions
        </Link>{' '}
        / <span className="font-mono">{shortId(s.id)}</span>
      </nav>
      <Section title={`Session ${shortId(s.id)} — ${s.role}`} id="session">
        <div
          className="grid grid-cols-2 gap-3 md:grid-cols-4 xl:grid-cols-6"
          data-testid="session-summary"
        >
          <Kpi label="Status" value={<Status value={s.status} />} />
          <Kpi
            label="Task"
            value={
              <Link className="text-base underline" href={`/projects/${p.id}/tasks/${s.taskId}`}>
                {d.task.title}
              </Link>
            }
            hint={`attempt ${s.attemptNo} · task ${d.task.state}`}
          />
          <Kpi label="Zone" value={<span className="text-base">{s.zone}</span>} />
          <Kpi
            label="Agent / worker"
            value={<span className="text-base">{s.worker ? s.worker.name : 'not visible'}</span>}
            hint={
              s.worker ? (
                <>
                  {s.worker.harness} / {s.worker.modelFamily ?? 'family unknown'} ·{' '}
                  {s.worker.sandboxTier} {s.worker.fake ? <Badge kind="fake">fake</Badge> : null}
                </>
              ) : (
                'the worker registry is visible to managers only'
              )
            }
          />
          <Kpi
            label="Duration"
            value={<span className="text-base">{fmtDuration(s.durationMs)}</span>}
            hint={`${fmtTime(s.startedAt ?? s.createdAt)} → ${s.finishedAt ? fmtTime(s.finishedAt) : 'running'}`}
          />
          <Kpi
            label="Tokens (actual)"
            value={
              <span className="text-base">
                {d.usage.totals.knownRecords ? fmtInt(d.usage.totals.actual.tokens) : 'unknown'}
              </span>
            }
            quality={d.usage.totals.knownRecords ? 'actual' : 'unknown'}
            hint={
              d.usage.totals.knownRecords && d.usage.totals.unknownRecords
                ? `partial: ${d.usage.totals.unknownRecords} unknown (sum of reported runs only)`
                : undefined
            }
          />
        </div>
        <p className="mt-2 text-xs text-muted">
          Session <Mono>{s.id}</Mono> · project <Mono>{p.id}</Mono>
          {d.instance ? (
            <>
              {' '}
              · instance {d.instance.role} ({d.instance.harness}/{d.instance.modelFamily})
            </>
          ) : null}
          {s.heartbeatAt ? <> · last heartbeat {fmtTime(s.heartbeatAt)}</> : null} · checkpoints:
          none recorded by the runtime
        </p>
      </Section>
      <nav aria-label="Inspector tabs" className="mt-4 flex flex-wrap gap-1 border-b border-border">
        {TABS.map(([t, label]) => (
          <Link
            key={t}
            href={`${base}?tab=${t}`}
            aria-current={tab === t ? 'page' : undefined}
            className={`rounded-t px-3 py-1.5 text-sm ${tab === t ? 'border border-b-0 border-border bg-surface font-semibold' : 'text-muted hover:text-text'}`}
          >
            {label}
          </Link>
        ))}
      </nav>
      <div
        className="rounded-b-lg border border-t-0 border-border bg-surface p-4"
        data-testid={`tab-${tab}`}
      >
        {tab === 'timeline' ? <Timeline d={d} base={base} kind={one(sp.kind)} /> : null}
        {tab === 'tools' ? <Tools d={d} /> : null}
        {tab === 'messages' ? <Messages d={d} /> : null}
        {tab === 'context' ? <Context d={d} /> : null}
        {tab === 'artifacts' ? <Artifacts d={d} /> : null}
        {tab === 'costs' ? <Costs d={d} /> : null}
        {tab === 'verify' ? <Verify d={d} projectId={p.id} /> : null}
      </div>
    </>
  );
}

function Timeline({ d, base, kind }: { d: SessionDetail; base: string; kind: string | undefined }) {
  const kinds = ['transition', 'event', 'attempt'];
  const k = kind && kinds.includes(kind) ? kind : undefined;
  const rows = d.timeline.filter((e) => !k || e.kind === k);
  return (
    <>
      <nav aria-label="Timeline filter" className="mb-2 flex gap-3 text-sm">
        <Link
          href={`${base}?tab=timeline`}
          className="underline"
          aria-current={!k ? 'true' : undefined}
        >
          all
        </Link>
        {kinds.map((x) => (
          <Link
            key={x}
            href={`${base}?tab=timeline&kind=${x}`}
            className="underline"
            aria-current={k === x ? 'true' : undefined}
          >
            {x}s
          </Link>
        ))}
      </nav>
      {rows.length === 0 ? (
        <Empty>No entries.</Empty>
      ) : (
        <Table caption="Session timeline" head={['Time', 'Kind', 'Entry', 'Reason', 'Correlation']}>
          {rows.map((e, i) => (
            <tr key={i} data-timeline-label={e.label}>
              <Td>{fmtTime(e.at)}</Td>
              <Td>{e.kind}</Td>
              <Td mono>{e.label}</Td>
              <Td mono>{e.reason ?? '—'}</Td>
              <Td mono>{e.correlationId ? e.correlationId.slice(0, 12) : '—'}</Td>
            </tr>
          ))}
        </Table>
      )}
    </>
  );
}

function Tools({ d }: { d: SessionDetail }) {
  return (
    <>
      <p className="mb-2 text-sm text-muted">
        Tool and action requests of this session with their policy decision. Parameters and outputs
        are not shown (only the payload hash); raw payload access needs an explicit grant that the
        UI does not request.
      </p>
      {d.tools.length === 0 ? (
        <Empty>This session made no tool or action requests.</Empty>
      ) : (
        <Table
          caption="Tool requests"
          head={[
            'Time',
            'Action',
            'Resource',
            'Decision',
            'Reason codes',
            'Execution',
            'Payload hash',
          ]}
        >
          {d.tools.map((t) => (
            <tr key={t.id}>
              <Td>{fmtTime(t.createdAt)}</Td>
              <Td mono>{t.action}</Td>
              <Td mono>{t.resourceId}</Td>
              <Td>
                <Status value={t.decision} />
              </Td>
              <Td mono>{[...t.reasonCodes, ...t.obligations].join(', ') || '—'}</Td>
              <Td>
                {t.execution ? (
                  <>
                    {t.execution.status} · {t.execution.executor}
                    {t.execution.approvalId ? ` · approval ${shortId(t.execution.approvalId)}` : ''}
                  </>
                ) : (
                  'not executed'
                )}
              </Td>
              <Td mono>{t.payloadHash.slice(0, 16)}…</Td>
            </tr>
          ))}
        </Table>
      )}
    </>
  );
}

function Messages({ d }: { d: SessionDetail }) {
  return (
    <>
      <p className="mb-2 text-sm text-muted">
        Authorized message metadata (sender, recipient, delivery status, classification). Message
        bodies are not part of this read model; a message never grants access to the artifacts it
        references.
      </p>
      {d.messages.length === 0 ? (
        <Empty>No messages were sent or received in this session.</Empty>
      ) : (
        <Table
          caption="Messages"
          head={[
            'Time',
            'Direction',
            'Type',
            'From → to',
            'Delivery',
            'Classification',
            'Size / refs',
          ]}
        >
          {d.messages.map((m) => (
            <tr key={m.id}>
              <Td>{fmtTime(m.createdAt)}</Td>
              <Td>{m.direction}</Td>
              <Td>{m.type}</Td>
              <Td mono>
                {m.senderId} → {m.recipientId}
              </Td>
              <Td>
                <Status value={m.deliveryStatus} />
              </Td>
              <Td>{m.classification}</Td>
              <Td>
                {m.payloadBytes} B · {m.artifactRefs} refs
              </Td>
            </tr>
          ))}
        </Table>
      )}
    </>
  );
}

function Context({ d }: { d: SessionDetail }) {
  return (
    <dl className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-2 text-sm">
      <dt className="text-muted">Task input</dt>
      <dd>
        snapshot v{d.task.inputVersion} <Mono>{d.task.inputHash}</Mono> ·{' '}
        {d.task.acceptanceCriteria} acceptance criteria · {d.context.inputArtifactRefs} input
        artifact references
      </dd>
      <dt className="text-muted">Classification</dt>
      <dd>
        {d.task.classification} · risk {d.task.riskClass}
      </dd>
      <dt className="text-muted">Agent session / context</dt>
      <dd>
        {d.context.agentSession ? (
          <>
            session <Mono>{shortId(d.context.agentSession.id)}</Mono> · zone{' '}
            {d.context.agentSession.zone} · context{' '}
            <Mono>{shortId(d.context.agentSession.contextId)}</Mono> ·{' '}
            <Status value={d.context.agentSession.status} />
          </>
        ) : (
          'no orchestration agent session (worker execution session only)'
        )}
      </dd>
      <dt className="text-muted">Memory entries</dt>
      <dd>
        <Badge kind="unknown">not visible</Badge> memory is bound to the agent session by RLS and is
        not readable from the inspector.
      </dd>
      <dt className="text-muted">Model context usage</dt>
      <dd>
        <Badge kind="unknown">unknown</Badge> no harness reports context-window usage yet.
      </dd>
      <dt className="text-muted">Zone isolation</dt>
      <dd>
        Content of other verification zones is never shown here (database blind policies apply to
        this view).
      </dd>
    </dl>
  );
}

function Artifacts({ d }: { d: SessionDetail }) {
  return (
    <>
      {d.result ? (
        <div className="mb-3 text-sm">
          <span className="text-muted">Reported summary</span>{' '}
          <Badge kind="info">untrusted agent output</Badge>
          <p
            className="mt-1 whitespace-pre-wrap rounded border border-border bg-bg p-2 font-mono text-xs"
            data-testid="result-summary"
          >
            {d.result.summary ?? '(none)'}
          </p>
          {d.result.rejectedOutputs ? (
            <p className="text-xs text-warning">
              {d.result.rejectedOutputs} outputs were rejected by the worker.
            </p>
          ) : null}
        </div>
      ) : null}
      {d.artifacts.length === 0 ? (
        <Empty>This session reported no artifacts.</Empty>
      ) : (
        <Table caption="Artifacts" head={['Ref', 'Name', 'SHA-256', 'Size', 'Type', 'State']}>
          {d.artifacts.map((a) => (
            <tr key={a.ref}>
              <Td mono>{a.ref}</Td>
              <Td>
                {a.visible ? (
                  a.name
                ) : (
                  <span className="text-muted">no grant — metadata hidden</span>
                )}
              </Td>
              <Td mono>{a.sha256 ? `${a.sha256.slice(0, 16)}…` : '—'}</Td>
              <Td>{a.sizeBytes ?? '—'}</Td>
              <Td>{a.mimeType ?? '—'}</Td>
              <Td>{a.state ?? '—'}</Td>
            </tr>
          ))}
        </Table>
      )}
      <p className="mt-2 text-xs text-muted">
        Versions are immutable and content-addressed; downloads require an artifact grant (policy).
      </p>
    </>
  );
}

function Costs({ d }: { d: SessionDetail }) {
  const t = d.usage.totals;
  return (
    <>
      <div className="grid grid-cols-2 gap-3 md:grid-cols-4" data-testid="usage-kpis">
        <Kpi
          label="Actual"
          value={`${fmtInt(t.actual.tokens)} tok`}
          quality="actual"
          hint={`${fmtMicros(t.actual.costMicros)} · ${t.knownRecords} reported runs`}
        />
        <Kpi
          label="Estimated"
          value={`${fmtInt(t.estimated.tokens)} tok`}
          quality="estimated"
          hint={fmtMicros(t.estimated.costMicros)}
        />
        <Kpi
          label="Unknown"
          value={`${t.unknownRecords} runs`}
          quality="unknown"
          hint="no usage reported — never guessed"
        />
        <Kpi
          label="Charged to budget"
          value={`${fmtInt(t.charged.tokens)} tok`}
          hint={fmtMicros(t.charged.costMicros)}
        />
      </div>
      <p className="mt-2 text-xs text-muted">
        Provider price revision: <Badge kind="unknown">unknown</Badge> (no provider price table
        exists yet).
      </p>
      <h3 className="mt-4 text-sm font-semibold">Usage records</h3>
      {d.usage.records.length === 0 ? (
        <Empty>No usage records for this session.</Empty>
      ) : (
        <Table
          caption="Usage records"
          head={['Time', 'Source', 'Estimated', 'Actual', 'Charged', 'Overrun']}
        >
          {d.usage.records.map((u) => (
            <tr key={u.id}>
              <Td>{fmtTime(u.createdAt)}</Td>
              <Td mono>{u.source}</Td>
              <Td>{fmtInt(u.estimated.tokens)} tok</Td>
              <Td>
                {u.actual ? (
                  `${fmtInt(u.actual.tokens)} tok`
                ) : (
                  <Badge kind="unknown">unknown</Badge>
                )}
              </Td>
              <Td>{fmtInt(u.charged.tokens)} tok</Td>
              <Td>{u.overrun ? 'yes' : 'no'}</Td>
            </tr>
          ))}
        </Table>
      )}
      <h3 className="mt-4 text-sm font-semibold">Budget reservations</h3>
      {d.usage.reservations.length === 0 ? (
        <Empty>No reservations bound to this session.</Empty>
      ) : (
        <Table caption="Reservations" head={['Time', 'Status', 'Reserved']}>
          {d.usage.reservations.map((x) => (
            <tr key={x.id}>
              <Td>{fmtTime(x.createdAt)}</Td>
              <Td>
                <Status value={x.status} />
              </Td>
              <Td>{fmtInt(x.reserved.tokens)} tok</Td>
            </tr>
          ))}
        </Table>
      )}
    </>
  );
}

function Verify({ d, projectId }: { d: SessionDetail; projectId: string }) {
  return d.verification.length === 0 ? (
    <Empty>No verification run is linked to this session’s task.</Empty>
  ) : (
    <Table
      caption="Verification"
      head={['Run', 'Relation', 'Round', 'Blind lock', 'Status', 'Outcome', 'Gates']}
    >
      {d.verification.map((v) => (
        <tr key={v.runId} data-verification-outcome={v.outcome ?? ''}>
          <Td>
            <Link
              href={`/projects/${projectId}/verification/${v.runId}`}
              className="font-mono text-xs underline"
            >
              {shortId(v.runId)}
            </Link>
          </Td>
          <Td>
            {v.relation === 'subject'
              ? 'this task is the subject'
              : 'this session reviews the subject'}
          </Td>
          <Td>{v.round}</Td>
          <Td>
            {v.blindLocked ? (
              <Status value="LOCKED" tone="ok" />
            ) : (
              <Status value="NOT LOCKED" tone="warn" />
            )}
          </Td>
          <Td>
            <Status value={v.status} />
          </Td>
          <Td>{v.outcome ? <Status value={v.outcome} /> : 'pending'}</Td>
          <Td>{v.gatesPassed === null ? 'pending' : v.gatesPassed ? 'passed' : 'failed'}</Td>
        </tr>
      ))}
    </Table>
  );
}
