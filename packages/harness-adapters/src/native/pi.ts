import { posix } from 'node:path';
import { PI_ADAPTER_ID } from '../capabilities';
import {
  NativeHarnessAdapter,
  PROVIDER_TOKEN_RE,
  isModel,
  type LaunchArgSpec,
  type LaunchContext,
  type NativeAdapterOptions,
  type NativeSession,
} from './base';
import type { SessionDirs } from './session-home';

/**
 * Pi Coding Agent adapter (WP-06) — `pi --mode rpc`: JSONL commands on stdin (`prompt`, `abort`, `get_state`), JSONL
 * responses (`type: "response"`, matched by our `id`) and events (`agent_start`, `message_update`, `message_end`,
 * `tool_execution_*`, `agent_end`, …) on stdout (S1 docs/rpc.md, pi 0.73.1).
 *
 * Restrictions (Pi has no permission system, S1): the built-in `bash` tool is NOT enabled (`--tools
 * read,grep,find,ls,edit,write`); extensions, skills, prompt templates, themes and AGENTS.md/CLAUDE.md context files
 * are disabled; startup network operations are off (`PI_OFFLINE`); config and sessions live in the per-session tree.
 * Extension UI dialogs are always answered `cancelled` (deny by default). Pi events carry no session id: the provider
 * session id comes from `get_state` and must not change after a resume (else WRONG_SESSION).
 */
export const PI_TOOLS = 'read,grep,find,ls,edit,write';
const STR = (v: unknown) => (typeof v === 'string' ? v : '');

export class PiAdapter extends NativeHarnessAdapter {
  readonly adapterId = PI_ADAPTER_ID;
  protected readonly credentialEnvs = ['ANTHROPIC_API_KEY', 'OPENAI_API_KEY'] as const;
  protected readonly spawnAt = 'start' as const;
  protected override readonly proxyDialect = 'anthropic' as const;
  protected override readonly proxyBaseUrlEnv = 'ANTHROPIC_BASE_URL';
  /** `[A-Za-z0-9_][A-Za-z0-9_-]{0,127}`: never an option when placed after `--session` (round 1 MINOR 5) */
  protected override providerSessionPattern = PROVIDER_TOKEN_RE;
  readonly launchArgSpec: LaunchArgSpec = {
    flags: {
      '--mode': (v) => v === 'rpc',
      '--session-dir': (v, ctx) => v === ctx.dirs.state,
      '--no-extensions': null,
      '--no-skills': null,
      '--no-prompt-templates': null,
      '--no-themes': null,
      '--no-context-files': null,
      '--tools': (v) => v === PI_TOOLS,
      '--model': isModel,
      '--session': (v, ctx) => PROVIDER_TOKEN_RE.test(v) && v === ctx.providerSessionId,
    },
  };

  constructor(opts: NativeAdapterOptions) {
    super(PI_ADAPTER_ID, opts);
  }

  protected launchArgs(ctx: LaunchContext): string[] {
    const a = [
      '--mode',
      'rpc',
      '--session-dir',
      ctx.dirs.state,
      '--no-extensions',
      '--no-skills',
      '--no-prompt-templates',
      '--no-themes',
      '--no-context-files',
      '--tools',
      PI_TOOLS,
    ];
    if (ctx.model) a.push('--model', ctx.model);
    if (ctx.phase === 'resume' && ctx.providerSessionId) a.push('--session', ctx.providerSessionId);
    return a;
  }

  protected adapterEnv(dirs: SessionDirs): Record<string, string> {
    return {
      PI_CODING_AGENT_DIR: dirs.config,
      PI_CODING_AGENT_SESSION_DIR: dirs.state,
      PI_OFFLINE: '1',
      PI_SKIP_VERSION_CHECK: '1',
      PI_TELEMETRY: '0',
    };
  }

  protected override operatorEnv(operatorHomeDir: string): Record<string, string> {
    return {
      PI_CODING_AGENT_DIR: posix.join(operatorHomeDir, '.pi', 'agent'),
      PI_OFFLINE: '1',
      PI_SKIP_VERSION_CHECK: '1',
      PI_TELEMETRY: '0',
    };
  }

