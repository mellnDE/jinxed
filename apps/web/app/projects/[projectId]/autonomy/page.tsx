import { randomUUID } from 'node:crypto';
import { Simulator } from '../../../components/simulator';
import {
  Badge,
  Empty,
  Failure,
  Mono,
  Notice,
  Section,
  Status,
  Table,
  Td,
} from '../../../components/ui';
import { changeAutonomy, decideApproval, killSwitch } from '../../../lib/actions';
import { call, type Approval } from '../../../lib/api';
import { fmtTime, shortId } from '../../../lib/format';
import { loadOverview } from '../../../lib/loaders';
import {
  hasRole,
  MANAGERS,
  one,
  pageProject,
  type ProjectParams,
  type SearchParams,
} from '../../../lib/params';

const SIM_ACTIONS = [
  'report.write',
  'workspace.patch.write',
  'fake.external_write',
  'git.branch.push',
  'issue.create',
  'pr.create',
  'pr.merge',
  'release.create',
  'deploy.production',
  'autonomy.modify',
  'policy.modify',
  'git.branch.protection_bypass',
];
const input = 'max-w-full rounded border border-border bg-bg px-2 py-1 text-text';
const btn =
  'rounded border border-border px-3 py-1.5 text-sm font-medium hover:bg-elevated disabled:cursor-not-allowed disabled:text-muted';

/**
 * Autonomy & Policies (spec §16.3): effective policy, preset matrix, simulator, autonomy change with four-eyes
 * approval, the approval queue (each approval shows the EXACT bound action) and the kill switch.
 */
