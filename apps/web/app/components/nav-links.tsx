'use client';
import Link from 'next/link';
import { usePathname } from 'next/navigation';

export interface NavItem {
  href: string;
  label: string;
  /** Additional path prefixes that mark this item as current (e.g. detail pages). */
  match?: string[];
}

/** Sidebar navigation with aria-current on the active entry (keyboard: plain links, visible focus). */
export function NavLinks({ items, label }: { items: NavItem[]; label: string }) {
  const path = usePathname();
  return (
    <nav aria-label={label}>
      <ul className="flex gap-1 overflow-x-auto md:flex-col md:overflow-visible">
        {items.map((i) => {
          const current =
            path === i.href ||
            (i.match ?? []).some((m) => path.startsWith(m)) ||
            (i.href !== '/global' && path.startsWith(`${i.href}/`));
          return (
            <li key={i.href} className="shrink-0">
              <Link
                href={i.href}
                aria-current={current ? 'page' : undefined}
                className={`block rounded px-2 py-1.5 text-sm ${
                  current
                    ? 'bg-elevated font-semibold text-text'
                    : 'text-muted hover:bg-elevated hover:text-text'
                }`}
              >
                {current ? (
                  <span aria-hidden="true" className="mr-1 text-primary">
                    ›
                  </span>
                ) : null}
                {i.label}
              </Link>
            </li>
          );
        })}
      </ul>
    </nav>
  );
}
