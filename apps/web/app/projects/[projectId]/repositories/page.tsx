import { Empty, Mono, Section, Status, Table, Td } from '../../../components/ui';
import { DisabledWrite, GitFailure, gitWriteReason } from '../../../components/git';
import { call } from '../../../lib/api';
import { fmtTime } from '../../../lib/format';
import { pageProject, type ProjectParams } from '../../../lib/params';

/** Repositories & Operations on the WP-10 git API. No provider → an honest unavailable state, never a fake repo. */
export default async function RepositoriesPage({ params }: { params: ProjectParams }) {
  const p = await pageProject(params);
  if (!p) return null;
  const path = { projectId: p.id };
  const [inst, repos, rel] = await Promise.all([
    call((c) => c.get('/api/v1/projects/{projectId}/git/installations', { path })),
    call((c) => c.get('/api/v1/projects/{projectId}/git/repositories', { path })),
    call((c) => c.get('/api/v1/projects/{projectId}/git/releases', { path })),
  ]);
  const available = repos.ok;
  return (
    <>
      <Section
        title="Repositories"
        id="repositories"
        actions={
          <DisabledWrite label="Connect repository" reason={gitWriteReason(p, available, true)} />
        }
        description="Repositories bound to this project with their branch protection, required checks and merge policy."
      >
        {!repos.ok ? (
          <GitFailure failure={repos} what="repositories" />
        ) : repos.data.items.length === 0 ? (
          <Empty>No repository is connected to this project.</Empty>
        ) : (
          <Table
            caption="Repositories"
            head={[
              'Repository',
              'Provider',
              'Default branch',
              'Target branches',
              'Required checks',
              'Approvals',
              'Merge',
              'Status',
              'Reconciled',
            ]}
          >
            {repos.data.items.map((r) => (
              <tr key={r.id}>
                <Td>
                  {r.fullName} <span className="text-xs text-muted">({r.visibility})</span>
                </Td>
                <Td>{r.provider}</Td>
                <Td mono>{r.defaultBranch}</Td>
                <Td mono>{r.allowedTargetBranches.join(', ') || '—'}</Td>
                <Td mono>{r.requiredChecks.join(', ') || '—'}</Td>
                <Td>{r.requiredApprovals}</Td>
                <Td>{r.mergeMethod}</Td>
                <Td>
                  <Status value={r.status} />
                </Td>
                <Td>{fmtTime(r.lastReconciledAt)}</Td>
              </tr>
            ))}
          </Table>
        )}
      </Section>
      <Section
        title="Installations"
        id="installations"
        description="Git provider installations (secret references only, never secret values)."
      >
        {!inst.ok ? (
          <GitFailure failure={inst} what="installations" />
        ) : inst.data.items.length === 0 ? (
          <Empty>No installation.</Empty>
        ) : (
          <Table
            caption="Installations"
            head={['Provider', 'External id', 'Bot', 'Permissions', 'Status']}
          >
            {inst.data.items.map((i) => (
              <tr key={i.id}>
                <Td>{i.provider}</Td>
                <Td mono>{i.externalId}</Td>
                <Td>{i.botLogin ?? '—'}</Td>
                <Td mono>{i.permissions.join(', ')}</Td>
                <Td>
                  <Status value={i.status} />
                </Td>
              </tr>
            ))}
          </Table>
        )}
      </Section>
      <Section
        title="Releases & operations"
        id="releases"
        actions={
          <DisabledWrite label="Draft release" reason={gitWriteReason(p, available, true)} />
        }
      >
        {!rel.ok ? (
          <GitFailure failure={rel} what="releases" />
        ) : rel.data.items.length === 0 ? (
          <Empty>No releases.</Empty>
        ) : (
          <Table caption="Releases" head={['Tag', 'Target', 'Pull requests', 'Status', 'Created']}>
            {rel.data.items.map((r) => (
              <tr key={r.id}>
                <Td mono>{r.tag}</Td>
                <Td mono>{r.targetSha.slice(0, 12)}</Td>
                <Td>{r.pullRequestIds.length}</Td>
                <Td>
                  <Status value={r.status} />
                </Td>
                <Td>{fmtTime(r.createdAt)}</Td>
              </tr>
            ))}
          </Table>
        )}
        <p className="mt-2 text-xs text-muted">
          Deployments and environments: <Mono>unavailable</Mono> — no deployment backend exists in
          this release.
        </p>
      </Section>
    </>
  );
}
