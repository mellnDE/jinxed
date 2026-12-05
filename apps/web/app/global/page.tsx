import {
  GlobalKpis,
  GlobalPage,
  Infrastructure,
  OrgSettings,
  Portfolio,
  RecentActivity,
  RecentSessions,
  Section,
  SectionLink,
} from './sections';

/** Global Command Center (spec §16.2): only authorized global read models; aggregates over member projects only. */
export default async function GlobalCommandCenter() {
  return (
    <GlobalPage title="Global Command Center" path="/global">
      {(o) => (
        <>
          <p className="mt-1 text-xs text-muted" data-testid="generated-at">
            Loaded {o.generatedAt.replace('T', ' ').slice(0, 19)}Z · {o.totals.memberProjects}{' '}
            member projects
            {o.totals.metadataOnlyProjects
              ? ` · ${o.totals.metadataOnlyProjects} metadata-only`
              : ''}
          </p>
          <GlobalKpis o={o} />
          <Section
            title="Project portfolio"
            id="portfolio"
            actions={<SectionLink href="/projects/new">New project</SectionLink>}
          >
            <Portfolio o={o} />
          </Section>
          {/* Full width (review minor 2): the 7-column session table does not fit half a card. */}
          <Section
            title="Recent sessions"
            id="sessions"
            actions={<SectionLink href="/global/sessions">All sessions</SectionLink>}
          >
            <RecentSessions limit={8} />
          </Section>
          <Section
            title="Global activity"
            id="activity"
            actions={<SectionLink href="/global/activity">All activity</SectionLink>}
          >
            <RecentActivity limit={10} />
          </Section>
          <Section title="Infrastructure & health" id="infrastructure">
            <Infrastructure o={o} />
          </Section>
          <Section title="Organization settings" id="org-settings">
            <OrgSettings o={o} />
          </Section>
        </>
      )}
    </GlobalPage>
  );
}
