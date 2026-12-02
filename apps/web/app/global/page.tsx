import { Wordmark } from '../wordmark';

// WP-00 shell. Real global read models arrive in WP-09; no fake live data is shown.
export default function GlobalCommandCenter() {
  return (
    <div className="flex min-h-screen">
      <nav
        aria-label="Global"
        className="sticky top-0 h-screen w-60 border-r border-border bg-surface p-4"
      >
        <Wordmark />
        <ul className="mt-6 space-y-2 text-sm text-muted">
          <li aria-current="page" className="text-text">
            Global Command Center
          </li>
        </ul>
      </nav>
      <main className="flex-1 p-8">
        <p className="text-xs uppercase tracking-wide text-muted">Scope: Global</p>
        <h1 className="mt-1 text-2xl font-semibold">Global Command Center</h1>
        <section
          role="status"
          className="mt-6 rounded-lg border border-border bg-elevated p-6 text-sm text-muted"
        >
          <strong className="text-warning">Unavailable:</strong> global read models are not
          implemented yet (WP-09). This shell shows no live, demo or mock data.
        </section>
      </main>
    </div>
  );
}
