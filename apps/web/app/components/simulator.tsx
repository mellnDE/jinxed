'use client';
import { useActionState } from 'react';
import { simulatePolicy, type SimulationState } from '../lib/actions';

const input = 'max-w-full rounded border border-border bg-bg px-2 py-1 text-text';

/** Policy simulator: server dry-run of one action against the persisted policy state (reason codes + trace). */
export function Simulator({ projectId, actions }: { projectId: string; actions: string[] }) {
  const [state, action, pending] = useActionState<SimulationState, FormData>(simulatePolicy, {
    status: 'idle',
  });
  return (
    <div>
      <form action={action} className="flex flex-wrap items-end gap-3 text-sm *:max-w-full">
        <input type="hidden" name="projectId" value={projectId} />
        <label>
          <span className="block text-muted">Action</span>
          <select name="action" className={input} defaultValue={actions[0]}>
            {actions.map((a) => (
              <option key={a}>{a}</option>
            ))}
          </select>
        </label>
        <label>
          <span className="block text-muted">Resource id</span>
          <input name="resourceId" defaultValue="fake:sink/ui" className={input} maxLength={300} />
        </label>
        <label>
          <span className="block text-muted">Risk</span>
          <select name="riskClass" className={input} defaultValue="low">
            {['low', 'medium', 'high', 'critical'].map((r) => (
              <option key={r}>{r}</option>
            ))}
          </select>
        </label>
        <label>
          <span className="block text-muted">Classification</span>
          <select name="classification" className={input} defaultValue="internal">
            {['public', 'internal', 'confidential', 'restricted'].map((r) => (
              <option key={r}>{r}</option>
            ))}
          </select>
        </label>
        <button
          type="submit"
          disabled={pending}
          className="rounded border border-border px-3 py-1 hover:bg-elevated"
        >
          Simulate
        </button>
      </form>
      <div aria-live="polite" className="mt-3 text-sm">
        {state.status === 'done' ? (
          <div data-testid="simulation-result">
            <p>
              <strong>{state.action}</strong> →{' '}
              <span data-effect={state.effect}>{state.effect}</span>
              {state.effectiveRisk ? ` (effective risk ${state.effectiveRisk})` : ''} · policy
              revision <code className="font-mono text-xs">{state.policyRevision}</code>
            </p>
            <p className="font-mono text-xs text-muted">
              {[...state.reasonCodes, ...state.obligations].join(', ') || 'no reason codes'}
            </p>
            <ol className="mt-2 space-y-0.5 text-xs">
              {state.trace.map((t, i) => (
                <li key={i} className="font-mono">
                  {t.stage}: {t.outcome}{' '}
                  {t.reasonCodes.length ? `(${t.reasonCodes.join(', ')})` : ''}
                </li>
              ))}
            </ol>
          </div>
        ) : state.status === 'error' ? (
          <p role="alert" className="text-danger">
            Simulation refused ({state.code})
            {state.reasons.length ? `: ${state.reasons.join(', ')}` : ''}.
          </p>
        ) : null}
      </div>
    </div>
  );
}
