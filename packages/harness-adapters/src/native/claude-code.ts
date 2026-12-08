import { CLAUDE_CODE_ADAPTER_ID } from '../capabilities';
import {
  NativeHarnessAdapter,
  PROVIDER_UUID_RE,
  isModel,
  type LaunchArgSpec,
  type LaunchContext,
  type NativeAdapterOptions,
  type NativeSession,
} from './base';
import type { SessionDirs } from './session-home';

/**
 * Claude Code adapter (WP-06) — documented headless CLI (S6/S8): `claude --bare -p --input-format stream-json
 * --output-format stream-json --verbose`. One `SDKUserMessage` JSONL record goes to stdin; `SDKMessage` records come
 * back (`system/init`, `assistant`, `user`, `result{usage,total_cost_usd}`), each carrying `session_id`.
 *
 * - Auth: supports API key (`ANTHROPIC_API_KEY` / proxy token with `--bare` so OAuth/keychain are not read) and
 *   non-production `operator_cli_session` (`--setting-sources user` using the operator's local CLI session).
 * - Native permission mode: `--permission-mode dontAsk` (anything not pre-approved is denied) with an explicit
 *   `--allowedTools` workspace file set and `--disallowedTools` for shell, web and subagent tools. `system/init` must
 *   confirm `permissionMode: dontAsk` and must not list a disallowed tool, otherwise the session fails
 *   (`policy_denied`). `bypassPermissions` is never emitted and refused.
 * - Subagents are disabled; a frame with `parent_tool_use_id` (subagent activity) fails the session — no invisible
 *   delegation (§6.2).
 * - The provider session id is the jinxed session id (`--session-id`, a UUID we own); every frame's `session_id` must
 *   equal it (WRONG_SESSION otherwise) and be a UUID (it is placed in argv on resume: `--resume <uuid>`).
 * - Protocol (round 1 MINOR 4): a valid `system/init` (dontAsk, no disallowed tool) must arrive BEFORE any
 *   `assistant` / `user` / `result` frame of each process; otherwise the session fails (`malformed_output`,
 *   PROTOCOL_NO_INIT) — nothing produced before the permission model was confirmed is accepted.
 * - Interrupt: SIGINT ends the turn (S6); terminate: SIGTERM → SIGKILL of the process group.
 */
export const CLAUDE_ALLOWED_TOOLS = 'Read,Grep,Glob,Edit,Write';
export const CLAUDE_DISALLOWED_TOOLS = [
  'Bash',
  'BashOutput',
  'KillShell',
  'WebFetch',
  'WebSearch',
  'Task',
  'Agent',
  'NotebookEdit',
] as const;
const STR = (v: unknown) => (typeof v === 'string' ? v : '');

export class ClaudeCodeAdapter extends NativeHarnessAdapter {
  readonly adapterId = CLAUDE_CODE_ADAPTER_ID;
  protected readonly credentialEnvs = ['ANTHROPIC_API_KEY'] as const;
  protected readonly spawnAt = 'start' as const;
  protected override readonly proxyDialect = 'anthropic' as const;
  protected override readonly proxyBaseUrlEnv = 'ANTHROPIC_BASE_URL';
  protected override providerSessionPattern = PROVIDER_UUID_RE;
  readonly launchArgSpec: LaunchArgSpec = {
    flags: {
      '--bare': null,
      '--setting-sources': (v, ctx) => ctx.authMode === 'operator_cli_session' && v === 'user',
      '-p': null,
      '--input-format': (v) => v === 'stream-json',
      '--output-format': (v) => v === 'stream-json',
      '--verbose': null,
      '--permission-mode': (v) => v === 'dontAsk',
      '--allowedTools': (v) => v === CLAUDE_ALLOWED_TOOLS,
      '--disallowedTools': (v) => v === CLAUDE_DISALLOWED_TOOLS.join(','),
      '--model': isModel,
      '--session-id': (v, ctx) => v === ctx.config.sessionId,
      '--resume': (v, ctx) => PROVIDER_UUID_RE.test(v) && v === ctx.providerSessionId,
    },
  };

  constructor(opts: NativeAdapterOptions) {
    super(CLAUDE_CODE_ADAPTER_ID, opts);
  }

  protected launchArgs(ctx: LaunchContext): string[] {
    const a = [
      ...(ctx.authMode === 'operator_cli_session'
        ? ['--setting-sources', 'user']
        : ['--bare']),
      '-p',
      '--input-format',
      'stream-json',
      '--output-format',
      'stream-json',
      '--verbose',
      '--permission-mode',
      'dontAsk',
      '--allowedTools',
      CLAUDE_ALLOWED_TOOLS,
      '--disallowedTools',
      CLAUDE_DISALLOWED_TOOLS.join(','),
    ];
    if (ctx.model) a.push('--model', ctx.model);
    if (ctx.phase === 'resume' && ctx.providerSessionId) a.push('--resume', ctx.providerSessionId);
    else a.push('--session-id', ctx.config.sessionId);
    return a;
  }

