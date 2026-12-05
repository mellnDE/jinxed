import { GlobalPage, Infrastructure, Section } from '../sections';

export default async function InfrastructurePage() {
  return (
    <GlobalPage title="Infrastructure & Health" path="/global/infrastructure">
      {(o) => (
        <Section title="Workers, queue and dependencies" id="infrastructure">
          <Infrastructure o={o} />
        </Section>
      )}
    </GlobalPage>
  );
}
