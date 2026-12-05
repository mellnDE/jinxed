import { GlobalPage, OrgSettings, Section } from '../sections';

export default async function OrgSettingsPage() {
  return (
    <GlobalPage title="Organization Settings" path="/global/settings">
      {(o) => (
        <Section title="Organizations and roles" id="org-settings">
          <OrgSettings o={o} />
        </Section>
      )}
    </GlobalPage>
  );
}
