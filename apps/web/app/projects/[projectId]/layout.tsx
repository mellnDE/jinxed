import { notFound } from 'next/navigation';
import type { ReactNode } from 'react';
import { ProjectHeader } from '../../components/project-header';
import { AppShell, projectNav } from '../../components/shell';
import { Failure } from '../../components/ui';
import { currentDevUser } from '../../lib/dev-auth';
import { isUuid } from '../../lib/format';
import { loadProject } from '../../lib/loaders';

export const dynamic = 'force-dynamic';
export const fetchCache = 'force-no-store';

/**
 * Persistent project scope (spec §16.3). The project is loaded under the caller's identity on every request; an
 * unknown id and a project the caller is not a member of both end in the same 404 page and nothing of the project
 * is rendered (unauthorized deep links are blocked by the API, not by the UI).
 */
export default async function ProjectLayout({
  children,
  params,
}: {
  children: ReactNode;
  params: Promise<{ projectId: string }>;
}) {
  const { projectId } = await params;
  if (!isUuid(projectId)) notFound();
  const user = await currentDevUser();
  const r = user ? await loadProject(projectId) : null;
  if (r && !r.ok && (r.kind === 'not_found' || r.kind === 'forbidden')) notFound();
  return (
    <AppShell
      nav={projectNav(projectId)}
      navLabel="Project"
      crumbs={[
        { label: 'Global', href: '/global' },
        { label: r?.ok ? r.data.name : 'Project', href: `/projects/${projectId}/overview` },
      ]}
      currentProject={projectId}
      back={`/projects/${projectId}/overview`}
    >
      {!r ? (
        <Failure
          failure={{
            ok: false,
            kind: 'unauthenticated',
            status: 401,
            code: 'UNAUTHENTICATED',
            reasons: [],
          }}
          what="this project"
        />
      ) : !r.ok ? (
        <Failure failure={r} what="this project" />
      ) : (
        <div key={projectId}>
          <ProjectHeader p={r.data} />
          {children}
        </div>
      )}
    </AppShell>
  );
}
