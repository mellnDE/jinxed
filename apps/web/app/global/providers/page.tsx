import { randomUUID } from 'node:crypto';
import { ProviderProbeButton } from '../../components/provider-probe-button';
import { Badge, Empty, Failure, Mono, Notice, Section, Status, Table, Td } from '../../components/ui';
import { createProvider, deleteProvider, toggleProvider } from '../../lib/actions';
import { call } from '../../lib/api';
import { fmtTime, shortId } from '../../lib/format';
import {
  AUTH_MODES,
  EXECUTION_MODES,
  HARNESS_CATALOG,
  HARNESS_CATEGORIES,
  capabilityBadgeKind,
} from '../../lib/harnesses';
import { one, type SearchParams } from '../../lib/params';
import { GlobalPage } from '../sections';

const input = 'mt-1 block w-full max-w-full rounded border border-border bg-bg px-2 py-1 text-text';
const btn =
  'rounded border border-border px-3 py-1.5 text-sm font-medium hover:bg-elevated disabled:cursor-not-allowed disabled:opacity-50';

/**
 * Central LLM & Agent Provider Hub (/global/providers, ADR-0026). Lists organization connections across
 * Cloud APIs, Local/Self-Hosted endpoints, Operator Subscription CLIs (`operator_cli_session`), and
 * Interactive MCP Bridges without ever returning write-only secret material.
 */
export default async function GlobalProvidersPage({
  searchParams,
}: {
  searchParams: SearchParams;
}) {
  const sp = await searchParams;
  return (
    <GlobalPage title="Providers & LLMs" path="/global/providers">
      {(o) => (
        <ProvidersHub
          orgs={o.organizations}
          ok={one(sp.ok)}
          error={one(sp.error)}
          reasons={one(sp.reasons)}
        />
      )}
    </GlobalPage>
  );
}

