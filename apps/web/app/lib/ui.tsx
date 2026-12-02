import { DEV_USERS, devAuthUiEnabled } from './dev-auth';
import { selectDevUser } from './dev-actions';

export function DevUserSelector({ current, back }: { current: string | null; back: string }) {
  if (!devAuthUiEnabled()) return null;
  return (
    <form
      action={selectDevUser}
      className="mt-4 flex flex-wrap items-center gap-2 rounded-md border border-warning p-3 text-sm"
      aria-label="Development identity"
    >
      <span className="rounded bg-warning px-2 py-0.5 text-xs font-bold text-black">DEV</span>
      <label htmlFor="dev-subject" className="text-muted">
        Fictional dev identity (not a sign-in; disabled in production):
      </label>
      <select
        id="dev-subject"
        name="subject"
        defaultValue={current ?? ''}
        className="rounded border border-border bg-surface px-2 py-1"
      >
        <option value="">— none —</option>
        {DEV_USERS.map((u) => (
          <option key={u.subject} value={u.subject}>
            {u.label}
          </option>
        ))}
      </select>
      <input type="hidden" name="back" value={back} />
      <button type="submit" className="rounded border border-border px-2 py-1">
        Use
      </button>
    </form>
  );
}

export function StateBox({
  tone,
  title,
  children,
}: {
  tone: 'info' | 'warning' | 'error';
  title: string;
  children?: React.ReactNode;
}) {
  const color =
    tone === 'error' ? 'text-danger' : tone === 'warning' ? 'text-warning' : 'text-text';
  return (
    <section
      role={tone === 'error' ? 'alert' : 'status'}
      className="mt-6 rounded-lg border border-border bg-elevated p-6 text-sm text-muted"
    >
      <strong className={color}>{title}</strong> {children}
    </section>
  );
}
