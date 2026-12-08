import { Badge, Empty, Failure, Mono, Section, Status, Table, Td } from '../../components/ui';
import { call } from '../../lib/api';
import { GlobalPage } from '../sections';

/** All agents: the org agent registries (definitions) the caller may read; instances live in each project. */
export default async function AllAgents() {
  return (
    <GlobalPage title="All Agents" path="/global/agents">
      {async (o) => {
        const defs = await Promise.all(
          o.organizations.map(async (org) => ({
            org,
            r: await call((c) =>
              c.get('/api/v1/orgs/{orgId}/agent-definitions', { path: { orgId: org.id } }),
            ),
          })),
        );
        return (
          <>
            {defs.map(({ org, r }) => (
              <Section
                key={org.id}
                title={`Agent definitions — ${org.name}`}
                id={`agents-${org.id}`}
                description="All configured organization agent definitions across Cloud API, local inference, subscription CLI (operator_cli_session), MCP Bridge, and fake adapters. Fake definitions are labelled FAKE; operator_attested and validated capabilities reflect server-enforced status."
              >
                {!r.ok ? (
                  <Failure failure={r} what="agent definitions" />
                ) : r.data.items.length === 0 ? (
                  <Empty>No agent definitions registered.</Empty>
                ) : (
                  <Table
                    caption={`Agent definitions of ${org.name}`}
                    head={['Ref', 'Harness', 'Model family', 'Capability', 'Trust', 'Status']}
                  >
                    {r.data.items.map((d) => (
                      <tr key={d.id}>
                        <Td>
                          {d.ref} <Mono>{d.id.slice(0, 8)}</Mono>
                        </Td>
                        <Td>
                          {d.harness}{' '}
                          {d.harness === 'fake' ? <Badge kind="fake">fake</Badge> : null}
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
              </Section>
            ))}
            <Section title="Agent instances per project" id="instances">
              <p className="text-sm text-muted">
                {o.totals.activeAgents} active instances across your member projects. Each project’s{' '}
                <em>Agents &amp; Roles</em> page lists its instances, harness and model family.
              </p>
            </Section>
          </>
        );
      }}
    </GlobalPage>
  );
}
