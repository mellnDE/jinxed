import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { randomBytes, randomInt } from 'node:crypto';
import { promises as fsp, readdirSync, readFileSync, readlinkSync } from 'node:fs';
import { hostname } from 'node:os';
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
   * Informational grouping label (e.g. the operator's worker name). It is NOT an identity: reaping never trusts it
   * alone (see `reapOrphans`). Tests filter their containers by it.
   */
  group?: string;
  /** Largest single file a sandboxed process may write (`--ulimit fsize`, bytes). Default 64 MiB. */
  maxFileBytes?: number;
}

// ---------------------------------------------------------------------------------------------------------------
// Process-instance identity (ADR-0020 §orphan reaping, review round 1 MINOR 7). A worker PROCESS is identified by
// boot id + pid namespace + pid + process start time: pids are reused, start times within one boot are not. Only an
// instance on the SAME kernel boot, the SAME pid namespace and the SAME host name can be proven dead; anything else
// is treated as alive (fail closed: never remove containers of an instance we cannot see).

const BOOT_ID_RE = /^[0-9a-f-]{36}$/;

function readBootId(): string | null {
  try {
    const b = readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim();
    return BOOT_ID_RE.test(b) ? b : null;
  } catch {
    return null;
  }
}

function readPidNs(): string | null {
  try {
    const m = /^pid:\[(\d+)\]$/.exec(readlinkSync('/proc/self/ns/pid'));
    return m ? m[1]! : null;
  } catch {
    return null;
  }
}

/** Reads /proc/<pid>/stat (injectable for tests). */
export type ProcStatReader = (pid: number) => string;
const readProcStat: ProcStatReader = (pid) => readFileSync(`/proc/${pid}/stat`, 'utf8');

/**
 * Field 22 (starttime, clock ticks since boot) of /proc/<pid>/stat. `'gone'` ONLY when the process does not exist
 * (ENOENT/ESRCH); any other failure (EACCES under `hidepid`, EPERM, I/O, unparsable content) is `'unknown'`.
 */
export function processStartTime(
  pid: number,
  read: ProcStatReader = readProcStat,
): string | 'gone' | 'unknown' {
  let stat: string;
  try {
    stat = read(pid);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    return code === 'ENOENT' || code === 'ESRCH' ? 'gone' : 'unknown';
  }
  // comm (field 2) may contain spaces/parens: split after the LAST ')'.
  const rest = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
  const v = rest[19]; // fields 3.. → index 0 is field 3, so field 22 is index 19
  return v && /^\d+$/.test(v) ? v : 'unknown';
}

const OWNER_RE = /^([0-9a-f-]{36})\.(\d+)\.(\d+)\.(\d+)\.([a-z0-9][a-z0-9.-]{0,62})$/;

/** Owner label of the current process: `<boot_id>.<pidns>.<pid>.<starttime>.<hostname>`, or null if unprovable. */
export function currentOwner(pid = process.pid): string | null {
  const boot = readBootId();
  const ns = readPidNs();
  const start = processStartTime(pid);
  const host = hostname().toLowerCase();
  if (
    !boot ||
    !ns ||
    start === 'gone' ||
    start === 'unknown' ||
    !/^[a-z0-9][a-z0-9.-]{0,62}$/.test(host)
  )
    return null;
  return `${boot}.${ns}.${pid}.${start}.${host}`;
}

/**
 * Liveness of the worker process named by an owner label: 'dead' ONLY when it provably ran on this boot / pid
 * namespace / host and its pid is gone or now belongs to a different process; otherwise 'alive' or 'unknown'.
 */
export function ownerLiveness(
  owner: string,
  read: ProcStatReader = readProcStat,
): 'alive' | 'dead' | 'unknown' {
  const m = OWNER_RE.exec(owner);
  if (!m) return 'unknown';
  const [, boot, ns, pid, start, host] = m;
  if (boot !== readBootId() || ns !== readPidNs() || host !== hostname().toLowerCase())
    return 'unknown';
  // Review round 2 (MINOR 3): only "no such process" or a different start time proves death; an unreadable stat
  // (EACCES with hidepid, EPERM, …) is unknown → never reaped.
  const now = processStartTime(Number(pid), read);
  if (now === 'unknown') return 'unknown';
  if (now === 'gone') return 'dead';
  return now === start ? 'alive' : 'dead';
}

