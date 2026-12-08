'use client';
import { useActionState } from 'react';
import { issueWorkerToken, type TokenState } from '../lib/actions';
import {
  AUTH_MODES,
  EXECUTION_MODES,
  HARNESS_CATALOG,
  HARNESS_CATEGORIES,
  WORKER_ROLES,
} from '../lib/harnesses';

const input = 'max-w-full rounded border border-border bg-bg px-2 py-1 text-text';

export interface TokenProviderOption {
  providerConnectionId: string;
  name: string;
  harness: string;
  authMode: string;
  defaultModel: string | null;
}

/** Issues a one-time worker enrollment token; the secret is shown once in this view and never stored by the UI. */
export function TokenForm({
  projectId,
  idempotencyKey,
  providers = [],
}: {
  projectId: string;
  idempotencyKey: string;
  providers?: TokenProviderOption[];
}) {
  const [state, action, pending] = useActionState<TokenState, FormData>(issueWorkerToken, {
    status: 'idle',
  });
  return (
    <div>
      <form
        action={action}
        aria-label="Issue worker enrollment token"
        className="grid gap-3 text-sm md:grid-cols-3"
      >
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
            {HARNESS_CATEGORIES.map((category) => (
              <optgroup key={category} label={category}>
                {HARNESS_CATALOG.filter((e) => e.category === category).map((e) => (
                  <option key={e.harness} value={e.harness}>
                    {e.harness} — {e.label}
                  </option>
                ))}
              </optgroup>
            ))}
          </select>
        </label>
        <label>
          <span className="block text-muted">Model family (optional)</span>
          <input
            name="modelFamily"
            maxLength={63}
            pattern="[a-z0-9][a-z0-9:._-]{0,62}"
            placeholder="e.g. anthropic, openai, anthropic-sub"
            className={input}
          />
        </label>
        <label>
          <span className="block text-muted">Auth mode</span>
          <select name="authMode" defaultValue="" className={input}>
            <option value="">auto (harness default)</option>
            {AUTH_MODES.map((m) => (
              <option key={m} value={m}>
                {m}
              </option>
            ))}
          </select>
        </label>
        <label>
          <span className="block text-muted">Execution mode</span>
          <select name="executionMode" defaultValue="" className={input}>
            <option value="">auto (harness default)</option>
            {EXECUTION_MODES.map((m) => (
              <option key={m} value={m}>
                {m}
              </option>
            ))}
          </select>
        </label>
        <label>
          <span className="block text-muted">Capability status</span>
          <select name="capabilityStatus" defaultValue="" className={input}>
            <option value="">auto (fake / unverified)</option>
            <option value="unverified">unverified</option>
            <option value="operator_attested">operator_attested (requires project opt-in)</option>
            <option value="fake">fake</option>
          </select>
        </label>
        <label>
          <span className="block text-muted">Granted provider connection (optional)</span>
          {providers.length > 0 ? (
            <select name="providerConnectionId" defaultValue="" className={input}>
              <option value="">— none / standalone CLI —</option>
              {providers.map((pr) => (
                <option key={pr.providerConnectionId} value={pr.providerConnectionId}>
                  {pr.name} ({pr.harness} · {pr.authMode})
                </option>
              ))}
            </select>
          ) : (
            <input
              name="providerConnectionId"
              maxLength={40}
              placeholder="provider connection uuid (optional)"
              className={input}
            />
          )}
        </label>
        <div className="flex flex-col justify-end gap-2 md:col-span-2">
          <label className="flex items-center gap-2">
            <input type="checkbox" name="servesRole" value="co_orchestrator" />
            <span>Co-Orchestrator role grant (exclusive arbiter / co-review worker)</span>
          </label>
          <label className="flex items-center gap-2">
            <input type="checkbox" name="operatorTermsAck" value="true" />
            <span>
              Operator terms acknowledged (required for{' '}
              <code>operator_cli_session</code> subscription workers)
            </span>
          </label>
        </div>
        <fieldset className="md:col-span-3 rounded border border-border p-2">
          <legend className="px-1 text-xs text-muted">
            Supported roles filter (optional — leave empty to allow any general/review role)
          </legend>
          <div className="flex flex-wrap gap-3 text-xs">
            {WORKER_ROLES.map((role) => (
              <label key={role} className="flex items-center gap-1">
                <input type="checkbox" name="supportedRoles" value={role} />
                <span>{role}</span>
              </label>
            ))}
          </div>
        </fieldset>
        <div className="md:col-span-3 flex items-center gap-3">
          <button
            type="submit"
            disabled={pending}
            className="rounded border border-border px-3 py-1 hover:bg-elevated"
          >
            Issue enrollment token
          </button>
        </div>
      </form>
      <p id="harness-note" className="mt-2 text-xs text-muted">
        Supports Cloud APIs, local Ollama/vLLM, operator subscription CLIs (
        <code>operator_cli_session</code>: Claude Code, Codex, Antigravity, Gemini CLI, Pi,
        OpenCode — non-production with explicit operator terms ack), interactive MCP Bridge, and
        the FAKE harness. Capabilities default to <code>unverified</code> unless{' '}
        <code>operator_attested</code> is enabled on the project or <code>validated</code> via live
        gate.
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
