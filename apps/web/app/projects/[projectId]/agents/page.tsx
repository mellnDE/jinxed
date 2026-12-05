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
import { createAssignment, registerAgent } from '../../../lib/actions';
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

const input = 'mt-1 block w-full rounded border border-border bg-bg px-2 py-1 text-text';
const ROLES = [
  'primary_orchestrator',
  'co_orchestrator',
  'executor',
  'blind_reviewer',
  'adversarial_reviewer',
  'researcher',
  'qa',
  'security_analyst',
  'release_agent',
];

/** Agents & Roles: org agent registry, role assignments (profile assignment) and live instances of the project. */
export default async function AgentsPage({
  params,
  searchParams,
}: {
  params: ProjectParams;
  searchParams: SearchParams;
}) {
  const p = await pageProject(params);
  if (!p) return null;
  const sp = await searchParams;
  const [defs, assignments, instances, orgs] = await Promise.all([
    call((c) =>
      c.get('/api/v1/orgs/{orgId}/agent-definitions', { path: { orgId: p.organizationId } }),
    ),
    call((c) =>
      c.get('/api/v1/projects/{projectId}/agent-assignments', {
        path: { projectId: p.id },
        query: { limit: 200 },
      }),
    ),
    call((c) =>
      c.get('/api/v1/projects/{projectId}/orchestration/instances', { path: { projectId: p.id } }),
    ),
    call((c) => c.get('/api/v1/organizations', { query: { limit: 200 } })),
  ]);
  const manager = hasRole(p.myRoles, MANAGERS);
  const orgAdmin =
    orgs.ok &&
    orgs.data.items.some(
      (o) =>
        o.id === p.organizationId && o.myRoles.some((r) => r === 'org_owner' || r === 'org_admin'),
    );
  return (
    <>
      <Notice ok={one(sp.ok)} error={one(sp.error)} reasons={one(sp.reasons)} />
      <Section
        title="Agent instances"
        id="instances"
        description="Instances created from the current profile/assignments, each with its own principal. Hidden reasoning is never shown."
      >
        {!instances.ok ? (
          <Failure failure={instances} what="agent instances" />
        ) : instances.data.items.length === 0 ? (
          <Empty>
            No agent instances yet (they are created on the first orchestration request).
          </Empty>
        ) : (
          <Table
            caption="Agent instances"
            head={['Instance', 'Role', 'Mode', 'Harness / family', 'Status', 'Sessions']}
          >
            {instances.data.items.map((i) => (
              <tr key={i.id}>
                <Td mono>{shortId(i.id)}</Td>
                <Td>{i.role}</Td>
                <Td>{i.assignmentMode}</Td>
                <Td>
                  {i.harness} / {i.modelFamily}{' '}
                  {i.harness.startsWith('fake') ? <Badge kind="fake">fake</Badge> : null}
                </Td>
                <Td>
                  <Status value={i.status} />
                </Td>
                <Td>{i.sessions}</Td>
              </tr>
            ))}
          </Table>
        )}
      </Section>
      <Section
        title="Role assignments"
        id="assignments"
        description="Shared template, dedicated or dynamic assignment of agent definitions to project roles."
      >
        {!assignments.ok ? (
          <Failure failure={assignments} what="assignments" />
        ) : assignments.data.items.length === 0 ? (
          <Empty>No roles assigned.</Empty>
        ) : (
          <Table
            caption="Role assignments"
            head={['Role', 'Mode', 'Agent definition', 'Status', 'Created']}
          >
            {assignments.data.items.map((a) => (
              <tr key={a.id} data-assignment-role={a.role}>
                <Td>{a.role}</Td>
                <Td>{a.mode}</Td>
                <Td>{a.agentDefinitionRef ?? 'dynamic (requirements only)'}</Td>
                <Td>
                  <Status value={a.status} />
                </Td>
                <Td>{fmtTime(a.createdAt)}</Td>
              </tr>
            ))}
          </Table>
        )}
        <form
          action={createAssignment}
          className="mt-4 grid gap-3 text-sm md:grid-cols-4"
          aria-label="Assign a role"
        >
          <input type="hidden" name="projectId" value={p.id} />
          <input type="hidden" name="section" value="agents" />
          <input type="hidden" name="idempotencyKey" value={`web-${randomUUID()}`} />
          <label>
            <span className="text-muted">Role</span>
            <select name="role" className={input} defaultValue="executor">
              {ROLES.map((r) => (
                <option key={r}>{r}</option>
              ))}
            </select>
          </label>
          <label>
            <span className="text-muted">Mode</span>
            <select name="mode" className={input} defaultValue="SHARED_TEMPLATE">
              <option value="SHARED_TEMPLATE">shared template</option>
              <option value="DEDICATED">dedicated</option>
              <option value="DYNAMIC">dynamic</option>
            </select>
          </label>
          <label>
            <span className="text-muted">Agent definition</span>
            <select name="agentDefinitionRef" className={input}>
              <option value="">— none (dynamic) —</option>
              {defs.ok
                ? defs.data.items
                    .filter((d) => d.status === 'ACTIVE')
                    .map((d) => (
                      <option key={d.id} value={d.ref}>
                        {d.ref} ({d.harness}/{d.modelFamily}, {d.capabilityStatus})
                      </option>
                    ))
                : null}
            </select>
          </label>
          <div className="flex items-end">
            <button
              type="submit"
              disabled={!manager}
              title={manager ? undefined : 'requires project_owner or project_admin'}
              className="rounded bg-primary px-3 py-1.5 font-semibold text-black disabled:opacity-50"
            >
              Assign role
            </button>
          </div>
        </form>
      </Section>
      <Section
        title="Agent definitions (organization registry)"
        id="definitions"
        description="Only the FAKE harness is available in this deployment. Native harnesses (pi, codex, claude-code) have adapters but stay unavailable until their live gate (G06) passes with real credentials."
      >
        {!defs.ok ? (
          <Failure failure={defs} what="agent definitions" />
        ) : defs.data.items.length === 0 ? (
          <Empty>No agent definitions registered.</Empty>
        ) : (
          <Table
            caption="Agent definitions"
            head={['Ref', 'Harness', 'Model family', 'Capability', 'Trust', 'Status']}
          >
            {defs.data.items.map((d) => (
              <tr key={d.id}>
                <Td>
                  {d.ref} <Mono>{shortId(d.id)}</Mono>
                </Td>
                <Td>
                  {d.harness} {d.harness === 'fake' ? <Badge kind="fake">fake</Badge> : null}
                </Td>
                <Td>{d.modelFamily}</Td>
                <Td>
                  <Badge kind={d.capabilityStatus === 'fake' ? 'fake' : 'unverified'}>
                    {d.capabilityStatus}
                  </Badge>
                </Td>
                <Td>{d.trustLevel}</Td>
                <Td>
                  <Status value={d.status} />
                </Td>
              </tr>
            ))}
          </Table>
        )}
        <form
          action={registerAgent}
          className="mt-4 grid gap-3 text-sm md:grid-cols-5"
          aria-label="Register an agent definition"
        >
          <input type="hidden" name="projectId" value={p.id} />
          <input type="hidden" name="orgId" value={p.organizationId} />
          <input type="hidden" name="section" value="agents" />
          <input type="hidden" name="idempotencyKey" value={`web-${randomUUID()}`} />
          <label>
            <span className="text-muted">Ref</span>
            <input
              name="ref"
              required
              maxLength={100}
              pattern="[a-z0-9][a-z0-9._\-]{0,99}"
              className={input}
            />
          </label>
          <label>
            <span className="text-muted">Harness</span>
            <select name="harness" className={input} defaultValue="fake">
              <option value="fake">fake (FAKE)</option>
              <option value="pi" disabled>
                pi — unavailable (G06 BLOCKED)
              </option>
              <option value="codex" disabled>
                codex — unavailable (G06 BLOCKED)
              </option>
              <option value="claude-code" disabled>
                claude-code — unavailable (G06 BLOCKED)
              </option>
            </select>
          </label>
          <label>
            <span className="text-muted">Model family</span>
            <input
              name="modelFamily"
              required
              maxLength={100}
              defaultValue="fake-family-a"
              className={input}
            />
          </label>
          <label>
            <span className="text-muted">Trust level</span>
            <select name="trustLevel" className={input} defaultValue="standard">
              <option>low</option>
              <option>standard</option>
              <option>high</option>
            </select>
          </label>
          <div className="flex items-end">
            <button
              type="submit"
              disabled={!orgAdmin}
              title={orgAdmin ? undefined : 'requires org_owner or org_admin'}
              className="rounded border border-border px-3 py-1.5 hover:bg-elevated disabled:opacity-50"
            >
              Register definition
            </button>
          </div>
        </form>
      </Section>
    </>
  );
}
