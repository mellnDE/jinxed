import { posix } from 'node:path';
import { OPENCODE_ADAPTER_ID } from '../capabilities';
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
 * OpenCode CLI adapter (`opencode run --format json`, capabilities.md S12). Supports API key, local_no_auth (via
 * OpenAI-compatible base URL), and non-production operator_cli_session.
 */
const STR = (v: unknown) => (typeof v === 'string' ? v : '');
const DISALLOWED_TOOLS = new Set(['bash', 'webfetch', 'task']);

export class OpenCodeAdapter extends NativeHarnessAdapter {
  readonly adapterId = OPENCODE_ADAPTER_ID;
  protected readonly credentialEnvs = [
    'OPENAI_API_KEY',
    'ANTHROPIC_API_KEY',
    'OPENROUTER_API_KEY',
  ] as const;
  protected readonly spawnAt = 'turn' as const;
  protected override readonly proxyDialect = 'openai' as const;
  protected override readonly proxyBaseUrlEnv = 'OPENAI_BASE_URL';
  protected override providerSessionPattern = PROVIDER_TOKEN_RE;
  readonly launchArgSpec: LaunchArgSpec = {
    flags: {
      '--format': (v) => v === 'json',
      '--model': isModel,
      '--session': (v, ctx) => PROVIDER_TOKEN_RE.test(v) && v === ctx.providerSessionId,
    },
    positionals: (pos) => pos.length === 1 && pos[0] === 'run',
  };

  constructor(opts: NativeAdapterOptions) {
    super(OPENCODE_ADAPTER_ID, opts);
  }

  protected launchArgs(ctx: LaunchContext): string[] {
    const a = ['run', '--format', 'json'];
    if (ctx.model) a.push('--model', ctx.model);
    if (ctx.providerSessionId) a.push('--session', ctx.providerSessionId);
    return a;
  }

  protected adapterEnv(dirs: SessionDirs): Record<string, string> {
    return {
      XDG_CONFIG_HOME: dirs.config,
      XDG_DATA_HOME: dirs.state,
      XDG_CACHE_HOME: dirs.tmp,
    };
  }

  protected override operatorEnv(operatorHomeDir: string): Record<string, string> {
    return {
      XDG_CONFIG_HOME: posix.join(operatorHomeDir, '.config'),
      XDG_DATA_HOME: posix.join(operatorHomeDir, '.local', 'share'),
    };
  }

  protected afterSpawn(s: NativeSession): void {
    s.p.started = true;
  }

  protected deliverTask(s: NativeSession, prompt: string): void {
    if (!s.proc || !s.proc.write(prompt)) throw new HarnessError('TRANSPORT_FAILED', 'STDIN');
    s.proc.endInput();
  }

  protected interruptNative(s: NativeSession): void {
    s.proc?.signal('SIGTERM');
  }

  protected onFrame(s: NativeSession, f: Record<string, unknown>): void {
    const part = (f.part ?? {}) as Record<string, unknown>;
    if (typeof f.parentID === 'string' || typeof part.parentID === 'string') {
      return this.fail(s, 'policy_denied', 'SUBAGENT_ACTIVITY');
    }
    const sid = f.sessionID ?? part.sessionID;
    if (sid !== undefined && !this.bindProviderSession(s, sid)) return;
    const type = STR(f.type);
    switch (type) {
      case 'session':
        if (typeof f.version === 'string') s.observedVersion = f.version;
        if (typeof f.model === 'string') s.observedModel = f.model;
        return this.event(s, 'status', { phase: 'session' });
      case 'text': {
        const text = STR(part.text ?? f.text);
        if (text) {
          this.appendText(s, text);
          this.emitOutput(s, text);
        }
        return;
      }
      case 'tool_use': {
        const tool = STR(part.tool ?? f.tool);
        if (DISALLOWED_TOOLS.has(tool)) {
          return this.fail(s, 'policy_denied', 'FORBIDDEN_TOOL_USED');
        }
        return this.event(s, 'tool_call', { tool });
      }
      case 'step_finish': {
        const tok = (part.tokens ?? f.tokens ?? {}) as Record<string, unknown>;
        if (tok.input !== undefined || tok.output !== undefined) {
          this.addUsage(s, tok.input, tok.output, part.cost ?? f.cost);
          this.event(s, 'usage', { input: s.usage.input, output: s.usage.output });
        }
        if (STR(part.reason) === 'stop' || f.final === true) {
          return this.finish(s, 'succeeded', null);
        }
        return;
      }
      case 'done':
        return this.finish(s, 'succeeded', null);
      case 'error':
        return this.fail(s, 'transient', 'THREAD_ERROR');
      default:
        return this.event(s, 'status', { type: 'unknown', name: type.slice(0, 40) });
    }
  }
}
