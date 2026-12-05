import { randomUUID } from 'node:crypto';
import { AppShell, GLOBAL_NAV } from '../../components/shell';
import { StateBox } from '../../components/ui';
import { call, type Workspace } from '../../lib/api';
import { currentDevUser } from '../../lib/dev-auth';
import { createProject } from './actions';

export const dynamic = 'force-dynamic';

// Fixed messages per typed error code: the page never echoes query-string input.
const ERRORS: Record<string, string> = {
  VALIDATION_ERROR: 'Please check name, goal and workspace.',
  CONFLICT: 'A project with this name already exists in the organization.',
  FORBIDDEN: 'Your roles do not allow creating projects here.',
  NOT_FOUND: 'The workspace is not available to you.',
  UNAUTHENTICATED: 'Not signed in.',
  RATE_LIMITED: 'Too many requests, try again shortly.',
};

/**
 * Initial project wizard (spec §5.2, first step only): name, goal, workspace. Orchestration, roles, budget etc.
 * follow in later work packages (WP-07/WP-09); the project starts in DRAFT.
 */
export default async function NewProject({
  searchParams,
}: {
  searchParams: Promise<{ error?: string }>;
}) {
  const { error } = await searchParams;
  const user = await currentDevUser();
  let body: React.ReactNode;
  if (!user) {
    body = (
      <StateBox tone="info" title="No identity selected.">
        Choose a DEV identity above.
      </StateBox>
    );
  } else {
    const orgs = await call((c) => c.get('/api/v1/organizations', { query: { limit: 200 } }));
    if (!orgs.ok) {
      body = (
        <StateBox tone="error" title="Error:">
          could not load organizations ({orgs.code}).
        </StateBox>
      );
    } else {
      const creatable = orgs.data.items.filter((o) =>
        o.myRoles.some((r) => r === 'org_owner' || r === 'org_admin'),
      );
      const workspaces: (Workspace & { orgName: string })[] = [];
      let failed: string | null = null;
      for (const o of creatable) {
        const ws = await call((c) =>
          c.get('/api/v1/organizations/{orgId}/workspaces', {
            path: { orgId: o.id },
            query: { limit: 200 },
          }),
        );
        if (!ws.ok) failed = ws.code;
        else for (const w of ws.data.items) workspaces.push({ ...w, orgName: o.name });
      }
      if (failed) {
        body = (
          <StateBox tone="error" title="Error:">
            could not load workspaces ({failed}).
          </StateBox>
        );
      } else if (creatable.length === 0) {
        body = (
          <StateBox tone="warning" title="Forbidden.">
            Creating projects requires the org_owner or org_admin role.
          </StateBox>
        );
      } else if (workspaces.length === 0) {
        body = (
          <StateBox tone="info" title="No workspaces.">
            Your organizations have no workspace yet.
          </StateBox>
        );
      } else {
        body = (
          <form action={createProject} className="mt-6 max-w-xl space-y-4 text-sm">
            <input type="hidden" name="idempotencyKey" value={`web-${randomUUID()}`} />
            <label className="block">
              <span className="text-muted">Name</span>
              <input
                name="name"
                required
                maxLength={200}
                className="mt-1 block w-full rounded border border-border bg-bg px-2 py-1 text-text"
              />
            </label>
            <label className="block">
              <span className="text-muted">Goal</span>
              <textarea
                name="goal"
                maxLength={4000}
                rows={4}
                className="mt-1 block w-full rounded border border-border bg-bg px-2 py-1 text-text"
              />
            </label>
            <label className="block">
              <span className="text-muted">Workspace</span>
              <select
                name="workspaceId"
                required
                className="mt-1 block w-full rounded border border-border bg-bg px-2 py-1 text-text"
              >
                {workspaces.map((w) => (
                  <option key={w.id} value={w.id}>
                    {w.orgName} / {w.name}
                  </option>
                ))}
              </select>
            </label>
            <p className="text-xs text-muted">
              The project is created in DRAFT. Orchestration, roles, budget and activation follow in
              the project command center.
            </p>
            <button
              type="submit"
              className="rounded bg-primary px-3 py-1.5 font-semibold text-black"
            >
              Create project
            </button>
          </form>
        );
      }
    }
  }
  return (
    <AppShell
      nav={GLOBAL_NAV}
      navLabel="Global"
      crumbs={[{ label: 'Global', href: '/global' }, { label: 'New project' }]}
      currentProject={null}
      back="/projects/new"
    >
      <h1 className="text-2xl font-semibold">New project</h1>
      <p className="mt-1 text-sm text-muted">
        Step 1 of the project wizard. Next: orchestration profile, agent roles and budget, then
        activation (all in the new project&apos;s command center).
      </p>
      {error ? (
        <StateBox tone="error" title="Could not create the project.">
          {ERRORS[error] ?? 'Unexpected error.'}
        </StateBox>
      ) : null}
      {body}
    </AppShell>
  );
}
