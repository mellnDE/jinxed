import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { posix } from 'node:path';
import {
  SandboxSpecError,
  validateSandboxSpec,
  type Sandbox,
  type SandboxResult,
  type SandboxRunContext,
  type SandboxSpec,
} from './sandbox';

/**
 * Real sandbox backends (WP-05, ADR-0006, ADR-0020). Both take argv arrays only (spawned without a shell; no string
 * interpolation anywhere), refuse network egress from inside the sandbox (fail closed: egress is only available through
 * the mediated tool gateway), enforce wall-clock, CPU, memory, process and output limits, and pass ONLY the spec's
 * explicit environment allowlist (never the worker's own environment).
 *
 * Inside the sandbox the per-task workspace is `/workspace` and runtime-provided programs are `/opt/jinxed`
 * (read-only). Agents never choose host paths: the worker runtime creates the workspace and passes the context.
 */
export const SANDBOX_WORKSPACE = '/workspace';
export const SANDBOX_TOOLS = '/opt/jinxed';

/** Pinned image (tag + content digest) for the container tier; `--pull never` so nothing is fetched at run time. */
export const DEFAULT_SANDBOX_IMAGE =
  'node:22.12.0-alpine3.21@sha256:51eff88af6dff26f59316b6e356188ffa2c422bd3c3b76f2556a2e7e89d080bd';

export class SandboxUnavailable extends Error {
  override name = 'SandboxUnavailable';
  constructor(readonly reason: string) {
    super(`sandbox unavailable: ${reason}`);
  }
}

const UNPRIVILEGED = 65534; // nobody:nogroup

/** Absolute path of a system binary from the WORKER's PATH (the sandbox env has no PATH lookup of its own). */
function which(bin: string): string | null {
  for (const dir of (process.env.PATH ?? '/usr/bin:/bin').split(':')) {
    if (!dir.startsWith('/')) continue;
    const p = posix.join(dir, bin);
    if (spawnSync(p, ['--version'], { stdio: 'ignore', timeout: 5000 }).status === 0) return p;
  }
  return null;
}

function checkCommon(spec: SandboxSpec, ctx: SandboxRunContext | undefined): SandboxRunContext {
  validateSandboxSpec(spec);
  if (!ctx?.workspaceDir || !posix.isAbsolute(ctx.workspaceDir)) {
    throw new SandboxSpecError('WORKSPACE_REQUIRED');
  }
  // Fail closed: in-sandbox egress is not implemented by any backend (ADR-0020). Network access for agents exists
  // only as mediated tool calls through the tool gateway, which applies the EgressPolicy per request.
  if (spec.network.mode !== 'none') throw new SandboxSpecError('SANDBOX_EGRESS_UNSUPPORTED');
  return ctx;
}

/** Collects stdout/stderr up to the output limit; exceeding it terminates the sandbox. */
function collect(
  child: ChildProcess,
  limit: number,
  onOverflow: () => void,
): { out: () => string; err: () => string } {
  const bufs: { o: Buffer[]; e: Buffer[]; n: number } = { o: [], e: [], n: 0 };
  const take = (into: Buffer[]) => (chunk: Buffer) => {
    if (bufs.n >= limit) return;
    const room = limit - bufs.n;
    const part = chunk.length > room ? chunk.subarray(0, room) : chunk;
    into.push(part);
    bufs.n += part.length;
    if (chunk.length > room) onOverflow();
  };
  child.stdout?.on('data', take(bufs.o));
  child.stderr?.on('data', take(bufs.e));
  return {
    out: () => Buffer.concat(bufs.o).toString('utf8'),
    err: () => Buffer.concat(bufs.e).toString('utf8'),
  };
}

interface Supervised {
  exitCode: number;
  termination: NonNullable<SandboxResult['termination']>;
  stdout: string;
  stderr: string;
}

