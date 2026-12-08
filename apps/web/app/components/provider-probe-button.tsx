'use client';
import { useActionState } from 'react';
import { probeProvider, type ProbeState } from '../lib/actions';

export function ProviderProbeButton({
  orgId,
  providerId,
}: {
  orgId: string;
  providerId: string;
}) {
  const [state, action, pending] = useActionState<ProbeState, FormData>(probeProvider, {
    status: 'idle',
  });
  return (
    <div className="space-y-1">
      <form action={action}>
        <input type="hidden" name="orgId" value={orgId} />
        <input type="hidden" name="providerId" value={providerId} />
        <button
          type="submit"
          disabled={pending}
          className="rounded border border-border px-2 py-0.5 text-xs hover:bg-elevated disabled:opacity-50"
        >
          {pending ? 'Probing…' : 'Probe models'}
        </button>
      </form>
      {state.status === 'done' ? (
        <div className="text-xs text-muted" role="status">
          <span className={state.reachable ? 'text-ok' : 'text-warning'}>
            {state.reachable ? 'reachable' : 'unreachable'} ({state.source})
          </span>
          {state.models.length > 0 ? (
            <div className="font-mono text-[11px] break-all">
              {state.models.slice(0, 5).join(', ')}
              {state.models.length > 5 ? ` (+${state.models.length - 5})` : ''}
            </div>
          ) : null}
          {state.detail ? <div className="text-[11px]">{state.detail}</div> : null}
        </div>
      ) : state.status === 'error' ? (
        <div className="text-xs text-danger" role="alert">
          Probe refused ({state.code})
        </div>
      ) : null}
    </div>
  );
}
