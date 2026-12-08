'use client';
import { useEffect, useId, useState, useTransition } from 'react';
import { createTask, previewTaskPolicy, type PolicyPreviewRow } from '../lib/actions';

const input =
  'mt-1 block w-full rounded border border-border bg-bg px-2 py-1 text-text placeholder:text-muted';

/**
 * Task creation (spec §16.3): goal, acceptance criteria, budget/risk/verification and a live preview of the EFFECTIVE
 * policy for the actions such a task may request (server dry-run via /policy/simulate, no side effects). The server
 * re-validates everything on submit; the preview is information, not a gate.
 */
export function TaskForm({
  projectId,
  idempotencyKey,
  disabledReason,
  remainingTokens,
}: {
  projectId: string;
  idempotencyKey: string;
  disabledReason: string | null;
  remainingTokens: number | null;
}) {
  const id = useId();
  const [kind, setKind] = useState('general');
  const [risk, setRisk] = useState('low');
  const [cls, setCls] = useState('internal');
  const [rows, setRows] = useState<PolicyPreviewRow[] | null>(null);
  const [pending, start] = useTransition();
  useEffect(() => {
    let alive = true;
    start(async () => {
      const r = await previewTaskPolicy(projectId, kind, risk, cls);
      if (alive) setRows(r);
    });
    return () => {
      alive = false;
    };
  }, [projectId, kind, risk, cls]);
  return (
    <form
      action={createTask}
      className="grid gap-3 text-sm md:grid-cols-2"
      aria-describedby={`${id}-hint`}
    >
      <input type="hidden" name="projectId" value={projectId} />
      <input type="hidden" name="section" value="overview" />
      <input type="hidden" name="idempotencyKey" value={idempotencyKey} />
      <label className="md:col-span-2">
        <span className="text-muted">Title</span>
        <input name="title" required maxLength={300} className={input} />
      </label>
      <label className="md:col-span-2">
        <span className="text-muted">Goal</span>
        <textarea name="goal" required maxLength={20000} rows={3} className={input} />
      </label>
      <label className="md:col-span-2">
        <span className="text-muted">Details (optional)</span>
        <textarea name="details" maxLength={100000} rows={2} className={input} />
      </label>
      <label className="md:col-span-2">
        <span className="text-muted">Acceptance criteria (one per line, at least one)</span>
        <textarea name="criteria" required rows={3} className={input} />
      </label>
      <label>
        <span className="text-muted">Kind</span>
        <select
          name="kind"
          value={kind}
          onChange={(e) => setKind(e.target.value)}
          className={input}
        >
          <option value="general">general</option>
          <option value="software">software</option>
        </select>
      </label>
      <label>
        <span className="text-muted">Risk class</span>
        <select
          name="riskClass"
          value={risk}
          onChange={(e) => setRisk(e.target.value)}
          className={input}
        >
          {['low', 'medium', 'high', 'critical'].map((r) => (
            <option key={r}>{r}</option>
          ))}
        </select>
      </label>
      <label>
        <span className="text-muted">Classification</span>
        <select
          name="classification"
          value={cls}
          onChange={(e) => setCls(e.target.value)}
          className={input}
        >
          {['public', 'internal', 'confidential', 'restricted'].map((r) => (
            <option key={r}>{r}</option>
          ))}
        </select>
      </label>
      <label>
        <span className="text-muted">Verification profile</span>
        <select name="verificationProfile" defaultValue="standard" className={input}>
          <option value="standard">standard (blind + adversarial review, Co arbitration)</option>
          <option value="critical">critical (adds human decision)</option>
          <option value="peer_review">peer_review (peer review + rework loop)</option>
          <option value="council">
            council (3-seat independent adversarial panel, 2/3 consensus)
          </option>
        </select>
      </label>
      <label>
        <span className="text-muted">
          Budget (tokens)
          {remainingTokens !== null
            ? ` — ${remainingTokens.toLocaleString('en-US')} remaining`
            : ''}
        </span>
        <input
          name="budgetTokens"
          type="number"
          min={1}
          defaultValue={10000}
          required
          className={input}
        />
      </label>
      <div className="md:col-span-2" aria-live="polite">
        <h3 className="text-xs font-semibold uppercase tracking-wide text-muted">
          Effective policy preview {pending ? '(updating…)' : ''}
        </h3>
        {rows === null ? (
          <p className="text-muted">Loading the effective policy…</p>
        ) : rows.length === 0 ? (
          <p className="text-muted">No preview available.</p>
        ) : (
          <table className="mt-1 w-full text-left text-xs" data-testid="policy-preview">
            <caption className="sr-only">Effective policy for actions of this task</caption>
            <thead className="text-muted">
              <tr>
                <th scope="col" className="py-1">
                  Action
                </th>
                <th scope="col">Decision</th>
                <th scope="col">Reason codes / obligations</th>
              </tr>
            </thead>
            <tbody>
              {rows.map((r) => (
                <tr key={r.action} className="border-t border-border">
                  <td className="py-1 font-mono">{r.action}</td>
                  <td>{r.effect ?? `error ${r.error}`}</td>
                  <td className="font-mono text-muted">
                    {[...r.reasonCodes, ...r.obligations].join(', ') || '—'}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </div>
      <div className="md:col-span-2 flex flex-wrap items-center gap-3">
        <button
          type="submit"
          disabled={disabledReason !== null}
          className="rounded bg-primary px-3 py-1.5 font-semibold text-black disabled:cursor-not-allowed disabled:opacity-50"
        >
          Submit task
        </button>
        <span id={`${id}-hint`} className="text-xs text-muted">
          {disabledReason ?? 'The server re-checks roles, lifecycle, budget and policy on submit.'}
        </span>
      </div>
    </form>
  );
}