/** Runs the child under wall-clock / abort / output supervision; `kill` must terminate the whole sandbox. */
function supervise(
  child: ChildProcess,
  spec: SandboxSpec,
  ctx: SandboxRunContext,
  kill: () => void,
): Promise<Supervised> {
  return new Promise((resolve) => {
    let termination: Supervised['termination'] = 'exited';
    const stop = (why: Supervised['termination']) => {
      if (termination === 'exited') termination = why;
      kill();
    };
    const io = collect(child, spec.limits.outputBytes, () => stop('output_limit'));
    const timer = setTimeout(() => stop('timeout'), spec.limits.wallMs);
    const onAbort = () => stop('cancelled');
    if (ctx.signal?.aborted) onAbort();
    ctx.signal?.addEventListener('abort', onAbort, { once: true });
    child.on('error', () => {
      if (termination === 'exited') termination = 'failed_to_start';
    });
    child.on('close', (code, signal) => {
      clearTimeout(timer);
      ctx.signal?.removeEventListener('abort', onAbort);
      resolve({
        exitCode: code ?? (signal ? 128 + 9 : 1),
        termination,
        stdout: io.out(),
        stderr: io.err(),
      });
    });
  });
}

function result(s: Supervised): SandboxResult {
  return {
    exitCode: s.exitCode,
    stdout: s.stdout,
    stderr: s.stderr,
    trust: 'untrusted',
    termination: s.termination,
  };
}

// ---------------------------------------------------------------------------------------------------------------

export interface ContainerSandboxOptions {
  image?: string;
  /** docker CLI binary (argv[0]); default `docker`. */
  docker?: string;
  pidsLimit?: number;
  /**
   * Stable label of this worker host (e.g. the worker name): containers carry it so that `reapOrphans` can remove
   * sandboxes left behind by a crashed worker process on restart.
   */
  hostLabel?: string;
}

/**
 * Tier `container` (T2): one throw-away Docker container per run — no network namespace connectivity
 * (`--network none`), read-only root filesystem, unprivileged user, all capabilities dropped, `no-new-privileges`,
 * default seccomp profile, pids/memory/CPU limits, small noexec tmpfs. Only the task workspace (rw) and the runtime
 * tools directory (ro) are mounted. Cancellation/timeout kill AND remove the container (process tree included).
 * Gaps (ADR-0020): shared host kernel (no microVM), Docker daemon is trusted worker-host infrastructure.
 */
