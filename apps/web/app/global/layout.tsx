import type { ReactNode } from 'react';

// Every global view is rendered per request under the caller's identity (no static or shared cache).
export const dynamic = 'force-dynamic';
export const fetchCache = 'force-no-store';

export default function GlobalLayout({ children }: { children: ReactNode }) {
  return children;
}