  #request(s: NativeSession, frame: Record<string, unknown> & { type: string }): void {
    const n = ((s.p.seq as number | undefined) ?? 0) + 1;
    s.p.seq = n;
    const id = `jx-${frame.type}-${n}`;
    const pending = (s.p.pending as Map<string, string> | undefined) ?? new Map<string, string>();
    pending.set(id, frame.type);
    s.p.pending = pending;
    this.write(s, { ...frame, id });
  }

  protected afterSpawn(s: NativeSession): void {
    this.#request(s, { type: 'get_state' });
  }

  protected deliverTask(s: NativeSession, prompt: string): void {
    this.#request(s, { type: 'prompt', message: prompt });
  }

  protected interruptNative(s: NativeSession): void {
    this.#request(s, { type: 'abort' });
  }

  protected onFrame(s: NativeSession, f: Record<string, unknown>): void {
    const type = STR(f.type);
    switch (type) {
      case 'response': {
        const pending = s.p.pending as Map<string, string> | undefined;
        const id = STR(f.id);
        const cmd = pending?.get(id);
        // a response to a request this session never sent is never routed anywhere
        if (!cmd || STR(f.command) !== cmd)
          return this.fail(s, 'malformed_output', 'UNKNOWN_RESPONSE');
        pending!.delete(id);
        if (cmd === 'get_state') {
          if (f.success !== true) return this.fail(s, 'crashed', 'GET_STATE_FAILED');
          const d = (f.data ?? {}) as Record<string, unknown>;
          if (!this.bindProviderSession(s, d.sessionId)) return;
          const m = d.model as Record<string, unknown> | null | undefined;
          if (m && typeof m.id === 'string') s.observedModel = m.id;
          return;
        }
        if (cmd === 'prompt' && f.success !== true)
          return this.fail(s, 'functional', 'PROMPT_REJECTED');
        return;
      }
      case 'agent_start':
        return this.event(s, 'status', { phase: 'agent_start' });
      case 'message_update': {
        const e = (f.assistantMessageEvent ?? {}) as Record<string, unknown>;
        if (e.type === 'text_delta') this.emitOutput(s, STR(e.delta));
        return;
      }
      case 'message_end': {
        const m = (f.message ?? {}) as Record<string, unknown>;
        if (m.role !== 'assistant') return;
        const u = (m.usage ?? {}) as Record<string, unknown>;
        const cost = (u.cost ?? {}) as Record<string, unknown>;
        this.addUsage(s, u.input, u.output, cost.total);
        if (typeof m.model === 'string') s.observedModel = m.model;
        s.p.lastStop = STR(m.stopReason);
        const text = Array.isArray(m.content)
          ? (m.content as Record<string, unknown>[])
              .filter((c) => c && c.type === 'text')
              .map((c) => STR(c.text))
              .join('')
          : '';
        if (text) {
          s.finalText = '';
          this.appendText(s, text);
        }
        this.event(s, 'usage', { input: s.usage.input, output: s.usage.output });
        return;
      }
      case 'tool_execution_start':
        return this.event(s, 'tool_call', { tool: STR(f.toolName) });
      case 'tool_execution_end':
        return this.event(s, 'tool_result', { tool: STR(f.toolName), isError: f.isError === true });
      case 'extension_ui_request': {
        // deny by default: no dialog is ever confirmed on the agent's behalf
        const method = STR(f.method);
        if (['select', 'confirm', 'input', 'editor'].includes(method) && typeof f.id === 'string') {
          this.write(s, { type: 'extension_ui_response', id: f.id, cancelled: true });
        }
        this.event(s, 'question', { method, answered: 'cancelled' });
        return;
      }
      case 'agent_end': {
        const stop = STR(s.p.lastStop);
        if (stop === 'aborted') return this.finish(s, 'cancelled', 'cancelled');
        if (stop === 'error') return this.fail(s, 'transient', 'PROVIDER_ERROR');
        if (stop === 'length') return this.fail(s, 'functional', 'MAX_TOKENS');
        return this.finish(s, 'succeeded', null);
      }
      case 'auto_retry_start':
      case 'auto_retry_end':
      case 'compaction_start':
      case 'compaction_end':
      case 'turn_start':
      case 'turn_end':
      case 'message_start':
      case 'queue_update':
      case 'tool_execution_update':
      case 'extension_error':
        return this.event(s, 'status', { type });
      default:
        // unknown record types are ignored (forward compatible) but never interpreted
        return this.event(s, 'status', { type: 'unknown', name: type.slice(0, 40) });
    }
  }
}
