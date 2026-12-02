import Link from 'next/link';
import { Wordmark } from '../wordmark';
import { call, type ApiFailure, type ProjectSummary } from '../lib/api';
import { currentDevUser, devAuthUiEnabled } from '../lib/dev-auth';
import { DevUserSelector, StateBox } from '../lib/ui';

export const dynamic = 'force-dynamic';

interface Row extends ProjectSummary {
  orgName: string;
  workspaceName: string;
}

/** Loads the projects the current principal may see. Only real API data; any failure is shown as such. */
async function loadProjects(): Promise<
  { ok: true; rows: Row[]; canCreate: boolean } | { ok: false; failure: ApiFailure }
> {
  const orgs = await call((c) => c.get('/api/v1/organizations', { query: { limit: 200 } }));
  if (!orgs.ok) return { ok: false, failure: orgs };
  const rows: Row[] = [];
  for (const org of orgs.data.items) {
    const ws = await call((c) =>
      c.get('/api/v1/organizations/{orgId}/workspaces', {
        path: { orgId: org.id },
        query: { limit: 200 },
      }),
    );
    if (!ws.ok) return { ok: false, failure: ws };
    for (const w of ws.data.items) {
      const ps = await call((c) =>
        c.get('/api/v1/workspaces/{workspaceId}/projects', {
          path: { workspaceId: w.id },
          query: { limit: 200 },
        }),
      );
      if (!ps.ok) return { ok: false, failure: ps };
      for (const p of ps.data.items) rows.push({ ...p, orgName: org.name, workspaceName: w.name });
    }
  }
  const canCreate = orgs.data.items.some((o) =>
    o.myRoles.some((r) => r === 'org_owner' || r === 'org_admin'),
  );
  return { ok: true, rows, canCreate };
}

function Failure({ failure }: { failure: ApiFailure }) {
  switch (failure.kind) {
    case 'unauthenticated':
      return (
        <StateBox tone="warning" title="Not signed in.">
          The API did not accept the identity.
        </StateBox>
      );
    case 'forbidden':
    case 'not_found':
      return (
        <StateBox tone="warning" title="Forbidden.">
          You are not authorized for this scope.
        </StateBox>
      );
    default:
      return (
        <StateBox tone="error" title="Error:">
          could not load projects ({failure.code}). No cached or demo data is shown.
        </StateBox>
      );
  }
}

export default async function GlobalCommandCenter() {
  const user = await currentDevUser();
  const result = user ? await loadProjects() : null;
  return (
    <div className="flex min-h-screen">
      <nav
        aria-label="Global"
        className="sticky top-0 h-screen w-60 border-r border-border bg-surface p-4"
      >
        <Wordmark />
        <ul className="mt-6 space-y-2 text-sm text-muted">
          <li aria-current="page" className="text-text">
            Global Command Center
          </li>
          <li>
            <Link href="/projects/new" className="underline">
              New project
            </Link>
          </li>
        </ul>
      </nav>
      <main className="flex-1 p-8">
        <p className="text-xs uppercase tracking-wide text-muted">Scope: Global</p>
        <h1 className="mt-1 text-2xl font-semibold">Global Command Center</h1>
        <DevUserSelector current={user} back="/global" />
        {!user ? (
          devAuthUiEnabled() ? (
            <StateBox tone="info" title="No identity selected.">
              Choose a DEV identity above to list its authorized projects.
            </StateBox>
          ) : (
            <StateBox tone="warning" title="Sign-in unavailable:">
              production sign-in requires an OIDC provider, which is an open operator decision
              (ADR-0005).
            </StateBox>
          )
        ) : !result!.ok ? (
          <Failure failure={result!.failure} />
        ) : result!.rows.length === 0 ? (
          <StateBox tone="info" title="No projects.">
            This identity has no authorized projects.{' '}
            {result!.canCreate ? (
              <Link href="/projects/new" className="underline">
                Create one
              </Link>
            ) : null}
          </StateBox>
        ) : (
          <section className="mt-6">
            <h2 className="text-sm font-semibold text-muted">Authorized projects</h2>
            <table className="mt-2 w-full text-left text-sm">
              <thead className="text-xs text-muted">
                <tr>
                  <th className="py-2">Project</th>
                  <th>Organization / Workspace</th>
                  <th>Lifecycle</th>
                  <th>Access</th>
                </tr>
              </thead>
              <tbody>
                {result!.rows.map((p) => (
                  <tr key={p.id} className="border-t border-border">
                    <td className="py-2">
                      {p.access === 'member' ? (
                        <Link href={`/projects/${p.id}/overview`} className="underline">
                          {p.name}
                        </Link>
                      ) : (
                        p.name
                      )}
                      <div className="font-mono text-xs text-muted">{p.id}</div>
                    </td>
                    <td>
                      {p.orgName} / {p.workspaceName}
                    </td>
                    <td>{p.lifecycle}</td>
                    <td>
                      {p.access === 'member'
                        ? `member (${p.myRoles.join(', ')})`
                        : 'metadata only — no project membership'}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </section>
        )}
      </main>
    </div>
  );
}
