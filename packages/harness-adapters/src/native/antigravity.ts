import { posix } from 'node:path';
import { ANTIGRAVITY_ADAPTER_ID } from '../capabilities';
import { HarnessError } from './errors';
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
 * Google Antigravity CLI (`agy`) adapter (Track M2.5, capabilities.md S11). Supports API key / proxy-token AND
 * non-production `operator_cli_session` using the operator's local Google/Antigravity session home without extracting
 * tokens. Never verified live without explicit G06 approval — stays `unverified`.
 */
const STR = (v: unknown) => (typeof v === 'string' ? v : '');
const DISALLOWED_TOOLS = new Set(['Bash', 'Shell', 'RunCommand', 'WebFetch', 'WebSearch']);

export class AntigravityAdapter extends NativeHarnessAdapter {
  readonly adapterId = ANTIGRAVITY_ADAPTER_ID;
  protected readonly credentialEnvs = ['GEMINI_API_KEY', 'GOOGLE_API_KEY'] as const;
  protected readonly spawnAt = 'turn' as const;
  protected override readonly proxyDialect = 'gemini' as const;
  protected override readonly proxyBaseUrlEnv = 'GOOGLE_GEMINI_BASE_URL';
  protected override providerSessionPattern = PROVIDER_TOKEN_RE;
  readonly launchArgSpec: LaunchArgSpec = {
    flags: {
      '-p': null,
      '--output-format': (v) => v === 'stream-json',
      '--sandbox': (v, ctx) =>
        v === (ctx.config.role === 'executor' ? 'workspace-write' : 'read-only'),
      '--model': isModel,
      '--session-id': (v, ctx) => PROVIDER_TOKEN_RE.test(v) && v === ctx.config.sessionId,
      '--resume': (v, ctx) => PROVIDER_TOKEN_RE.test(v) && v === ctx.providerSessionId,
    },
  };

  constructor(opts: NativeAdapterOptions) {
    super(ANTIGRAVITY_ADAPTER_ID, opts);
  }

  protected launchArgs(ctx: LaunchContext): string[] {
    const sandbox = ctx.config.role === 'executor' ? 'workspace-write' : 'read-only';
    const a = ['-p', '--output-format', 'stream-json', '--sandbox', sandbox];
    if (ctx.model) a.push('--model', ctx.model);
    if (ctx.providerSessionId) a.push('--resume', ctx.providerSessionId);
    else a.push('--session-id', ctx.config.sessionId);
    return a;
  }

  protected adapterEnv(dirs: SessionDirs): Record<string, string> {
    return {
      ANTIGRAVITY_HOME: dirs.state,
      XDG_CONFIG_HOME: dirs.config,
      XDG_STATE_HOME: dirs.state,
    };
  }

  protected override operatorEnv(operatorHomeDir: string): Record<string, string> {
    return {
      ANTIGRAVITY_HOME: posix.join(operatorHomeDir, '.antigravity'),
    };
  }

  protected afterSpawn(s: NativeSession): void {
    s.p.initSeen = false;
  }

  protected deliverTask(s: NativeSession, prompt: string): void {
    if (!s.proc || !s.proc.write(prompt)) throw new HarnessError('TRANSPORT_FAILED', 'STDIN');
    s.proc.endInput();
  }

  protected interruptNative(s: NativeSession): void {
    s.proc?.signal('SIGINT');
  }

  protected onFrame(s: NativeSession, f: Record<string, unknown>): void {
    if (f.parent_tool_use_id !== undefined && f.parent_tool_use_id !== null) {
      return this.fail(s, 'policy_denied', 'SUBAGENT_ACTIVITY');
    }
    if (f.session_id !== undefined && !this.bindProviderSession(s, f.session_id)) return;
    const type = STR(f.type);
    switch (type) {
      case 'init': {
        s.p.initSeen = true;
        if (typeof f.version === 'string') s.observedVersion = f.version;
        if (typeof f.model === 'string') s.observedModel = f.model;
        return this.event(s, 'status', { phase: 'init' });
      }
      case 'message': {
        if (s.p.initSeen !== true) return this.fail(s, 'malformed_output', 'PROTOCOL_NO_INIT');
        if (STR(f.role) === 'assistant') {
          const txt = STR(f.content);
          this.appendText(s, txt);
          this.emitOutput(s, txt);
        }
        return;
      }
      case 'tool_use': {
        if (s.p.initSeen !== true) return this.fail(s, 'malformed_output', 'PROTOCOL_NO_INIT');
        const tool = STR(f.tool_name || f.name);
        if (DISALLOWED_TOOLS.has(tool)) {
          return this.fail(s, 'policy_denied', 'FORBIDDEN_TOOL_USED');
        }
        return this.event(s, 'tool_call', { tool });
      }
      case 'tool_result':
        if (s.p.initSeen !== true) return this.fail(s, 'malformed_output', 'PROTOCOL_NO_INIT');
        return this.event(s, 'tool_result', { status: STR(f.status) });
      case 'error':
        return this.fail(s, 'transient', 'PROVIDER_ERROR');
      case 'result': {
        if (s.p.initSeen !== true) return this.fail(s, 'malformed_output', 'PROTOCOL_NO_INIT');
        const st = (f.stats ?? f.usage ?? {}) as Record<string, unknown>;
        if (st.input_tokens !== undefined || st.output_tokens !== undefined) {
          this.addUsage(s, st.input_tokens, st.output_tokens);
          this.event(s, 'usage', { input: s.usage.input, output: s.usage.output });
        }
        if (typeof f.response === 'string' && f.response) {
          s.finalText = '';
          this.appendText(s, f.response);
        }
        if (STR(f.status) === 'error') return this.fail(s, 'functional', 'RESULT_ERROR');
        return this.finish(s, 'succeeded', null);
      }
      default:
        return this.event(s, 'status', { type: 'unknown', name: type.slice(0, 40) });
    }
  }
}
