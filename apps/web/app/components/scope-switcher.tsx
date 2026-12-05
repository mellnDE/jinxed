'use client';
export interface SwitchTarget {
  id: string;
  label: string;
  org: string;
}

/**
 * Organization/project scope switcher. Switching is a FULL document navigation (not a client router transition) to
 * the other project's server-rendered page: no client state, Router Cache entry or open stream of the previous project
 * survives, and the shell (header, nav, identity) is rendered afresh (ADR-0025 §4).
 */
export function ScopeSwitcher({
  current,
  targets,
}: {
  current: string | null;
  targets: SwitchTarget[];
}) {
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
          window.location.assign(v === 'global' ? '/global' : `/projects/${v}/overview`);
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
