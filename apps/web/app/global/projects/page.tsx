import { GlobalPage, Portfolio, Section, SectionLink } from '../sections';

export default async function AllProjects() {
  return (
    <GlobalPage title="All Projects" path="/global/projects">
      {(o) => (
        <Section
          title="Project portfolio"
          id="portfolio"
          actions={<SectionLink href="/projects/new">New project</SectionLink>}
        >
          <Portfolio o={o} />
        </Section>
      )}
    </GlobalPage>
  );
}
