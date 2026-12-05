import { randomUUID } from 'node:crypto';
import { TokenForm } from '../../../components/token-form';
import {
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
import { addMember, saveBudget } from '../../../lib/actions';
import { call } from '../../../lib/api';
import { DEV_USERS, devAuthUiEnabled } from '../../../lib/dev-auth';
import { fmtInt, fmtMicros, fmtTime, shortId } from '../../../lib/format';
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

/** Project settings: budget, members, worker enrollment. Surfaces without a backend are marked unavailable. */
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
  const [budget, members, tokens] = await Promise.all([
    call((c) => c.get('/api/v1/projects/{projectId}/budget', { path })),
    call((c) => c.get('/api/v1/projects/{projectId}/members', { path })),
    call((c) => c.get('/api/v1/projects/{projectId}/worker-enrollment-tokens', { path })),
  ]);
  const why = manager ? null : 'requires project_owner or project_admin';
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
        description="Enroll a worker with a one-time token. Only the fake harness is available; native harnesses are blocked (G06)."
      >
        {manager ? (
          <TokenForm projectId={p.id} idempotencyKey={`web-${randomUUID()}`} />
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
              head={['Token', 'Tier', 'Harness', 'Status', 'Expires', 'Used by']}
            >
              {tokens.data.items.map((t) => (
                <tr key={t.id}>
                  <Td mono>{shortId(t.id)}</Td>
                  <Td>{t.sandboxTier}</Td>
                  <Td>{t.harness}</Td>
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
