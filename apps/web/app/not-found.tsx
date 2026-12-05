import Link from 'next/link';
import { Wordmark } from './wordmark';

/**
 * Shared 404: an unknown id and a resource the caller is not authorized for look IDENTICAL (no enumeration). No data
 * of the requested scope is rendered.
 */
export default function NotFound() {
  return (
    <main id="main" className="p-8">
      <Wordmark />
      <h1 className="mt-6 text-2xl font-semibold">Not found</h1>
      <p className="mt-2 text-sm text-muted" data-testid="not-found">
        This page does not exist or you are not authorized for it.
      </p>
      <p className="mt-4 text-sm">
        <Link href="/global" className="underline">
          Back to the Global Command Center
        </Link>
      </p>
    </main>
  );
}