  protected adapterEnv(dirs: SessionDirs): Record<string, string> {
    return {
      CLAUDE_CONFIG_DIR: dirs.config,
      CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
      DISABLE_AUTOUPDATER: '1',
    };
  }

  protected override operatorEnv(): Record<string, string> {
    return {
      CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
      DISABLE_AUTOUPDATER: '1',
    };
  }

  protected afterSpawn(s: NativeSession, phase: LaunchContext['phase']): void {
    if (phase === 'start') this.bindProviderSession(s, s.config.sessionId);
  }

  protected deliverTask(s: NativeSession, prompt: string): void {
    this.write(s, {
      type: 'user',
      message: { role: 'user', content: prompt },
      parent_tool_use_id: null,
      session_id: s.providerSessionId,
    });
    // single task per session: closing stdin lets the CLI exit after its result
    s.proc?.endInput();
  }

  protected interruptNative(s: NativeSession): void {
    s.proc?.signal('SIGINT');
  }

  protected onFrame(s: NativeSession, f: Record<string, unknown>): void {
    if (f.session_id !== undefined && !this.bindProviderSession(s, f.session_id)) return;
    if (f.parent_tool_use_id !== undefined && f.parent_tool_use_id !== null) {
      return this.fail(s, 'policy_denied', 'SUBAGENT_ACTIVITY');
    }
    const type = STR(f.type);
    switch (type) {
      case 'system': {
        if (f.subtype !== 'init')
          return this.event(s, 'status', { system: STR(f.subtype).slice(0, 40) });
        if (f.permissionMode !== 'dontAsk')
          return this.fail(s, 'policy_denied', 'PERMISSION_MODE_MISMATCH');
        const tools = Array.isArray(f.tools) ? f.tools.map(String) : [];
        if (tools.some((t) => (CLAUDE_DISALLOWED_TOOLS as readonly string[]).includes(t))) {
          return this.fail(s, 'policy_denied', 'FORBIDDEN_TOOL_ENABLED');
        }
        if (typeof f.claude_code_version === 'string') s.observedVersion = f.claude_code_version;
        if (typeof f.model === 'string') s.observedModel = f.model;
        s.p.initOk = true;
        return this.event(s, 'status', { phase: 'init', tools: tools.length });
      }
      case 'assistant':
      case 'user':
      case 'result':
        if (s.p.initOk !== true) return this.fail(s, 'malformed_output', 'PROTOCOL_NO_INIT');
        return this.#turnFrame(s, type, f);
      default:
        return this.event(s, 'status', { type: 'unknown', name: type.slice(0, 40) });
    }
  }

  #turnFrame(s: NativeSession, type: string, f: Record<string, unknown>): void {
    switch (type) {
      case 'assistant': {
        const m = (f.message ?? {}) as Record<string, unknown>;
        const content = Array.isArray(m.content) ? (m.content as Record<string, unknown>[]) : [];
        for (const c of content) {
          if (c?.type === 'text') {
            this.appendText(s, STR(c.text));
            this.emitOutput(s, STR(c.text));
          } else if (c?.type === 'tool_use') {
            const name = STR(c.name);
            if ((CLAUDE_DISALLOWED_TOOLS as readonly string[]).includes(name)) {
              return this.fail(s, 'policy_denied', 'FORBIDDEN_TOOL_USED');
            }
            this.event(s, 'tool_call', { tool: name });
          }
        }
        return;
      }
      case 'user':
        return this.event(s, 'tool_result', {});
      default: {
        const u = (f.usage ?? {}) as Record<string, unknown>;
        this.setUsage(s, u.input_tokens, u.output_tokens, f.total_cost_usd);
        if (Array.isArray(f.permission_denials) && f.permission_denials.length > 0) {
          this.event(s, 'status', { permissionDenials: f.permission_denials.length });
        }
        if (typeof f.result === 'string') {
          s.finalText = '';
          this.appendText(s, f.result);
        }
        const sub = STR(f.subtype);
        if (sub === 'success' && f.is_error !== true) return this.finish(s, 'succeeded', null);
        if (sub === 'error_max_turns') return this.fail(s, 'functional', 'MAX_TURNS');
        if (sub === 'error_max_budget_usd') return this.fail(s, 'policy_denied', 'MAX_BUDGET');
        return this.fail(s, 'crashed', 'EXECUTION_ERROR');
      }
    }
  }
}
