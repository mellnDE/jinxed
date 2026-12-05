'use client';
import { useRouter } from 'next/navigation';

export interface SwitchTarget {
  id: string;
  label: string;
  org: string;
}

/**
 * Organization/project scope switcher. Switching is a full navigation to the other project's server-rendered page:
 * no client state of the previous project survives (the live feed is keyed by project id and remounts).
 */
export function ScopeSwitcher({
  current,
  targets,
}: {
  current: string | null;
  targets: SwitchTarget[];
}) {
  const router = useRouter();
  const orgs = [...new Set(targets.map((t) => t.org))];
  return (
    <label className="flex items-center gap-2 text-sm">
      <span className="text-muted">Scope</span>
      <select
        aria-label="Switch scope"
        data-testid="scope-switcher"
        value={current ?? 'global'}
        onChange={(e) => {
          const v = e.target.value;
          router.push(v === 'global' ? '/global' : `/projects/${v}/overview`);
        }}
        className="max-w-[16rem] rounded border border-border bg-surface px-2 py-1 text-text"
      >
        <option value="global">Global (all authorized projects)</option>
        {orgs.map((o) => (
          <optgroup key={o} label={o}>
            {targets
              .filter((t) => t.org === o)
              .map((t) => (
                <option key={t.id} value={t.id}>
                  {t.label}
                </option>
              ))}
          </optgroup>
        ))}
      </select>
    </label>
  );
}
