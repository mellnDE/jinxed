import Link from 'next/link';
import { Wordmark } from '../../../wordmark';

// WP-00 shell. Project read models arrive in WP-09; the server re-authorizes every request.
export default async function ProjectOverview({
  params,
}: {
  params: Promise<{ projectId: string }>;
}) {
  const { projectId } = await params;
  return (
    <div className="min-h-screen p-8">
      <Wordmark />
      <nav aria-label="Breadcrumb" className="mt-4 text-xs text-muted">
        <Link href="/global" className="underline">
          Global
        </Link>{' '}
        / Project <code className="font-mono">{projectId}</code>
      </nav>
      <h1 className="mt-2 text-2xl font-semibold">Project Command Center</h1>
      <section
        role="status"
        className="mt-6 rounded-lg border border-border bg-elevated p-6 text-sm text-muted"
      >
        <strong className="text-warning">Unavailable:</strong> project views are not implemented yet
        (WP-09).
      </section>
    </div>
  );
}
