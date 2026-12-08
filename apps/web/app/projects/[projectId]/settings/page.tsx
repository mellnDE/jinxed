import { randomUUID } from 'node:crypto';
import Link from 'next/link';
import { TokenForm } from '../../../components/token-form';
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
  Unavailable,
} from '../../../components/ui';
import {
  addMember,
  grantProjectProvider,
  revokeProjectProvider,
  saveBudget,
  updateProjectOperatorAttested,
} from '../../../lib/actions';
import { call } from '../../../lib/api';
import { DEV_USERS, devAuthUiEnabled } from '../../../lib/dev-auth';
import { fmtInt, fmtMicros, fmtTime, shortId } from '../../../lib/format';
import { capabilityBadgeKind } from '../../../lib/harnesses';
import {
  hasRole,
  MANAGERS,
  one,
  pageProject,
  type ProjectParams,
  type SearchParams,
} from '../../../lib/params';

const input = 'max-w-full rounded border border-border bg-bg px-2 py-1 text-text';
const btn =
  'rounded border border-border px-3 py-1.5 text-sm font-medium hover:bg-elevated disabled:cursor-not-allowed disabled:text-muted';
const ROLES = ['project_admin', 'operator', 'contributor', 'reviewer', 'viewer', 'auditor'];

/** Project settings: budget, members, provider grants & operator-attested policy, worker enrollment. */
export default async function SettingsPage({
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
  const manager = hasRole(p.myRoles, MANAGERS);
  const [budget, members, grants, orgProviders, tokens] = await Promise.all([
    call((c) => c.get('/api/v1/projects/{projectId}/budget', { path })),
    call((c) => c.get('/api/v1/projects/{projectId}/members', { path })),
    call((c) => c.get('/api/v1/projects/{projectId}/providers', { path })),
    call((c) => c.get('/api/v1/orgs/{orgId}/providers', { path: { orgId: p.organizationId } })),
    call((c) => c.get('/api/v1/projects/{projectId}/worker-enrollment-tokens', { path })),
  ]);
  const why = manager ? null : 'requires project_owner or project_admin';
  const grantedList = grants.ok ? grants.data.items : [];
  return (
    <>
      <Notice ok={one(sp.ok)} error={one(sp.error)} reasons={one(sp.reasons)} />
      <Section
        title="Budget"
        id="budget"
        description="The project root budget. Amounts are in micro-units of the budget currency; no provider price table exists yet."
      >
        {!budget.ok ? (
          budget.kind === 'not_found' ? (
            <Empty>No budget is set. A project needs a budget before tasks can be scheduled.</Empty>
          ) : (
            <Failure failure={budget} what="the budget" />
          )
        ) : (
          <Table caption="Budget" head={['', 'Tokens', 'Cost']}>
            {(['limit', 'reserved', 'consumed', 'remaining'] as const).map((k) => (
              <tr key={k}>
                <Td>{k}</Td>
                <Td>{fmtInt(budget.data[k].tokens)}</Td>
                <Td>{fmtMicros(budget.data[k].costMicros)}</Td>
              </tr>
            ))}
          </Table>
        )}
        <form
          action={saveBudget}
          className="mt-3 flex flex-wrap items-end gap-3 text-sm *:max-w-full"
          data-testid="budget-form"
        >
          <input type="hidden" name="projectId" value={p.id} />
          <input type="hidden" name="idempotencyKey" value={`web-${randomUUID()}`} />
          <input type="hidden" name="section" value="settings" />
          <input type="hidden" name="version" value={budget.ok ? budget.data.version : 0} />
          <label>
            <span className="block text-muted">Token limit</span>
            <input
              name="tokens"
              type="number"
              min={0}
              required
              className={input}
              defaultValue={budget.ok ? budget.data.limit.tokens : 100000}
            />
          </label>
          <label>
            <span className="block text-muted">Cost limit (micro-units)</span>
            <input
              name="costMicros"
              type="number"
              min={0}
              required
              className={input}
              defaultValue={budget.ok ? budget.data.limit.costMicros : 10000000}
            />
          </label>
          <button type="submit" className={btn} disabled={!manager} title={why ?? undefined}>
            Save budget
          </button>
          {why ? <span className="text-xs text-muted">{why}</span> : null}
        </form>
      </Section>

      <Section
        title="Providers & Operator-Attested Policy"
        id="providers"
        description="Grant organization LLM providers (Cloud API, Ollama/vLLM, Subscription CLIs, MCP Bridge) to this project and control whether operator_attested harnesses are admitted for orchestration and sensitive tasks."
      >
        <div className="mb-4 rounded border border-border p-3 text-sm">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div>
              <div className="font-medium">
                Operator-attested harnesses:{' '}
                <Status
                  value={p.allowOperatorAttested ? 'ALLOWED' : 'BLOCKED'}
                  tone={p.allowOperatorAttested ? 'ok' : 'warn'}
                />
              </div>
              <p className="mt-1 text-xs text-muted">
                When enabled, agent definitions and workers with{' '}
                <Mono>capabilityStatus = operator_attested</Mono> can hold Primary/Co-Orchestrator,
                reviewer, and arbiter roles in this project without waiting for live G06 validation.
              </p>
            </div>
            <form action={updateProjectOperatorAttested} data-testid="operator-attested-form">
              <input type="hidden" name="projectId" value={p.id} />
              <input type="hidden" name="section" value="settings" />
              <input type="hidden" name="version" value={p.version} />
              <input
                type="hidden"
                name="allowOperatorAttested"
                value={p.allowOperatorAttested ? 'false' : 'true'}
              />
              <input type="hidden" name="idempotencyKey" value={`web-${randomUUID()}`} />
              <button type="submit" className={btn} disabled={!manager} title={why ?? undefined}>
                {p.allowOperatorAttested ? 'Disable operator_attested' : 'Enable operator_attested'}
              </button>
            </form>
          </div>
        </div>

        {!grants.ok ? (
          <Failure failure={grants} what="project provider grants" />
        ) : grants.data.items.length === 0 ? (
          <Empty>
            No provider connections granted to this project yet. Configure organization connections
            under{' '}
            <Link href="/global/providers" className="underline">
              Providers &amp; LLMs
            </Link>
            .
          </Empty>
        ) : (
          <Table
            caption="Granted provider connections"
            head={[
              'Connection',
              'Harness / Auth',
              'Capability',
              'Models',
              'Per-task max',
              'Actions',
            ]}
          >
            {grants.data.items.map((g) => (
              <tr key={g.id} data-granted-provider={g.name}>
                <Td>
                  {g.name} <Mono>{shortId(g.providerConnectionId)}</Mono>
                </Td>
                <Td>
                  <div>{g.harness}</div>
                  <div className="text-xs text-muted">
                    {g.authMode} · {g.executionMode}
                  </div>
                </Td>
                <Td>
                  <Badge kind={capabilityBadgeKind(g.capabilityStatus)}>{g.capabilityStatus}</Badge>
                </Td>
                <Td>
                  <div className="font-mono text-xs">{g.defaultModel ?? '—'}</div>
                  {g.allowedModels && g.allowedModels.length > 0 ? (
                    <div className="text-[11px] text-muted">{g.allowedModels.join(', ')}</div>
                  ) : null}
                </Td>
                <Td>{g.maxTokensPerTask ?? 'unlimited'}</Td>
                <Td>
                  <form action={revokeProjectProvider}>
                    <input type="hidden" name="projectId" value={p.id} />
                    <input type="hidden" name="section" value="settings" />
                    <input type="hidden" name="providerId" value={g.providerConnectionId} />
                    <button
                      type="submit"
                      disabled={!manager}
                      title={why ?? undefined}
                      className="rounded border border-danger/50 px-2 py-0.5 text-xs text-danger hover:bg-elevated disabled:opacity-50"
                    >
                      Revoke
                    </button>
                  </form>
                </Td>
              </tr>
            ))}
          </Table>
        )}

        <form
          action={grantProjectProvider}
          aria-label="Grant provider connection"
          className="mt-3 flex flex-wrap items-end gap-3 text-sm *:max-w-full"
          data-testid="grant-provider-form"
        >
          <input type="hidden" name="projectId" value={p.id} />
          <input type="hidden" name="section" value="settings" />
          <input type="hidden" name="idempotencyKey" value={`web-${randomUUID()}`} />
          <label>
            <span className="block text-muted">Provider connection</span>
            {orgProviders.ok && orgProviders.data.items.length > 0 ? (
              <select name="providerConnectionId" required className={input}>
                {orgProviders.data.items.map((op) => (
                  <option key={op.id} value={op.id}>
                    {op.name} ({op.harness} · {op.authMode})
                  </option>
                ))}
              </select>
            ) : (
              <input
                name="providerConnectionId"
                required
                maxLength={40}
                placeholder="provider connection uuid"
                className={input}
              />
            )}
          </label>
          <label>
            <span className="block text-muted">Allowed models override (optional)</span>
            <input
              name="allowedModels"
              maxLength={1000}
              placeholder="comma-separated"
              className={input}
            />
          </label>
          <label>
            <span className="block text-muted">Max tokens / task (optional)</span>
            <input name="maxTokensPerTask" type="number" min={1} className={input} />
          </label>
          <button type="submit" className={btn} disabled={!manager} title={why ?? undefined}>
            Grant provider
          </button>
        </form>
      </Section>

      <Section title="Members" id="members">
        {!members.ok ? (
          <Failure failure={members} what="members" />
        ) : (
          <Table caption="Members" head={['Member', 'Roles', 'Since']}>
            {members.data.items.map((m) => (
              <tr key={m.userId}>
                <Td>
                  {m.displayName} <Mono>{shortId(m.userId)}</Mono>
                </Td>
                <Td>{m.roles.join(', ')}</Td>
                <Td>{fmtTime(m.createdAt)}</Td>
              </tr>
            ))}
          </Table>
        )}
        <form
          action={addMember}
          className="mt-3 flex flex-wrap items-end gap-3 text-sm *:max-w-full"
          data-testid="member-form"
        >
          <input type="hidden" name="projectId" value={p.id} />
          <input type="hidden" name="idempotencyKey" value={`web-${randomUUID()}`} />
          <input type="hidden" name="section" value="settings" />
          <label>
            <span className="block text-muted">User</span>
            {devAuthUiEnabled() ? (
              <select name="userId" className={input}>
                {DEV_USERS.map((u) => (
                  <option key={u.id} value={u.id}>
                    {u.label}
                  </option>
                ))}
              </select>
            ) : (
              <input name="userId" className={input} placeholder="user id (uuid)" required />
            )}
          </label>
          <label>
            <span className="block text-muted">Role</span>
            <select name="role" className={input} defaultValue="viewer">
              {ROLES.map((r) => (
                <option key={r}>{r}</option>
              ))}
            </select>
          </label>
          <button type="submit" className={btn} disabled={!manager} title={why ?? undefined}>
            Add member
          </button>
        </form>
      </Section>
      <Section
        title="Workers"
        id="workers"
        description="Enroll workers with a one-time token across Cloud APIs, Ollama/vLLM, subscription CLIs (operator_cli_session), MCP Bridge, or the fake harness."
      >
        {manager ? (
          <TokenForm
            projectId={p.id}
            idempotencyKey={`web-${randomUUID()}`}
            providers={grantedList.map((g) => ({
              providerConnectionId: g.providerConnectionId,
              name: g.name,
              harness: g.harness,
              authMode: g.authMode,
              defaultModel: g.defaultModel,
            }))}
          />
        ) : (
          <p className="text-sm text-muted">
            Issuing tokens requires project_owner or project_admin.
          </p>
        )}
        <div className="mt-3">
          {!tokens.ok ? (
            <Failure failure={tokens} what="enrollment tokens" />
          ) : tokens.data.items.length === 0 ? (
            <Empty>No enrollment tokens.</Empty>
          ) : (
            <Table
              caption="Enrollment tokens"
              head={[
                'Token',
                'Tier',
                'Harness / Auth',
                'Capability',
                'Family / Roles',
                'Status',
                'Expires',
                'Used by',
              ]}
            >
              {tokens.data.items.map((t) => (
                <tr key={t.id}>
                  <Td mono>{shortId(t.id)}</Td>
                  <Td>{t.sandboxTier}</Td>
                  <Td>
                    <div>{t.harness}</div>
                    <div className="text-xs text-muted">{t.authMode}</div>
                  </Td>
                  <Td>
                    <Badge kind={capabilityBadgeKind(t.capabilityStatus)}>
                      {t.capabilityStatus}
                    </Badge>
                  </Td>
                  <Td>
                    <div className="text-xs">{t.modelFamily ?? '—'}</div>
                    <div className="text-[11px] text-muted">
                      {t.servesRole
                        ? `serves: ${t.servesRole}`
                        : t.supportedRoles.length > 0
                          ? t.supportedRoles.join(', ')
                          : 'all roles'}
                    </div>
                  </Td>
                  <Td>
                    <Status value={t.status} />
                  </Td>
                  <Td>{fmtTime(t.expiresAt)}</Td>
                  <Td mono>{t.usedByWorker ? shortId(t.usedByWorker) : '—'}</Td>
                </tr>
              ))}
            </Table>
          )}
        </div>
      </Section>
      <Section title="Notifications & maintenance" id="maintenance">
        <Unavailable title="Notification channels">
          No notification backend exists in this release; nothing is sent.
        </Unavailable>
        <Unavailable title="Retention & maintenance windows">
          Not configurable yet; the server defaults apply.
        </Unavailable>
      </Section>
    </>
  );
}
