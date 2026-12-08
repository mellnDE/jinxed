import { posix } from 'node:path';
import { CODEX_ADAPTER_ID } from '../capabilities';
import { HarnessError } from './errors';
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
 * OpenAI Codex adapter (WP-06) — `codex exec --experimental-json`, the machine-readable interface the official
 * TypeScript SDK drives (S3, @openai/codex-sdk 0.173.0): the prompt is written to stdin, `ThreadEvent` JSONL arrives
 * on stdout (`thread.started`, `turn.started`, `item.*`, `turn.completed{usage}`, `turn.failed`, `error`). One process
 * per turn; the thread is resumed with `exec … resume <thread_id>` (threads live in the per-session `CODEX_HOME`).
 *
 * Native permission mode, never bypassed: Codex's own sandbox `workspace-write` (executor) or `read-only` (others),
 * `approval_policy="never"` (headless: an action outside the sandbox policy fails instead of escalating),
 * `sandbox_workspace_write.network_access=false`, `web_search="disabled"`. `--dangerously-bypass-approvals-and-sandbox`
 * / `danger-full-access` are never emitted and refused (assertNoBypassFlags). A `web_search` or MCP item (neither is
 * configured) fails the session as a policy violation.
 */
const STR = (v: unknown) => (typeof v === 'string' ? v : '');
export const CODEX_CONFIG_VALUES = [
  'approval_policy="never"',
  'sandbox_workspace_write.network_access=false',
  'web_search="disabled"',
] as const;

export class CodexAdapter extends NativeHarnessAdapter {
  readonly adapterId = CODEX_ADAPTER_ID;
  protected readonly credentialEnvs = ['CODEX_API_KEY', 'OPENAI_API_KEY'] as const;
  protected readonly spawnAt = 'turn' as const;
  protected override readonly proxyDialect = 'openai' as const;
  protected override readonly proxyBaseUrlEnv = 'OPENAI_BASE_URL';
  /** thread ids are UUIDs; placed in argv after `--` on resume (round 1 MINOR 5) */
  protected override providerSessionPattern = PROVIDER_UUID_RE;
  readonly launchArgSpec: LaunchArgSpec = {
    flags: {
      '--experimental-json': null,
      '--sandbox': (v, ctx) =>
        v === (ctx.config.role === 'executor' ? 'workspace-write' : 'read-only'),
      '--cd': (v, ctx) => v === ctx.workspaceDir,
      '--skip-git-repo-check': null,
      '--config': (v) => (CODEX_CONFIG_VALUES as readonly string[]).includes(v),
      '--model': isModel,
    },
    // `exec` | `exec resume -- <thread uuid>` (the id only ever after `--`)
    positionals: (pos, ctx, dd) =>
      pos[0] === 'exec' &&
      (pos.length === 1
        ? dd < 0
        : pos.length === 3 &&
          pos[1] === 'resume' &&
          dd === 2 &&
          PROVIDER_UUID_RE.test(pos[2]!) &&
          pos[2] === ctx.providerSessionId),
  };

  constructor(opts: NativeAdapterOptions) {
    super(CODEX_ADAPTER_ID, opts);
  }

  protected launchArgs(ctx: LaunchContext): string[] {
    const sandbox = ctx.config.role === 'executor' ? 'workspace-write' : 'read-only';
    const a = [
      'exec',
      '--experimental-json',
      '--sandbox',
      sandbox,
      '--cd',
      ctx.workspaceDir,
      '--skip-git-repo-check',
      ...CODEX_CONFIG_VALUES.flatMap((c) => ['--config', c]),
    ];
    if (ctx.model) a.push('--model', ctx.model);
    if (ctx.providerSessionId) a.push('resume', '--', ctx.providerSessionId);
    return a;
  }

  protected adapterEnv(dirs: SessionDirs): Record<string, string> {
    return { CODEX_HOME: dirs.config };
  }

  protected override operatorEnv(operatorHomeDir: string): Record<string, string> {
    return { CODEX_HOME: posix.join(operatorHomeDir, '.codex') };
  }

  protected afterSpawn(): void {
    // exec mode: nothing to request; the thread id arrives with `thread.started`
  }

  protected deliverTask(s: NativeSession, prompt: string): void {
    if (!s.proc || !s.proc.write(prompt)) throw new HarnessError('TRANSPORT_FAILED', 'STDIN');
    s.proc.endInput();
  }

  protected interruptNative(s: NativeSession): void {
    // SDK semantics (TurnOptions.signal): the turn process is terminated; the thread stays resumable.
    s.proc?.signal('SIGTERM');
  }

  protected onFrame(s: NativeSession, f: Record<string, unknown>): void {
    const type = STR(f.type);
    switch (type) {
      case 'thread.started':
        this.bindProviderSession(s, f.thread_id);
        return;
      case 'turn.started':
        return this.event(s, 'status', { phase: 'turn_started' });
      case 'item.started':
      case 'item.updated':
      case 'item.completed':
        return this.#item(s, type, (f.item ?? {}) as Record<string, unknown>);
      case 'turn.completed': {
        const u = (f.usage ?? {}) as Record<string, unknown>;
        this.addUsage(s, u.input_tokens, u.output_tokens);
        this.event(s, 'usage', { input: s.usage.input, output: s.usage.output });
        return this.finish(s, 'succeeded', null);
      }
      case 'turn.failed':
        return this.fail(s, 'functional', 'TURN_FAILED');
      case 'error':
        return this.fail(s, 'transient', 'THREAD_ERROR');
      default:
        return this.event(s, 'status', { type: 'unknown', name: type.slice(0, 40) });
    }
  }

  #item(s: NativeSession, phase: string, item: Record<string, unknown>): void {
    const t = STR(item.type);
    switch (t) {
      case 'agent_message':
        if (phase === 'item.completed') {
          s.finalText = '';
          this.appendText(s, STR(item.text));
          this.emitOutput(s, STR(item.text));
        }
        return;
      case 'command_execution':
        if (phase === 'item.started')
          return this.event(s, 'tool_call', { tool: 'command_execution' });
        if (phase === 'item.completed')
          return this.event(s, 'tool_result', {
            tool: 'command_execution',
            status: STR(item.status),
            exitCode: typeof item.exit_code === 'number' ? item.exit_code : null,
          });
        return;
      case 'file_change':
        return this.event(s, 'tool_result', {
          tool: 'file_change',
          changes: Array.isArray(item.changes) ? item.changes.length : 0,
        });
      case 'web_search':
      case 'mcp_tool_call':
        // neither is configured: seeing one means the native restriction did not hold
        return this.fail(s, 'policy_denied', `UNEXPECTED_${t.toUpperCase()}`);
      case 'error':
        return this.event(s, 'error', { reason: 'ITEM_ERROR' });
      case 'reasoning':
      case 'todo_list':
        return;
      default:
        return this.event(s, 'status', { item: 'unknown', name: t.slice(0, 40) });
    }
  }
}
