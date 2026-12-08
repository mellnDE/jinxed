import Link from 'next/link';
import type { ReactNode } from 'react';
import { Wordmark } from '../wordmark';
import { currentDevUser, devAuthUiEnabled } from '../lib/dev-auth';
import { loadOverview } from '../lib/loaders';
import { DevUserSelector } from '../lib/ui';
import { NavLinks, type NavItem } from './nav-links';
import { ScopeSwitcher, type SwitchTarget } from './scope-switcher';
import { Badge } from './ui';

export interface Crumb {
  label: string;
  href?: string;
}

export const GLOBAL_NAV: NavItem[] = [
  { href: '/global', label: 'Global Command Center' },
  { href: '/global/projects', label: 'All Projects' },
  { href: '/global/agents', label: 'All Agents' },
  { href: '/global/providers', label: 'Providers & LLMs' },
  { href: '/global/sessions', label: 'Global Sessions' },
  { href: '/global/activity', label: 'Global Activity' },
  { href: '/global/infrastructure', label: 'Infrastructure & Health' },
  { href: '/global/settings', label: 'Organization Settings' },
];

export function projectNav(id: string): NavItem[] {
  const b = `/projects/${id}`;
  return [
    { href: `${b}/overview`, label: 'Project Overview' },
    { href: `${b}/orchestration`, label: 'Orchestration' },
    { href: `${b}/agents`, label: 'Agents & Roles' },
    { href: `${b}/tasks`, label: 'Task Graph' },
    { href: `${b}/sessions`, label: 'Sessions' },
    { href: `${b}/verification`, label: 'Verification' },
    { href: `${b}/repositories`, label: 'Repositories & Operations' },
    { href: `${b}/issues`, label: 'Issues & PRs' },
    { href: `${b}/security`, label: 'Security' },
    { href: `${b}/autonomy`, label: 'Autonomy & Policies' },
    { href: `${b}/settings`, label: 'Project Settings' },
  ];
}

/** Mode label (spec §16.1): what is real and what is development-only is always visible. */
export function ModeBanner() {
  const dev = devAuthUiEnabled();
  const profile = process.env.JINXED_PROFILE ?? 'unset';
  return (
    <div
      role="note"
      aria-label="Mode"
      data-testid="mode-banner"
      className="flex flex-wrap items-center gap-2 border-b border-border bg-surface px-4 py-1.5 text-xs text-muted"
    >
      <Badge kind="live">Real API data</Badge>
      <span>
        No demo or mock data is ever shown; fake providers are labelled FAKE where they appear.
      </span>
      {dev ? (
        <Badge kind="dev" title="fictional development identity; disabled in production">
          DEV identity · profile {profile}
        </Badge>
      ) : null}
    </div>
  );
}

export async function AppShell({
  nav,
  navLabel,
  crumbs,
  currentProject,
  children,
  back,
}: {
  nav: NavItem[];
  navLabel: string;
  crumbs: Crumb[];
  currentProject: string | null;
  children: ReactNode;
  back: string;
}) {
  const user = await currentDevUser();
  const overview = user ? await loadOverview() : null;
  const targets: SwitchTarget[] =
    overview && overview.ok
      ? overview.data.portfolio
          .filter((p) => p.access === 'member')
          .map((p) => ({ id: p.id, label: p.name, org: p.organizationName }))
      : [];
  return (
    <div className="flex min-h-screen flex-col">
      <a
        href="#main"
        className="sr-only focus:not-sr-only focus:absolute focus:left-2 focus:top-2 focus:z-50 focus:rounded focus:bg-elevated focus:px-3 focus:py-2"
      >
        Skip to content
      </a>
      <ModeBanner />
      <header className="flex flex-wrap items-center justify-between gap-3 border-b border-border px-4 py-2">
        <div className="flex items-center gap-4">
          <Link href="/global" aria-label="jinxed — Global Command Center">
            <Wordmark />
          </Link>
          <nav aria-label="Breadcrumb" className="text-sm">
            <ol className="flex flex-wrap items-center gap-1 text-muted">
              {crumbs.map((c, i) => (
                <li key={`${c.label}-${i}`} className="flex items-center gap-1">
                  {i > 0 ? <span aria-hidden="true">/</span> : null}
                  {c.href && i < crumbs.length - 1 ? (
                    <Link href={c.href} className="underline-offset-2 hover:underline">
                      {c.label}
                    </Link>
                  ) : (
                    <span
                      aria-current={i === crumbs.length - 1 ? 'page' : undefined}
                      className="text-text"
                    >
                      {c.label}
                    </span>
                  )}
                </li>
              ))}
            </ol>
          </nav>
        </div>
        <div className="flex flex-wrap items-center gap-3">
          {user ? <ScopeSwitcher current={currentProject} targets={targets} /> : null}
          <DevUserSelector current={user} back={back} compact />
        </div>
      </header>
      {/* shell-body paints the sidebar column (background + border) over the full page height; the sticky aside
          alone ends after one viewport on long pages (review round 2 m6). */}
      <div className="shell-body flex-1 md:flex">
        <aside className="border-b border-border bg-surface p-2 md:sticky md:top-0 md:h-screen md:w-60 md:shrink-0 md:overflow-y-auto md:border-b-0 md:border-r md:p-3">
          <NavLinks items={nav} label={navLabel} />
        </aside>
        <main id="main" className="min-w-0 flex-1 p-4 md:p-6">
          {children}
        </main>
      </div>
    </div>
  );
}
