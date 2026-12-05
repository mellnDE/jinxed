import { DEV_USERS, devAuthUiEnabled } from './dev-auth';
import { selectDevUser } from './dev-actions';

/** DEV ONLY identity selector (fictional seeded users); not rendered when dev auth is disabled. */
export function DevUserSelector({
  current,
  back,
  compact,
}: {
  current: string | null;
  back: string;
  compact?: boolean;
}) {
  if (!devAuthUiEnabled()) return null;
  return (
    <form
      action={selectDevUser}
      className={`flex flex-wrap items-center gap-2 text-sm ${
        compact ? '' : 'mt-4 rounded-md border border-warning p-3'
      }`}
      aria-label="Development identity"
    >
      <label htmlFor="dev-subject" className="text-muted">
        {compact
          ? 'Identity (DEV)'
          : 'Fictional dev identity (not a sign-in; disabled in production):'}
      </label>
      <select
        id="dev-subject"
        name="subject"
        data-testid="dev-identity"
        defaultValue={current ?? ''}
        className="max-w-[16rem] rounded border border-border bg-surface px-2 py-1 text-text"
      >
        <option value="">— none —</option>
        {DEV_USERS.map((u) => (
          <option key={u.subject} value={u.subject}>
            {u.label}
          </option>
        ))}
      </select>
      <input type="hidden" name="back" value={back} />
      <button type="submit" className="rounded border border-border px-2 py-1 hover:bg-elevated">
        Use
      </button>
    </form>
  );
}