async function ProvidersHub({
  orgs,
  ok,
  error,
  reasons,
}: {
  orgs: { id: string; name: string; myRoles: string[] }[];
  ok: string | undefined;
  error: string | undefined;
  reasons: string | undefined;
}) {
  const lists = await Promise.all(
    orgs.map(async (org) => ({
      org,
      r: await call((c) => c.get('/api/v1/orgs/{orgId}/providers', { path: { orgId: org.id } })),
    })),
  );

  return (
    <>
      <Notice ok={ok} error={error} reasons={reasons} />
      <p className="mt-2 text-sm text-muted">
        Configure central LLM APIs, local inference (Ollama / vLLM / OpenAI-compatible), operator
        subscription CLIs (<Mono>operator_cli_session</Mono>: Claude Code, Codex, Antigravity,
        Gemini CLI, Pi, OpenCode), and interactive MCP Bridges. Credentials stay write-only in the
        API secret broker and never enter worker environments. Subscription CLI mode uses the
        operator&apos;s official vendor login home in non-production environments and is refused when{' '}
        <Mono>JINXED_PROFILE=production</Mono>.
      </p>

      {lists.map(({ org, r }) => {
        const canManage = org.myRoles.some((role) => role === 'org_owner' || role === 'org_admin');
        return (
          <Section
            key={org.id}
            title={`Provider connections — ${org.name}`}
            id={`providers-${org.id}`}
            description="Existing connections across all harnesses. Capability starts at unverified or operator_attested (fake for fake harness); validated requires recorded live evidence."
          >
            {!r.ok ? (
              <Failure failure={r} what={`providers of ${org.name}`} />
            ) : r.data.items.length === 0 ? (
              <Empty>No provider connections configured in {org.name} yet.</Empty>
            ) : (
              <Table
                caption={`Providers of ${org.name}`}
                head={[
                  'Name',
                  'Harness / Mode',
                  'Capability',
                  'Models',
                  'Secret / Endpoint',
                  'Enabled',
                  'Actions',
                ]}
              >
                {r.data.items.map((p) => (
                  <tr key={p.id} data-provider-name={p.name}>
                    <Td>
                      {p.name} <Mono>{shortId(p.id)}</Mono>
                      {p.region ? (
                        <div className="text-xs text-muted">region {p.region}</div>
                      ) : null}
                    </Td>
                    <Td>
                      <div>{p.harness}</div>
                      <div className="text-xs text-muted">
                        {p.authMode} · {p.executionMode}
                      </div>
                      {p.operatorTermsAck ? (
                        <div className="text-[11px] text-muted">terms ack</div>
                      ) : null}
                    </Td>
                    <Td>
                      <Badge kind={capabilityBadgeKind(p.capabilityStatus)}>
                        {p.capabilityStatus}
                      </Badge>
                    </Td>
                    <Td>
                      <div className="font-mono text-xs">{p.defaultModel ?? '—'}</div>
                      {p.allowedModels.length > 0 ? (
                        <div className="text-[11px] text-muted break-all">
                          {p.allowedModels.slice(0, 4).join(', ')}
                          {p.allowedModels.length > 4
                            ? ` (+${p.allowedModels.length - 4})`
                            : ''}
                        </div>
                      ) : null}
                    </Td>
                    <Td>
                      <div className="text-xs">
                        {p.hasSecret ? 'stored (write-only)' : 'no API key'}
                      </div>
                      {p.baseUrl ? (
                        <div className="font-mono text-[11px] text-muted break-all">
                          {p.baseUrl}
                        </div>
                      ) : null}
                      <div className="text-[11px] text-muted">{fmtTime(p.updatedAt)}</div>
                    </Td>
                    <Td>
                      <Status
                        value={p.enabled ? 'ENABLED' : 'DISABLED'}
                        tone={p.enabled ? 'ok' : 'warn'}
                      />
                    </Td>
                    <Td>
                      <div className="flex flex-col gap-2">
                        <ProviderProbeButton orgId={org.id} providerId={p.id} />
                        {canManage ? (
                          <div className="flex flex-wrap gap-1.5">
                            {typeof p.version === 'number' ? (
                              <form action={toggleProvider}>
                                <input type="hidden" name="orgId" value={org.id} />
                                <input type="hidden" name="providerId" value={p.id} />
                                <input type="hidden" name="version" value={p.version} />
                                <input
                                  type="hidden"
                                  name="enabled"
                                  value={p.enabled ? 'false' : 'true'}
                                />
                                <input
                                  type="hidden"
                                  name="idempotencyKey"
                                  value={`web-${randomUUID()}`}
                                />
                                <button
                                  type="submit"
                                  className="rounded border border-border px-2 py-0.5 text-xs hover:bg-elevated"
                                >
                                  {p.enabled ? 'Disable' : 'Enable'}
                                </button>
                              </form>
                            ) : null}
                            <form action={deleteProvider}>
                              <input type="hidden" name="orgId" value={org.id} />
                              <input type="hidden" name="providerId" value={p.id} />
                              <button
                                type="submit"
                                className="rounded border border-danger/50 px-2 py-0.5 text-xs text-danger hover:bg-elevated"
                              >
                                Delete
                              </button>
                            </form>
                          </div>
                        ) : null}
                      </div>
                    </Td>
                  </tr>
                ))}
              </Table>
            )}

            <form
              action={createProvider}
              aria-label={`Add provider connection for ${org.name}`}
              className="mt-4 grid gap-3 rounded border border-border p-3 text-sm md:grid-cols-3"
              data-testid={`create-provider-form-${org.id}`}
            >
              <input type="hidden" name="orgId" value={org.id} />
              <input type="hidden" name="idempotencyKey" value={`web-${randomUUID()}`} />
              <h3 className="md:col-span-3 font-medium">Add provider connection</h3>
              <label>
                <span className="text-muted">Connection name</span>
                <input
                  name="name"
                  required
                  maxLength={80}
                  placeholder="e.g. claude-sub-local or openai-team"
                  className={input}
                />
              </label>
              <label>
                <span className="text-muted">Harness / Provider</span>
                <select name="harness" defaultValue="anthropic-api" className={input}>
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
                <span className="text-muted">Auth mode</span>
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
                <span className="text-muted">Execution mode</span>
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
                <span className="text-muted">Capability status</span>
                <select name="capabilityStatus" defaultValue="unverified" className={input}>
                  <option value="unverified">unverified (default safe)</option>
                  <option value="operator_attested">operator_attested (requires opt-in)</option>
                  <option value="fake">fake (FakeHarness only)</option>
                </select>
              </label>
              <label>
                <span className="text-muted">Base URL (optional / local Ollama / vLLM)</span>
                <input
                  name="baseUrl"
                  maxLength={500}
                  placeholder="e.g. http://127.0.0.1:11434"
                  className={input}
                />
              </label>
              <label>
                <span className="text-muted">API key (write-only, stored encrypted)</span>
                <input
                  name="apiKey"
                  type="password"
                  autoComplete="new-password"
                  maxLength={2000}
                  placeholder="optional for local / operator_cli_session"
                  className={input}
                />
              </label>
              <label>
                <span className="text-muted">Default model (optional)</span>
                <input
                  name="defaultModel"
                  maxLength={120}
                  placeholder="e.g. claude-sonnet-4-6"
                  className={input}
                />
              </label>
              <label>
                <span className="text-muted">Allowed models (comma-separated, optional)</span>
                <input
                  name="allowedModels"
                  maxLength={4000}
                  placeholder="e.g. claude-sonnet-4-6, gpt-4.1"
                  className={input}
                />
              </label>
              <label>
                <span className="text-muted">Region (optional)</span>
                <input name="region" maxLength={64} placeholder="eu" className={input} />
              </label>
              <label className="md:col-span-2 flex items-center gap-2 pt-4">
                <input type="checkbox" name="operatorTermsAck" value="true" />
                <span>
                  Operator terms acknowledged (required for{' '}
                  <Mono>operator_cli_session</Mono> and <Mono>operator_attested</Mono>; no
                  OAuth token extraction)
                </span>
              </label>
              <div className="flex items-end">
                <button
                  type="submit"
                  disabled={!canManage}
                  title={canManage ? undefined : 'requires org_owner or org_admin'}
                  className={btn}
                >
                  Create provider
                </button>
              </div>
            </form>
          </Section>
        );
      })}
    </>
  );
}