export class ContainerSandbox implements Sandbox {
  readonly kind = 'container';
  readonly #image: string;
  readonly #docker: string;
  readonly #pids: number;
  readonly #host: string;
  constructor(opts: ContainerSandboxOptions = {}) {
    this.#image = opts.image ?? DEFAULT_SANDBOX_IMAGE;
    this.#docker = opts.docker ?? 'docker';
    this.#pids = opts.pidsLimit ?? 64;
    this.#host = opts.hostLabel ?? 'default';
    if (!/^[a-z0-9][a-z0-9._-]{0,62}$/.test(this.#host))
      throw new SandboxSpecError('HOST_LABEL_INVALID');
    if (!/^[a-z0-9][a-z0-9._/-]*:[A-Za-z0-9._-]+@sha256:[0-9a-f]{64}$/.test(this.#image)) {
      throw new SandboxSpecError('IMAGE_NOT_PINNED');
    }
  }

  /** True when the docker CLI can reach a daemon and the pinned image is present locally. */
  static available(image = DEFAULT_SANDBOX_IMAGE, docker = 'docker'): boolean {
    const r = spawnSync(docker, ['image', 'inspect', '--format', '{{.Id}}', image], {
      stdio: 'ignore',
      timeout: 10_000,
    });
    return r.status === 0;
  }

  /** Removes containers of THIS worker host left behind by a crashed worker process (call at start-up). */
  async #removeAndWait(name: string): Promise<void> {
    const until = Date.now() + 20_000;
    for (;;) {
      spawnSync(this.#docker, ['rm', '--force', name], { stdio: 'ignore', timeout: 15_000 });
      const r = spawnSync(this.#docker, ['container', 'inspect', '--format', '{{.Id}}', name], {
        stdio: 'ignore',
        timeout: 15_000,
      });
      if (r.status !== 0 || Date.now() > until) return; // gone (or give up: reapOrphans + in-container kill timer)
      await new Promise((res) => setTimeout(res, 100));
    }
  }

  reapOrphans(): number {
    const ls = spawnSync(
      this.#docker,
      [
        'ps',
        '--all',
        '--quiet',
        '--filter',
        'label=jinxed.sandbox=1',
        '--filter',
        `label=jinxed.sandbox.host=${this.#host}`,
      ],
      { encoding: 'utf8', timeout: 15_000 },
    );
    const ids = (ls.stdout ?? '').split('\n').filter((l) => /^[0-9a-f]{12,64}$/.test(l.trim()));
    if (ids.length > 0)
      spawnSync(this.#docker, ['rm', '--force', ...ids], { stdio: 'ignore', timeout: 30_000 });
    return ids.length;
  }

  /** The docker argv for a run (exported for tests that assert the hardening flags). */
  argv(spec: SandboxSpec, ctx: SandboxRunContext, name: string): string[] {
    const memory = `${spec.limits.memoryMb}m`;
    const cpuSeconds = Math.max(1, Math.ceil(spec.limits.cpuMs / 1000));
    const user =
      process.getuid && process.getuid() !== 0
        ? `${process.getuid()}:${process.getgid?.() ?? process.getuid()}`
        : `${UNPRIVILEGED}:${UNPRIVILEGED}`;
    const args = [
      'run',
      '--rm',
      '--pull',
      'never',
      '--name',
      name,
      '--label',
      'jinxed.sandbox=1',
      '--label',
      `jinxed.sandbox.host=${this.#host}`,
      // tini as PID 1: signals and the in-container `timeout` work, zombies are reaped.
      '--init',
      '--network',
      'none',
      '--read-only',
      '--user',
      user,
      '--cap-drop',
      'ALL',
      '--security-opt',
      'no-new-privileges',
      '--pids-limit',
      String(this.#pids),
      '--memory',
      memory,
      '--memory-swap',
      memory,
      '--cpus',
      '1',
      '--ulimit',
      `cpu=${cpuSeconds}:${cpuSeconds}`,
      '--ulimit',
      'core=0:0',
      '--ipc',
      'none',
      '--tmpfs',
      '/tmp:rw,noexec,nosuid,nodev,size=16m',
      '--mount',
      `type=bind,src=${ctx.workspaceDir},dst=${SANDBOX_WORKSPACE}`,
      '--workdir',
      posix.join(SANDBOX_WORKSPACE, spec.cwd),
    ];
    if (ctx.toolsDir) {
      args.push('--mount', `type=bind,src=${ctx.toolsDir},dst=${SANDBOX_TOOLS},readonly`);
    }
    for (const [k, v] of Object.entries(spec.env)) args.push('--env', `${k}=${v}`);
    // In-container hard wall clock (busybox `timeout -s KILL`): the sandbox ends by itself even if the worker process
    // that supervises it is killed (crash) — no orphan keeps running past its limit.
    const wallSeconds = String(Math.ceil(spec.limits.wallMs / 1000) + 1);
    args.push('--entrypoint', 'timeout', this.#image, '-s', 'KILL', wallSeconds, ...spec.argv);
    return args;
  }

  async run(spec: SandboxSpec, ctx?: SandboxRunContext): Promise<SandboxResult> {
    const c = checkCommon(spec, ctx);
    if (/[,=]/.test(c.workspaceDir) || (c.toolsDir && /[,=]/.test(c.toolsDir))) {
      throw new SandboxSpecError('MOUNT_PATH_INVALID');
    }
    const name = `jx-sbx-${randomBytes(8).toString('hex')}`;
    const child = spawn(this.#docker, this.argv(spec, c, name), {
      stdio: ['ignore', 'pipe', 'pipe'],
      env: { PATH: process.env.PATH ?? '/usr/bin:/bin' },
      shell: false,
    });
    const kill = () => {
      // Kill + remove the container (its whole process tree), then the CLI client. Never a shell.
      spawn(this.#docker, ['rm', '--force', name], { stdio: 'ignore', shell: false }).on(
        'error',
        () => undefined,
      );
      child.kill('SIGKILL');
    };
    const s = await supervise(child, spec, c, kill);
    if (s.termination !== 'exited') {
      // Make sure the container is gone before returning. The async rm above may still be running (a concurrent rm
      // then fails with "removal already in progress"), so poll until the daemon no longer knows the container.
      await this.#removeAndWait(name);
    }
    if (s.termination === 'exited' && s.exitCode === 125) s.termination = 'failed_to_start';
    return result(s);
  }
}

// ---------------------------------------------------------------------------------------------------------------

export interface ProcessSandboxOptions {
  /** Absolute path of the node binary used for argv[0] === 'node' (default: the worker's own). */
  nodePath?: string;
}

/**
 * Tier `process` (T1): a child process in a NEW, empty network namespace (`unshare --net`, loopback only), switched to
 * the unprivileged user with `no_new_privs` and no supplementary groups (`setpriv`), with rlimits (`prlimit`: address
 * space, CPU seconds, file size, core dumps, process count) in its own process group (the whole group is killed).
 * The environment is exactly the spec's allowlist. Requires root on Linux (namespaces + uid switch); otherwise
 * `SandboxUnavailable` (fail closed).
 * Gaps (ADR-0020): NO filesystem isolation beyond Unix permissions — the agent can read world-readable host files. Tasks
 * default to `min_sandbox_tier = container`, so a process-tier worker can lease only tasks explicitly marked `process`.
 */
export class ProcessSandbox implements Sandbox {
  readonly kind = 'process';
  readonly #node: string;
  readonly #bins: { unshare: string; setpriv: string; prlimit: string; timeout: string } | null;
  constructor(opts: ProcessSandboxOptions = {}) {
    this.#node = opts.nodePath ?? process.execPath;
    const unshare = which('unshare');
    const setpriv = which('setpriv');
    const prlimit = which('prlimit');
    const timeout = which('timeout');
    this.#bins =
      unshare && setpriv && prlimit && timeout ? { unshare, setpriv, prlimit, timeout } : null;
  }

  static available(): boolean {
    if (process.platform !== 'linux' || process.getuid?.() !== 0) return false;
    const r = spawnSync('unshare', ['--net', '--', 'true'], { stdio: 'ignore', timeout: 5000 });
    return r.status === 0;
  }

  /** Maps the virtual sandbox paths onto the real ones (exact prefixes only). */
  #map(arg: string, ctx: SandboxRunContext): string {
    if (arg === SANDBOX_WORKSPACE || arg.startsWith(`${SANDBOX_WORKSPACE}/`)) {
      return ctx.workspaceDir + arg.slice(SANDBOX_WORKSPACE.length);
    }
    if (ctx.toolsDir && (arg === SANDBOX_TOOLS || arg.startsWith(`${SANDBOX_TOOLS}/`))) {
      return ctx.toolsDir + arg.slice(SANDBOX_TOOLS.length);
    }
    return arg;
  }

  argv(spec: SandboxSpec, ctx: SandboxRunContext): string[] {
    const cmd = spec.argv.map((a, i) => (i === 0 && a === 'node' ? this.#node : this.#map(a, ctx)));
    const cpuSeconds = Math.max(1, Math.ceil(spec.limits.cpuMs / 1000));
    // V8 reserves large virtual ranges: the address-space cap is the memory limit plus a fixed allowance.
    const asBytes = (spec.limits.memoryMb + 4096) * 1024 * 1024;
    const b = this.#bins;
    if (!b) throw new SandboxUnavailable('PROCESS_TIER_TOOLS_MISSING');
    return [
      '--net',
      '--',
      b.setpriv,
      `--reuid=${UNPRIVILEGED}`,
      `--regid=${UNPRIVILEGED}`,
      '--clear-groups',
      '--no-new-privs',
      '--',
      b.prlimit,
      `--as=${asBytes}`,
      `--cpu=${cpuSeconds}`,
      '--fsize=67108864',
      '--core=0',
      '--nofile=256',
      '--',
      // Hard wall clock independent of the supervising worker (survives a worker crash).
      b.timeout,
      '--signal=KILL',
      String(Math.ceil(spec.limits.wallMs / 1000) + 1),
      ...cmd,
    ];
  }

  async run(spec: SandboxSpec, ctx?: SandboxRunContext): Promise<SandboxResult> {
    const c = checkCommon(spec, ctx);
    if (process.platform !== 'linux' || process.getuid?.() !== 0) {
      throw new SandboxUnavailable('PROCESS_TIER_REQUIRES_ROOT_ON_LINUX');
    }
    const argv = this.argv(spec, c);
    const child = spawn(this.#bins!.unshare, argv, {
      cwd: posix.join(c.workspaceDir, spec.cwd),
      stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...spec.env },
      detached: true, // own process group: kill(-pid) terminates the whole tree
      shell: false,
    });
    const kill = () => {
      try {
        if (child.pid) process.kill(-child.pid, 'SIGKILL');
      } catch {
        child.kill('SIGKILL');
      }
    };
    return result(await supervise(child, spec, c, kill));
  }
}
