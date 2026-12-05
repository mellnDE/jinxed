import { GlobalPage, RecentSessions, Section } from '../sections';

export default async function GlobalSessions() {
  return (
    <GlobalPage title="Global Sessions" path="/global/sessions">
      {() => (
        <Section
          title="Sessions of your projects"
          id="sessions"
          description="Execution sessions (task attempts), newest first. Click a session for Deep Inspection in its project scope."
        >
          <RecentSessions limit={100} />
        </Section>
      )}
    </GlobalPage>
  );
}
