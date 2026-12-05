import Link from 'next/link';
import { GlobalPage, RecentActivity, Section } from '../sections';

const FILTERS = ['task.', 'project.', 'verification.', 'approval.', 'policy.', 'git.'];

export default async function GlobalActivity({
  searchParams,
}: {
  searchParams: Promise<{ type?: string }>;
}) {
  const { type } = await searchParams;
  const typePrefix = type && FILTERS.includes(type) ? type : undefined;
  return (
    <GlobalPage title="Global Activity" path="/global/activity">
      {() => (
        <Section
          title="Activity of your projects"
          id="activity"
          description="Event types and ids only — payloads of other scopes are never shown."
          actions={
            <nav aria-label="Activity filter" className="flex flex-wrap gap-2 text-sm">
              <Link
                href="/global/activity"
                aria-current={!typePrefix ? 'true' : undefined}
                className="underline"
              >
                all
              </Link>
              {FILTERS.map((f) => (
                <Link
                  key={f}
                  href={`/global/activity?type=${f}`}
                  aria-current={typePrefix === f ? 'true' : undefined}
                  className="underline"
                >
                  {f}*
                </Link>
              ))}
            </nav>
          }
        >
          <RecentActivity limit={200} typePrefix={typePrefix} />
        </Section>
      )}
    </GlobalPage>
  );
}
