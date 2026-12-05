import { randomUUID } from 'node:crypto';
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
import { saveProfile } from '../../../lib/actions';
import { call } from '../../../lib/api';
import { fmtTime, shortId } from '../../../lib/format';
import {
  hasRole,
  MANAGERS,
  one,
  pageProject,
  type ProjectParams,
  type SearchParams,
} from '../../../lib/params';

const select = 'mt-1 block w-full rounded border border-border bg-bg px-2 py-1 text-text';

/** Orchestration: Primary/Co profile (immutable revisions), plans and clarification questions. */
export default async function OrchestrationPage({
  params,
  searchParams,
}: {
  params: ProjectParams;
  searchParams: SearchParams;
}) {
  const p = await pageProject(params);
  if (!p) return null;
  const sp = await searchParams;
  const [profile, defs, plans, questions] = await Promise.all([
    call((c) => c.get('/api/v1/projects/{projectId}/orchestration', { path: { projectId: p.id } })),
    call((c) =>
      c.get('/api/v1/orgs/{orgId}/agent-definitions', { path: { orgId: p.organizationId } }),
    ),
    call((c) =>
      c.get('/api/v1/projects/{projectId}/orchestration/plans', { path: { projectId: p.id } }),
    ),
    call((c) =>
      c.get('/api/v1/projects/{projectId}/orchestration/questions', { path: { projectId: p.id } }),
    ),
  ]);
  const manager = hasRole(p.myRoles, MANAGERS);
  const active = defs.ok ? defs.data.items.filter((d) => d.status === 'ACTIVE') : [];
  const bindings = [...new Map(active.map((d) => [`${d.harness}|${d.modelFamily}`, d])).values()];
  const cur = profile.ok ? profile.data : null;
  const curKey = (b: { harness: string; modelFamily: string } | null | undefined) =>
    b ? `${b.harness}|${b.modelFamily}` : '';
  return (
    <>
      <Notice ok={one(sp.ok)} error={one(sp.error)} reasons={one(sp.reasons)} />
      <Section
        title="Orchestration profile"
        id="profile"
        description="Primary and Co-Orchestrator are configured separately; every change creates a new immutable revision. Bindings come from the organization's registered agent definitions only — integrations that are not configured are never offered."
      >
        {!profile.ok ? (
          <Failure failure={profile} what="the orchestration profile" />
        ) : (
          <div className="grid gap-4 md:grid-cols-2">
            <dl
              className="grid grid-cols-[auto_1fr] gap-x-3 gap-y-1 text-sm"
              data-testid="profile-view"
            >
              <dt className="text-muted">Revision</dt>
              <dd>{cur!.revision}</dd>
              <dt className="text-muted">Valid</dt>
              <dd>
                <Status
                  value={cur!.valid ? 'VALID' : 'INVALID'}
                  tone={cur!.valid ? 'ok' : 'warn'}
                />
              </dd>
              <dt className="text-muted">Kind</dt>
              <dd>{cur!.kind}</dd>
              <dt className="text-muted">Primary</dt>
              <dd>
                {cur!.config.primary
                  ? `${cur!.config.primary.harness} / ${cur!.config.primary.modelFamily}`
                  : 'not configured'}
              </dd>
              <dt className="text-muted">Co-Orchestrator</dt>
              <dd>
                {cur!.config.coOrchestrator
                  ? `${cur!.config.coOrchestrator.harness} / ${cur!.config.coOrchestrator.modelFamily}`
                  : 'not configured'}
              </dd>
              <dt className="text-muted">Capability status</dt>
              <dd>
                <Badge kind="unverified">{cur!.capabilityStatus}</Badge>
              </dd>
              {cur!.problems.length ? (
                <>
                  <dt className="text-muted">Problems</dt>
                  <dd>
                    <ul className="list-disc pl-4">
                      {cur!.problems.map((x) => (
                        <li key={x}>{x}</li>
                      ))}
                    </ul>
                  </dd>
                </>
              ) : null}
            </dl>
            {bindings.length === 0 ? (
              <Empty>
                No agent definition is registered in this organization. Register one under{' '}
                <em>Agents &amp; Roles</em> first.
              </Empty>
            ) : (
              <form
                action={saveProfile}
                className="space-y-3 text-sm"
                aria-label="Edit orchestration profile"
              >
                <input type="hidden" name="projectId" value={p.id} />
                <input type="hidden" name="section" value="orchestration" />
                <input type="hidden" name="revision" value={cur!.revision} />
                <input type="hidden" name="idempotencyKey" value={`web-${randomUUID()}`} />
                <label className="block">
                  <span className="text-muted">Profile kind</span>
                  <select name="kind" defaultValue={cur!.kind} className={select}>
                    {['development', 'research', 'security', 'release', 'general'].map((k) => (
                      <option key={k}>{k}</option>
                    ))}
                  </select>
                </label>
                <label className="block">
                  <span className="text-muted">Primary orchestrator (harness / model family)</span>
                  <select
                    name="primary"
                    defaultValue={curKey(cur!.config.primary)}
                    className={select}
                  >
                    <option value="">— none —</option>
                    {bindings.map((d) => (
                      <option key={`p-${d.id}`} value={`${d.harness}|${d.modelFamily}`}>
                        {d.harness} / {d.modelFamily} ({d.capabilityStatus})
                      </option>
                    ))}
                  </select>
                </label>
                <label className="block">
                  <span className="text-muted">
                    Co-Orchestrator (must use another model family)
                  </span>
                  <select
                    name="co"
                    defaultValue={curKey(cur!.config.coOrchestrator)}
                    className={select}
                  >
                    <option value="">— none —</option>
                    {bindings.map((d) => (
                      <option key={`c-${d.id}`} value={`${d.harness}|${d.modelFamily}`}>
                        {d.harness} / {d.modelFamily} ({d.capabilityStatus})
                      </option>
                    ))}
                  </select>
                </label>
                <button
                  type="submit"
                  disabled={!manager}
                  title={manager ? undefined : 'requires project_owner or project_admin'}
                  className="rounded bg-primary px-3 py-1.5 font-semibold text-black disabled:opacity-50"
                >
                  Save new revision
                </button>
                {!manager ? (
                  <p className="text-xs text-muted">Requires project_owner or project_admin.</p>
                ) : null}
              </form>
            )}
          </div>
        )}
      </Section>
      <Section
        title="Plans"
        id="plans"
        description="Plans proposed by the Primary and reviewed by the Co instance (newest first)."
      >
        {!plans.ok ? (
          <Failure failure={plans} what="plans" />
        ) : plans.data.items.length === 0 ? (
          <Empty>No orchestration requests yet.</Empty>
        ) : (
          <Table
            caption="Plans"
            head={['Plan', 'Request task', 'Round', 'Status', 'Co review', 'Created']}
          >
            {plans.data.items.map((x) => (
              <tr key={x.id}>
                <Td mono>{shortId(x.id)}</Td>
                <Td mono>{shortId(x.requestTaskId)}</Td>
                <Td>{x.round}</Td>
                <Td>
                  <Status value={x.status} />
                </Td>
                <Td>
                  {x.review ? `${x.review.decision} ${x.review.reasonCodes.join(', ')}` : '—'}
                </Td>
                <Td>{fmtTime(x.createdAt)}</Td>
              </tr>
            ))}
          </Table>
        )}
      </Section>
      <Section title="Clarification questions" id="questions">
        {!questions.ok ? (
          <Failure failure={questions} what="questions" />
        ) : questions.data.items.length === 0 ? (
          <Empty>No questions from the Primary.</Empty>
        ) : (
          <Table caption="Questions" head={['Question', 'Status', 'Answer', 'Created']}>
            {questions.data.items.map((x) => (
              <tr key={x.id}>
                <Td>
                  <span className="whitespace-pre-wrap">{x.text}</span> <Mono>{x.key}</Mono>
                </Td>
                <Td>
                  <Status value={x.status} />
                </Td>
                <Td>{x.answer ?? '—'}</Td>
                <Td>{fmtTime(x.createdAt)}</Td>
              </tr>
            ))}
          </Table>
        )}
      </Section>
    </>
  );
}