export default async function AutonomyPage({
  params,
  searchParams,
}: {
  params: ProjectParams;
  searchParams: SearchParams;
}) {
  const p = await pageProject(params);
  if (!p) return null;
  const sp = await searchParams;
  const path = { projectId: p.id };
  const [policy, autonomy, approvals, overview] = await Promise.all([
    call((c) => c.get('/api/v1/projects/{projectId}/policy', { path })),
    call((c) => c.get('/api/v1/projects/{projectId}/autonomy', { path })),
    call((c) => c.get('/api/v1/projects/{projectId}/approvals', { path })),
    loadOverview(),
  ]);
  const me = overview.ok ? overview.data.principal.id : null;
  const manager = hasRole(p.myRoles, MANAGERS);
  const owner = p.myRoles.includes('project_owner');
  const items = approvals.ok ? approvals.data.items : [];
  const open = items.filter((a) => a.status === 'requested');
  const usable = items.filter((a) => a.status === 'approved' && a.action === 'autonomy.modify');
  return (
    <>
      <Notice ok={one(sp.ok)} error={one(sp.error)} reasons={one(sp.reasons)} />
      <Section
        title={`Approval queue (${open.length} open)`}
        id="approvals"
        description="Every approval is bound to one exact action: action, resource, resource version, payload hash and policy revision. Approving it authorizes nothing else, and the requester cannot approve their own request."
      >
        {!approvals.ok ? (
          <Failure failure={approvals} what="approvals" />
        ) : items.length === 0 ? (
          <Empty>No approvals for this project.</Empty>
        ) : (
          <ul className="grid gap-3 lg:grid-cols-2" data-testid="approval-list">
            {items.slice(0, 50).map((a) => (
              <ApprovalCard key={a.id} a={a} projectId={p.id} me={me} canDecide={manager} />
            ))}
          </ul>
        )}
      </Section>
      <Section
        title="Autonomy"
        id="autonomy"
        description="Lowering autonomy applies at once. Raising it or widening the external action scope needs the project owner AND a second person’s approval: submit, have it approved, then apply with the approval."
      >
        {!autonomy.ok ? (
          <Failure failure={autonomy} what="the autonomy profile" />
        ) : (
          <>
            <p className="text-sm" data-testid="autonomy-current">
              Current preset <Status value={autonomy.data.preset} tone="info" /> v
              {autonomy.data.presetVersion} · revision {autonomy.data.revision} · external actions{' '}
              {autonomy.data.externalActionScope.enabled
                ? `enabled for ${autonomy.data.externalActionScope.targets.join(', ') || 'no target'}`
                : 'disabled'}
            </p>
            <form
              action={changeAutonomy}
              className="mt-3 flex flex-wrap items-end gap-3 text-sm *:max-w-full"
              data-testid="autonomy-form"
            >
              <input type="hidden" name="projectId" value={p.id} />
              <input type="hidden" name="idempotencyKey" value={`web-${randomUUID()}`} />
              <input type="hidden" name="section" value="autonomy" />
              <input type="hidden" name="revision" value={autonomy.data.revision} />
              <label>
                <span className="block text-muted">Preset</span>
                <select name="preset" className={input} defaultValue={autonomy.data.preset}>
                  {autonomy.data.presets.map((x) => (
                    <option key={x.id} value={x.id} disabled={x.status !== 'available'}>
                      {x.id}
                      {x.status !== 'available'
                        ? ` — unavailable (${x.unavailableReason ?? 'not enabled'})`
                        : ''}
                    </option>
                  ))}
                </select>
              </label>
              <label>
                <span className="block text-muted">External actions</span>
                <select
                  name="externalEnabled"
                  className={input}
                  defaultValue={String(autonomy.data.externalActionScope.enabled)}
                >
                  <option value="false">disabled</option>
                  <option value="true">enabled</option>
                </select>
              </label>
              <label>
                <span className="block text-muted">Targets (comma separated)</span>
                <input
                  name="targets"
                  className={input}
                  defaultValue={autonomy.data.externalActionScope.targets.join(', ')}
                  maxLength={2000}
                />
              </label>
              <label>
                <span className="block text-muted">Apply with approval</span>
                <select name="approvalId" className={input} defaultValue="">
                  <option value="">none (request one if needed)</option>
                  {usable.map((a) => (
                    <option key={a.id} value={a.id}>
                      {shortId(a.id)} · payload {a.payloadHash.slice(0, 10)}
                    </option>
                  ))}
                </select>
              </label>
              <button
                type="submit"
                className={btn}
                disabled={!owner}
                title={owner ? undefined : 'requires project_owner'}
              >
                Submit change
              </button>
              {!owner ? <span className="text-xs text-muted">Requires project_owner.</span> : null}
            </form>
            <div className="mt-4">
              <Table
                caption="Preset matrix"
                head={['Category', ...autonomy.data.presets.map((x) => x.id)]}
              >
                {Object.keys(autonomy.data.presets[0]?.matrix ?? {}).map((cat) => (
                  <tr key={cat}>
                    <Td mono>{cat}</Td>
                    {autonomy.data.presets.map((x) => (
                      <Td key={x.id}>
                        {String((x.matrix as Record<string, unknown>)[cat] ?? '—')}
                        {x.id === autonomy.data.preset ? (
                          <span className="sr-only"> (current)</span>
                        ) : null}
                      </Td>
                    ))}
                  </tr>
                ))}
              </Table>
              <p className="mt-1 text-xs text-muted">
                autonomous and yolo stay unavailable until gate G13; the server refuses them.
              </p>
            </div>
          </>
        )}
      </Section>
      <Section title="Effective policy" id="policy">
        {!policy.ok ? (
          <Failure failure={policy} what="the policy state" />
        ) : (
          <>
            <dl className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-1 text-sm">
              <dt className="text-muted">Revision</dt>
              <dd>
                <Mono>{policy.data.policyRevision}</Mono> (engine {policy.data.engineVersion})
              </dd>
              <dt className="text-muted">Check path</dt>
              <dd>
                <Mono>{policy.data.checkPath.join(' → ')}</Mono>
              </dd>
              <dt className="text-muted">Hard denies</dt>
              <dd>
                <Mono>{policy.data.hardDenies.join(', ')}</Mono>
              </dd>
              <dt className="text-muted">Kill switch</dt>
              <dd data-testid="killswitch-state">
                {policy.data.killSwitch?.engaged ? (
                  <Status value="ENGAGED" tone="bad" />
                ) : (
                  <Status value="RELEASED" tone="ok" />
                )}
              </dd>
              <dt className="text-muted">Bindings</dt>
              <dd>
                {policy.data.bindings === null ? (
                  <Badge kind="unknown">not visible to your role</Badge>
                ) : policy.data.bindings.length === 0 ? (
                  'none (defaults)'
                ) : (
                  policy.data.bindings
                    .map((b) => `${b.level}${b.target ? `:${b.target}` : ''} r${b.revision}`)
                    .join(', ')
                )}
              </dd>
            </dl>
            <form
              action={killSwitch}
              className="mt-3 flex flex-wrap items-end gap-2 text-sm *:max-w-full"
            >
              <input type="hidden" name="projectId" value={p.id} />
              <input type="hidden" name="idempotencyKey" value={`web-${randomUUID()}`} />
              <input type="hidden" name="section" value="autonomy" />
              <input type="hidden" name="revision" value={policy.data.killSwitch?.revision ?? 0} />
              <input
                type="hidden"
                name="engaged"
                value={policy.data.killSwitch?.engaged ? 'false' : 'true'}
              />
              <label>
                <span className="block text-muted">Reason (required, audited)</span>
                <input name="reason" required minLength={3} maxLength={500} className={input} />
              </label>
              <label className="flex items-center gap-2">
                <input type="checkbox" name="confirm" value="yes" required />
                <span>I confirm</span>
              </label>
              <button type="submit" className={btn}>
                {policy.data.killSwitch?.engaged ? 'Release kill switch' : 'Engage kill switch'}
              </button>
            </form>
          </>
        )}
      </Section>
      <Section
        title="Policy simulator"
        id="simulator"
        description="Dry-run of one action against the current persisted policy. No side effects."
      >
        <Simulator projectId={p.id} actions={SIM_ACTIONS} />
      </Section>
    </>
  );
}

