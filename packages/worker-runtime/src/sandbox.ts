import { validateRelativePath } from './path-guard';
import type { EgressPolicy } from './egress';

/**
 * Sandbox port (spec §9, ADR-0006). WP-03 defines the interface and its validation only; real isolation backends
 * (container/microVM) arrive with WP-05. Commands are argv arrays (never a shell string, no interpolation), the
 * working directory is a path-guarded relative path, the environment is an explicit allowlist without secrets, the
 * network is `none` unless an egress policy is attached, and resource limits are mandatory.
 */
export interface SandboxSpec {
  argv: readonly string[];
  /** Relative to the workspace root (path guard rules). */
  cwd: string;
  env: Readonly<Record<string, string>>;
  network: { mode: 'none' } | { mode: 'egress'; policy: EgressPolicy };
  limits: { wallMs: number; cpuMs: number; memoryMb: number; outputBytes: number };
}

export interface SandboxResult {
  exitCode: number;
  stdout: string;
  stderr: string;
  /** Output is data from an untrusted process. */
  trust: 'untrusted';
  /** WP-05 (additive): why the run ended (real backends set it; `exited` = the process ended by itself). */
  termination?: 'exited' | 'timeout' | 'cancelled' | 'output_limit' | 'failed_to_start';
}

/**
 * WP-05 (additive): host-side run context, set by the worker runtime — never by the agent. `workspaceDir` is the
 * per-task workspace (mounted at `/workspace`), `toolsDir` holds runtime-provided programs (read-only `/opt/jinxed`),
 * `signal` cancels the run (the backend kills the whole sandbox).
 */
export interface SandboxRunContext {
  workspaceDir: string;
  toolsDir?: string | undefined;
  signal?: AbortSignal | undefined;
}

export interface Sandbox {
  readonly kind: string;
  /** Binds the sandbox to the enrolled worker id (backends that label their resources require it before `run`). */
  bind?(workerId: string): void;
  run(spec: SandboxSpec, ctx?: SandboxRunContext): Promise<SandboxResult>;
}

export class SandboxSpecError extends Error {
  override name = 'SandboxSpecError';
  constructor(readonly reason: string) {
    super(`sandbox spec rejected: ${reason}`);
  }
}

const SHELLS = new Set([
  'sh',
  'bash',
  'zsh',
  'dash',
  'ksh',
  'fish',
  'cmd',
  'cmd.exe',
  'powershell',
  'pwsh',
]);
const ENV_NAME = /^[A-Z][A-Z0-9_]{0,63}$/;
const SECRETISH = /(TOKEN|SECRET|PASSWORD|PASSWD|API_?KEY|PRIVATE|CREDENTIAL|AUTH)/; // secret-scan:allow regex source, not a credential

export function validateSandboxSpec(spec: SandboxSpec): void {
  if (!Array.isArray(spec.argv) || spec.argv.length === 0 || spec.argv.length > 256) {
    throw new SandboxSpecError('ARGV_REQUIRED');
  }
  if (spec.argv.some((a) => typeof a !== 'string' || a.includes('\0') || a.length > 8192)) {
    throw new SandboxSpecError('ARGV_INVALID');
  }
  const bin = spec.argv[0]!.split('/').pop()!;
  // No shell indirection: a shell with -c would reintroduce string interpolation.
  if (SHELLS.has(bin) && spec.argv.some((a) => a === '-c' || a === '/c' || a === '-Command')) {
    throw new SandboxSpecError('SHELL_INTERPOLATION');
  }
  validateRelativePath(spec.cwd === '' ? '.' : spec.cwd);
  for (const [k, v] of Object.entries(spec.env)) {
    if (!ENV_NAME.test(k) || typeof v !== 'string' || v.includes('\0')) {
      throw new SandboxSpecError('ENV_INVALID');
    }
    if (SECRETISH.test(k) || v.includes('JINXED_CANARY_')) throw new SandboxSpecError('ENV_SECRET');
  }
  const l = spec.limits;
  if (
    !l ||
    !(l.wallMs > 0 && l.wallMs <= 3_600_000) ||
    !(l.cpuMs > 0 && l.cpuMs <= 3_600_000) ||
    !(l.memoryMb > 0 && l.memoryMb <= 16_384) ||
    !(l.outputBytes > 0 && l.outputBytes <= 16_777_216)
  ) {
    throw new SandboxSpecError('LIMITS_REQUIRED');
  }
  if (spec.network.mode !== 'none' && spec.network.mode !== 'egress') {
    throw new SandboxSpecError('NETWORK_INVALID');
  }
}

/** Test double: validates and records specs; never executes anything. */
export class RecordingSandbox implements Sandbox {
  readonly kind = 'recording-fake';
  readonly specs: SandboxSpec[] = [];
  async run(spec: SandboxSpec): Promise<SandboxResult> {
    validateSandboxSpec(spec);
    this.specs.push(spec);
    return { exitCode: 0, stdout: '', stderr: '', trust: 'untrusted' };
  }
}