const WORKER_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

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
  readonly #group: string;
  readonly #maxFileBytes: number;
  /** Unique per sandbox object (one per worker process): 128 random bits. */
  readonly instanceId = randomBytes(16).toString('hex');
  #owner: string | null = currentOwner();
  #workerId: string | null = null;
  constructor(opts: ContainerSandboxOptions = {}) {
    this.#image = opts.image ?? DEFAULT_SANDBOX_IMAGE;
    this.#docker = opts.docker ?? 'docker';
    this.#pids = opts.pidsLimit ?? 64;
    this.#group = opts.group ?? 'default';
    this.#maxFileBytes = opts.maxFileBytes ?? 64 * 1024 * 1024;
    if (!/^[a-z0-9][a-z0-9._-]{0,62}$/.test(this.#group))
      throw new SandboxSpecError('GROUP_LABEL_INVALID');
    if (!Number.isInteger(this.#maxFileBytes) || this.#maxFileBytes < 4096)
      throw new SandboxSpecError('MAX_FILE_BYTES_INVALID');
    if (!/^[a-z0-9][a-z0-9._/-]*:[A-Za-z0-9._-]+@sha256:[0-9a-f]{64}$/.test(this.#image)) {
      throw new SandboxSpecError('IMAGE_NOT_PINNED');
    }
  }

  /** True when the docker CLI can reach a daemon (no image requirement). */
  static runtimeAvailable(docker = 'docker'): boolean {
    const r = spawnSync(docker, ['version', '--format', '{{.Server.Version}}'], {
      stdio: 'ignore',
      timeout: 10_000,
    });
    return r.status === 0;
  }

  /** True when the docker CLI can reach a daemon and the pinned image is present locally. */
  static available(image = DEFAULT_SANDBOX_IMAGE, docker = 'docker'): boolean {
    const r = spawnSync(docker, ['image', 'inspect', '--format', '{{.Id}}', image], {
      stdio: 'ignore',
      timeout: 10_000,
    });
    return r.status === 0;
  }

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

  /** Binds the sandbox to the enrolled worker id (labels every container; required before `run`). */
  bind(workerId: string): void {
    if (!WORKER_ID_RE.test(workerId)) throw new SandboxSpecError('WORKER_ID_INVALID');
    if (this.#workerId && this.#workerId !== workerId) throw new SandboxSpecError('ALREADY_BOUND');
    this.#workerId = workerId;
  }

  /** The labels a container of this instance carries (exported for tests). */
  labels(): Record<string, string> {
    return {
      'jinxed.sandbox': '1',
      'jinxed.sandbox.worker': this.#workerId ?? 'unbound',
      'jinxed.sandbox.instance': this.instanceId,
      'jinxed.sandbox.owner': this.#owner ?? 'unknown',
      'jinxed.sandbox.group': this.#group,
    };
  }

  /**
   * Removes sandbox containers left behind by a DEAD worker process (call after `bind`, before taking work).
   * A container is removed only when ALL hold: it is a jinxed sandbox of this group or of this worker id, it is not
   * this instance's own, and its owner process is provably dead (same boot, pid namespace and host; pid gone or
   * reused — `ownerLiveness`). Containers of any live or unverifiable instance are never touched. Group scope is
   * needed because a restarted worker process re-enrolls with a NEW worker id (ADR-0020).
   */
  reapOrphans(): number {
    const seen = new Set<string>();
    const ids: string[] = [];
    const filters = [`label=jinxed.sandbox.group=${this.#group}`];
    if (this.#workerId) filters.push(`label=jinxed.sandbox.worker=${this.#workerId}`);
    for (const f of filters) {
      const ls = spawnSync(
        this.#docker,
        [
          'ps',
          '--all',
          '--quiet',
          '--no-trunc',
          '--filter',
          'label=jinxed.sandbox=1',
          '--filter',
          f,
        ],
        { encoding: 'utf8', timeout: 15_000 },
      );
      for (const l of (ls.stdout ?? '').split('\n')) {
        const id = l.trim();
        if (/^[0-9a-f]{12,64}$/.test(id) && !seen.has(id)) {
          seen.add(id);
          ids.push(id);
        }
      }
    }
    if (ids.length === 0) return 0;
    const insp = spawnSync(
      this.#docker,
      ['container', 'inspect', '--format', '{{.Id}} {{json .Config.Labels}}', ...ids],
      { encoding: 'utf8', timeout: 15_000 },
    );
    const dead: string[] = [];
    for (const line of (insp.stdout ?? '').split('\n')) {
      const sp = line.indexOf(' ');
      if (sp < 0) continue;
      const id = line.slice(0, sp);
      let labels: Record<string, string>;
      try {
        labels = JSON.parse(line.slice(sp + 1)) as Record<string, string>;
      } catch {
        continue;
      }
      if (!labels || labels['jinxed.sandbox'] !== '1') continue;
      if (labels['jinxed.sandbox.instance'] === this.instanceId) continue;
      if (ownerLiveness(labels['jinxed.sandbox.owner'] ?? '') !== 'dead') continue;
      dead.push(id);
    }
    if (dead.length > 0)
      spawnSync(this.#docker, ['rm', '--force', ...dead], { stdio: 'ignore', timeout: 30_000 });
    return dead.length;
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
      ...Object.entries(this.labels()).flatMap(([k, v]) => ['--label', `${k}=${v}`]),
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
      // Bounds every single file written (workspace included); the workspace as a whole is a size-limited tmpfs
      // mounted by the WorkspaceManager (ADR-0020 §workspace limits).
      '--ulimit',
      `fsize=${this.#maxFileBytes}:${this.#maxFileBytes}`,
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
    // Unbound containers could not be attributed to a worker for reaping: refuse (fail closed).
    if (!this.#workerId) throw new SandboxSpecError('SANDBOX_NOT_BOUND');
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
  /** Per-run uids are drawn from [uidBase, uidBase + uidCount). Default 600000 / 65536 (no real accounts there). */
  uidBase?: number;
  uidCount?: number;
  /** RLIMIT_NPROC of the run's uid (per uid, so per run). Default 64. */
  nproc?: number;
}

/**
 * Tier `process` (T1): a child process in a NEW, empty network namespace (`unshare --net`, loopback only), switched to
 * a FRESH PER-RUN uid (random, from a reserved range) with `no_new_privs` and no supplementary groups (`setpriv`), with
 * rlimits (`prlimit`: address space, CPU seconds, file size, core dumps, open files, process count) in its own process
 * group. Termination kills the process group AND every process of the run's uid (`kill -KILL -1` executed as that uid),
 * so children that escaped the group with `setsid` die too. The environment is exactly the spec's allowlist. Requires
 * root on Linux (namespaces + uid switch); otherwise `SandboxUnavailable` (fail closed).
 * Gaps (ADR-0020): NO filesystem isolation beyond Unix permissions — the agent can read world-readable host files; no
 * cgroup memory accounting (address-space rlimit only). Tasks default to `min_sandbox_tier = container`, so a
 * process-tier worker can lease only tasks explicitly marked `process`.
 */
export class ProcessSandbox implements Sandbox {
  readonly kind = 'process';
  readonly #node: string;
  readonly #uidBase: number;
  readonly #uidCount: number;
  readonly #nproc: number;
  readonly #bins: {
    unshare: string;
    setpriv: string;
    prlimit: string;
    timeout: string;
    kill: string;
  } | null;
  constructor(opts: ProcessSandboxOptions = {}) {
    this.#node = opts.nodePath ?? process.execPath;
    this.#uidBase = opts.uidBase ?? 600_000;
    this.#uidCount = opts.uidCount ?? 65_536;
    this.#nproc = opts.nproc ?? 64;
    if (
      !Number.isInteger(this.#uidBase) ||
      !Number.isInteger(this.#uidCount) ||
      this.#uidBase < 100_000 ||
      this.#uidCount < 1 ||
      this.#uidBase + this.#uidCount > 2 ** 31 ||
      !Number.isInteger(this.#nproc) ||
      this.#nproc < 4
    ) {
      throw new SandboxSpecError('PROCESS_TIER_OPTIONS_INVALID');
    }
    const unshare = which('unshare');
    const setpriv = which('setpriv');
    const prlimit = which('prlimit');
    const timeout = which('timeout');
    const kill = ['/usr/bin/kill', '/bin/kill'].find(
      (k) => spawnSync(k, ['-l'], { stdio: 'ignore', timeout: 5000 }).status === 0,
    );
    this.#bins =
      unshare && setpriv && prlimit && timeout && kill
        ? { unshare, setpriv, prlimit, timeout, kill }
        : null;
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

  /** A fresh uid for one run (random within the reserved range). */
  pickUid(): number {
    return this.#uidBase + randomInt(this.#uidCount);
  }

  argv(spec: SandboxSpec, ctx: SandboxRunContext, uid: number = this.pickUid()): string[] {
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
      `--reuid=${uid}`,
      `--regid=${uid}`,
      '--clear-groups',
      '--no-new-privs',
      '--',
      b.prlimit,
      `--as=${asBytes}`,
      `--cpu=${cpuSeconds}`,
      '--fsize=67108864',
      '--core=0',
      '--nofile=256',
      `--nproc=${this.#nproc}`,
      '--',
      // Hard wall clock independent of the supervising worker (survives a worker crash).
      b.timeout,
      '--signal=KILL',
      String(Math.ceil(spec.limits.wallMs / 1000) + 1),
      ...cmd,
    ];
  }

  /** SIGKILLs every process of `uid` (kill(-1) as that uid: atomic w.r.t. fork), twice for good measure. */
  killUid(uid: number): void {
    const b = this.#bins;
    if (!b) return;
    for (let i = 0; i < 2; i++) {
      spawnSync(
        b.setpriv,
        [`--reuid=${uid}`, `--regid=${uid}`, '--clear-groups', '--', b.kill, '-9', '-1'],
        { stdio: 'ignore', timeout: 5000, env: {} },
      );
    }
  }

  async run(spec: SandboxSpec, ctx?: SandboxRunContext): Promise<SandboxResult> {
    const c = checkCommon(spec, ctx);
    if (process.platform !== 'linux' || process.getuid?.() !== 0) {
      throw new SandboxUnavailable('PROCESS_TIER_REQUIRES_ROOT_ON_LINUX');
    }
    const uid = this.pickUid();
    // The run's uid owns its workspace (and nothing else on the host).
    await chownTree(c.workspaceDir, uid);
    const argv = this.argv(spec, c, uid);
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
      this.killUid(uid); // setsid escapees
    };
    const s = await supervise(child, spec, c, kill);
    // Always: nothing of this run may outlive it (background / setsid children included).
    this.killUid(uid);
    return result(s);
  }
}

/** lchown of a directory tree (never follows symlinks; stays on the tree's device). */
async function chownTree(dir: string, uid: number): Promise<void> {
  const root = await fsp.lstat(dir);
  const walk = async (p: string): Promise<void> => {
    const st = await fsp.lstat(p);
    if (st.dev !== root.dev) return;
    await fsp.lchown(p, uid, uid);
    if (st.isDirectory()) {
      for (const n of await fsp.readdir(p)) await walk(posix.join(p, n));
    }
  };
  await walk(dir);
}

/** Pids of all LIVE processes (zombies excluded: already dead, awaiting reaping) whose real uid is `uid`. */
export function pidsOfUid(uid: number): number[] {
  const out: number[] = [];
  for (const d of readdirSync('/proc')) {
    if (!/^\d+$/.test(d)) continue;
    try {
      const status = readFileSync(`/proc/${d}/status`, 'utf8');
      const m = /^Uid:\s+(\d+)/m.exec(status);
      const zombie = /^State:\s+[ZX]/m.test(status);
      if (m && Number(m[1]) === uid && !zombie) out.push(Number(d));
    } catch {
      // gone
    }
  }
  return out;
}