function ApprovalCard({
  a,
  projectId,
  me,
  canDecide,
}: {
  a: Approval;
  projectId: string;
  me: string | null;
  canDecide: boolean;
}) {
  const self = me !== null && a.requestedBy === me;
  const reason =
    a.status !== 'requested'
      ? `already ${a.status}`
      : self
        ? 'you requested this — a second person must decide'
        : !canDecide
          ? 'requires project_owner or project_admin'
          : null;
  return (
    <li
      className="rounded-lg border border-border bg-elevated p-3 text-sm"
      data-approval-id={a.id}
      data-approval-status={a.status}
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <strong className="font-mono">{a.action}</strong>
        <Status value={a.status} />
      </div>
      <div className="mt-2" data-testid="approval-payload">
        <div className="text-xs text-muted">
          What you approve (the exact payload; the server checked it re-hashes to the payload hash
          below)
        </div>
        {a.payloadPreview ? (
          <pre className="mt-1 whitespace-pre-wrap break-all rounded border border-border bg-bg p-2 font-mono text-xs">
            {JSON.stringify(a.payloadPreview, null, 2)}
          </pre>
        ) : (
          <p className="mt-1 text-xs text-warning">
            The payload of this action is not displayable (it may carry untrusted or sensitive
            content). Decide only if you can verify the payload hash out of band.
          </p>
        )}
      </div>
      <dl className="mt-2 grid grid-cols-[auto_1fr] gap-x-3 gap-y-0.5 break-all text-xs">
        <dt className="text-muted">Resource</dt>
        <dd className="font-mono" data-bound="resourceId">
          {a.resourceId}
        </dd>
        <dt className="text-muted">Resource version</dt>
        <dd className="font-mono" data-bound="resourceVersion">
          {a.resourceVersion ?? '—'}
        </dd>
        <dt className="text-muted">Payload hash</dt>
        <dd className="font-mono" data-bound="payloadHash">
          {a.payloadHash}
        </dd>
        <dt className="text-muted">Policy revision</dt>
        <dd className="font-mono" data-bound="policyRevision">
          {a.policyRevision}
        </dd>
        <dt className="text-muted">Risk</dt>
        <dd>
          {a.riskClass}
          {a.obligations.length ? ` · obligations ${a.obligations.join(', ')}` : ''}
        </dd>
        <dt className="text-muted">Reason codes</dt>
        <dd className="font-mono">{a.reasonCodes.join(', ') || '—'}</dd>
        <dt className="text-muted">Requested</dt>
        <dd>
          {fmtTime(a.createdAt)} by <span className="font-mono">{shortId(a.requestedBy)}</span>
          {self ? ' (you)' : ''}
        </dd>
        <dt className="text-muted">Expires</dt>
        <dd>{fmtTime(a.expiresAt)}</dd>
        {a.decidedBy ? (
          <>
            <dt className="text-muted">Decided</dt>
            <dd>
              {fmtTime(a.decidedAt)} by <span className="font-mono">{shortId(a.decidedBy)}</span>
            </dd>
          </>
        ) : null}
      </dl>
      {a.status === 'requested' ? (
        <div className="mt-3 flex flex-wrap items-center gap-2">
          {(['approve', 'deny'] as const).map((verb) => (
            <form key={verb} action={decideApproval}>
              <input type="hidden" name="projectId" value={projectId} />
              <input type="hidden" name="section" value="autonomy" />
              <input type="hidden" name="approvalId" value={a.id} />
              <input type="hidden" name="version" value={a.version} />
              <input type="hidden" name="verb" value={verb} />
              <input type="hidden" name="idempotencyKey" value={`web-${randomUUID()}`} />
              <button
                type="submit"
                className={`${btn} min-h-11 min-w-24`}
                disabled={reason !== null}
              >
                {verb === 'approve' ? 'Approve this exact action' : 'Deny'}
              </button>
            </form>
          ))}
          {reason ? (
            <span className="text-xs text-muted" data-testid="decide-disabled">
              {reason}
            </span>
          ) : null}
        </div>
      ) : null}
    </li>
  );
}
