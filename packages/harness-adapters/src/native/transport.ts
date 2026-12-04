import { spawn } from 'node:child_process';
import { posix } from 'node:path';
import { HarnessError } from './errors';

/**
 * Process transport for native harnesses (WP-06). A harness CLI is launched with an argv ARRAY (never a shell, no
 * interpolation), an EXPLICIT environment (nothing is inherited from the worker process), its own process group and
 * a per-session working directory. Termination signals the whole process group (SIGTERM, then SIGKILL after a grace
 * period). stderr is counted and discarded: it can echo provider responses or environment details and is never
 * logged or returned.
 *
 * Limits (ADR-0022): this is "local native mode" (spec §8.1: trusted / dedicated user or VM only). A child that
 * leaves the process group with `setsid` is not reached by the group kill — the container/process sandbox tiers kill
 * by uid/container instead; native mode therefore never runs sensitive work (capability gate).
 */
export interface LaunchSpec {
  /** Absolute path of the executable. */
  command: string;
  args: readonly string[];
  env: Readonly<Record<string, string>>;
  /** Absolute working directory. */
  cwd: string;
}

export interface ExitInfo {
  code: number | null;
  signal: string | null;
  spawnError: boolean;
}

export interface HarnessProcess {
  readonly pid: number | null;
  /** Writes to stdin; false when stdin is already closed. */
  write(data: string): boolean;
  endInput(): void;
  onStdout(cb: (chunk: Buffer) => void): void;
  readonly exited: Promise<ExitInfo>;
  /** Sends a signal to the whole process group (no-op once exited). */
  signal(sig: 'SIGINT' | 'SIGTERM'): void;
  /** Terminates the process group: SIGTERM, SIGKILL after the grace period; resolves when the leader exited. */
  kill(graceMs?: number): Promise<ExitInfo>;
  readonly stderrBytes: number;
}

export interface HarnessTransport {
  readonly kind: string;
  spawn(spec: LaunchSpec): HarnessProcess;
}

const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/;

export function validateLaunchSpec(spec: LaunchSpec): void {
  if (typeof spec.command !== 'string' || !posix.isAbsolute(spec.command)) {
    throw new HarnessError('FORBIDDEN_LAUNCH', 'COMMAND_NOT_ABSOLUTE');
  }
  if (!posix.isAbsolute(spec.cwd)) throw new HarnessError('FORBIDDEN_LAUNCH', 'CWD_NOT_ABSOLUTE');
  if (spec.args.length > 256) throw new HarnessError('FORBIDDEN_LAUNCH', 'TOO_MANY_ARGS');
  for (const a of [spec.command, spec.cwd, ...spec.args]) {
    if (typeof a !== 'string' || a.includes('\0') || a.length > 65_536) {
      throw new HarnessError('FORBIDDEN_LAUNCH', 'ARG_INVALID');
    }
  }
  for (const [k, v] of Object.entries(spec.env)) {
    if (!ENV_NAME.test(k) || typeof v !== 'string' || v.includes('\0')) {
      throw new HarnessError('FORBIDDEN_LAUNCH', 'ENV_INVALID');
    }
  }
}

export class LocalProcessTransport implements HarnessTransport {
  readonly kind = 'local-process';

  spawn(spec: LaunchSpec): HarnessProcess {
    validateLaunchSpec(spec);
    const child = spawn(spec.command, [...spec.args], {
      cwd: spec.cwd,
      env: { ...spec.env },
      shell: false,
      detached: true, // own process group: the group is signalled as a whole
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });
    let stderrBytes = 0;
    let done = false;
    let spawnError = false;
    const listeners: ((c: Buffer) => void)[] = [];
    child.stdout?.on('data', (c: Buffer) => {
      for (const l of listeners) l(c);
    });
    child.stderr?.on('data', (c: Buffer) => {
      stderrBytes += c.length;
    });
    child.stdin?.on('error', () => undefined); // EPIPE after the child exited
    const exited = new Promise<ExitInfo>((resolve) => {
      child.on('error', () => {
        spawnError = true;
        if (child.pid === undefined) {
          done = true;
          resolve({ code: null, signal: null, spawnError: true });
        }
      });
      child.on('close', (code, signal) => {
        done = true;
        resolve({ code, signal, spawnError });
      });
    });
    const group = (sig: NodeJS.Signals) => {
      if (done || child.pid === undefined) return;
      try {
        process.kill(-child.pid, sig);
      } catch {
        try {
          child.kill(sig);
        } catch {
          // already gone
        }
      }
    };
    return {
      get pid() {
        return child.pid ?? null;
      },
      write(data: string) {
        if (done || !child.stdin || child.stdin.destroyed || child.stdin.writableEnded)
          return false;
        child.stdin.write(data);
        return true;
      },
      endInput() {
        if (child.stdin && !child.stdin.writableEnded) child.stdin.end();
      },
      onStdout(cb) {
        listeners.push(cb);
      },
      exited,
      signal(sig) {
        group(sig);
      },
      async kill(graceMs = 2000) {
        group('SIGTERM');
        const t = setTimeout(() => group('SIGKILL'), graceMs);
        const r = await exited;
        clearTimeout(t);
        // The leader is gone; make sure nothing of its group survives it.
        if (child.pid !== undefined) {
          try {
            process.kill(-child.pid, 'SIGKILL');
          } catch {
            // group empty
          }
        }
        return r;
      },
      get stderrBytes() {
        return stderrBytes;
      },
    };
  }
}
