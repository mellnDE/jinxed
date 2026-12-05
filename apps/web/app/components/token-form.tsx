'use client';
import { useActionState } from 'react';
import { issueWorkerToken, type TokenState } from '../lib/actions';

const input = 'max-w-full rounded border border-border bg-bg px-2 py-1 text-text';

/** Issues a one-time worker enrollment token; the secret is shown once in this view and never stored by the UI. */
export function TokenForm({
  projectId,
  idempotencyKey,
}: {
  projectId: string;
  idempotencyKey: string;
}) {
  const [state, action, pending] = useActionState<TokenState, FormData>(issueWorkerToken, {
    status: 'idle',
  });
  return (
    <div>
      <form action={action} className="flex flex-wrap items-end gap-3 text-sm *:max-w-full">
        <input type="hidden" name="projectId" value={projectId} />
        <input type="hidden" name="idempotencyKey" value={idempotencyKey} />
        <label>
          <span className="block text-muted">Sandbox tier</span>
          <select name="sandboxTier" defaultValue="container" className={input}>
            <option value="container">container</option>
            <option value="process">process</option>
          </select>
        </label>
        <label>
          <span className="block text-muted">Harness</span>
          <select
            name="harness"
            defaultValue="fake"
            className={input}
            aria-describedby="harness-note"
          >
            <option value="fake">fake (FAKE harness — no model is called)</option>
            <option value="pi" disabled>
              pi — unavailable (live gate G06 BLOCKED)
            </option>
            <option value="codex" disabled>
              codex — unavailable (live gate G06 BLOCKED)
            </option>
            <option value="claude-code" disabled>
              claude-code — unavailable (live gate G06 BLOCKED)
            </option>
          </select>
        </label>
        <label className="flex items-center gap-2">
          <input type="checkbox" name="servesRole" value="co_orchestrator" />
          <span>Co-Orchestrator role grant</span>
        </label>
        <button
          type="submit"
          disabled={pending}
          className="rounded border border-border px-3 py-1 hover:bg-elevated"
        >
          Issue enrollment token
        </button>
      </form>
      <p id="harness-note" className="mt-1 text-xs text-muted">
        Native harnesses exist as adapters but are not offered until their live gate passes with
        real credentials.
      </p>
      {state.status === 'issued' ? (
        <div role="status" className="mt-3 rounded border border-warning p-3 text-sm">
          <strong className="text-warning">Shown once.</strong> One-time token (expires{' '}
          {state.expiresAt}):
          <code className="mt-1 block break-all font-mono text-xs" data-testid="enrollment-token">
            {state.token}
          </code>
        </div>
      ) : state.status === 'error' ? (
        <p role="alert" className="mt-2 text-sm text-danger">
          The server refused the token request ({state.code}).
        </p>
      ) : null}
    </div>
  );
}
