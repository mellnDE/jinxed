import { spawnSync } from 'node:child_process';
import { accessSync, constants, promises as fs, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { PathGuardError, resolveInRoot, validateRelativePath } from './path-guard';

/**
 * Per-task workspaces (WP-05, spec §9). Every attempt gets a fresh directory below the worker's workspace root, named
 * by the attempt id (never by agent input), owned by the unprivileged sandbox user and removed after the attempt.
 * Results leave the workspace only through `collectOutputs`, which applies the path guard to every entry: symlinks,
 * devices, FIFOs, oversized files and names outside the strict pattern are refused (and reported) — the host never
 * follows a link the agent planted.
 */
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const OUTPUT_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/;
const UNPRIVILEGED = 65534;

export const OUTPUT_DIR = 'out';

export interface Workspace {
  attemptId: string;
  dir: string;
}

export interface CollectedOutput {
  name: string;
  bytes: Buffer;
}

export interface OutputRejection {
  name: string;
  reason: string;
}

export interface WorkspaceManagerOptions {
  /**
   * Size limit of every workspace in bytes. When set, each workspace is its own size-limited tmpfs mount
   * (`size=`, nosuid, nodev, noexec), so an agent cannot fill the host disk (ADR-0020 §workspace limits). Requires
   * root on Linux; mounting failures refuse the attempt (fail closed). Unset only in unit tests.
   */
  quotaBytes?: number;
}

const MOUNT_BIN = ['/usr/bin/mount', '/bin/mount'];
const UMOUNT_BIN = ['/usr/bin/umount', '/bin/umount'];
const firstBin = (c: string[]) =>
  c.find((b) => {
    try {
      accessSync(b, constants.X_OK);
      return true;
    } catch {
      return false;
    }
  });

/** Mount points at or below `dir` (from /proc/self/mountinfo), deepest first. */
function mountsBelow(dir: string): string[] {
  try {
    return readFileSync('/proc/self/mountinfo', 'utf8')
      .split('\n')
      .map((l) => l.split(' ')[4] ?? '')
      .map((m) => m.replace(/\\040/g, ' '))
      .filter((m) => m === dir || m.startsWith(`${dir}/`))
      .sort((x, y) => y.length - x.length);
  } catch {
    return [];
  }
}

export class WorkspaceManager {
  readonly #quota: number | null;
  constructor(
    readonly root: string,
    opts: WorkspaceManagerOptions = {},
  ) {
    if (!root.startsWith('/')) throw new Error('workspace root must be absolute');
    this.#quota = opts.quotaBytes ?? null;
    if (this.#quota !== null && (!Number.isInteger(this.#quota) || this.#quota < 1024 * 1024)) {
      throw new Error('workspace quota must be an integer >= 1 MiB');
    }
  }

  get quotaBytes(): number | null {
    return this.#quota;
  }

  async init(): Promise<void> {
    await fs.mkdir(this.root, { recursive: true, mode: 0o711 });
    await fs.chmod(this.root, 0o711); // traversable by the sandbox user, not listable
    // Stale workspace mounts of a crashed worker process.
    for (const m of mountsBelow(this.root)) if (m !== this.root) this.#umount(m);
  }

  #umount(dir: string): void {
    const bin = firstBin(UMOUNT_BIN);
    if (!bin) return;
    if (spawnSync(bin, [dir], { stdio: 'ignore', timeout: 10_000 }).status !== 0) {
      spawnSync(bin, ['--lazy', dir], { stdio: 'ignore', timeout: 10_000 });
    }
  }

  async create(attemptId: string): Promise<Workspace> {
    if (!UUID_RE.test(attemptId)) throw new Error('invalid attempt id');
    const dir = join(this.root, attemptId);
    for (const m of mountsBelow(dir)) this.#umount(m);
    await fs.rm(dir, { recursive: true, force: true });
    await fs.mkdir(dir, { mode: 0o700 });
    if (this.#quota !== null) {
      const bin = firstBin(MOUNT_BIN);
      const uid = process.getuid?.() === 0 ? UNPRIVILEGED : (process.getuid?.() ?? UNPRIVILEGED);
      const r = bin
        ? spawnSync(
            bin,
            [
              '-t',
              'tmpfs',
              '-o',
              `size=${this.#quota},nr_inodes=4096,mode=0700,uid=${uid},gid=${uid},nosuid,nodev,noexec`,
              'jinxed-ws',
              dir,
            ],
            { stdio: 'ignore', timeout: 10_000, env: {} },
          )
        : null;
      if (!r || r.status !== 0) {
        await fs.rm(dir, { recursive: true, force: true });
        throw new Error('WORKSPACE_QUOTA_UNAVAILABLE');
      }
    }
    await fs.mkdir(join(dir, OUTPUT_DIR), { recursive: true, mode: 0o700 });
    if (process.getuid?.() === 0) {
      await fs.chown(dir, UNPRIVILEGED, UNPRIVILEGED);
      await fs.chown(join(dir, OUTPUT_DIR), UNPRIVILEGED, UNPRIVILEGED);
    }
    await fs.chmod(dir, 0o700);
    return { attemptId, dir };
  }

  /** Writes a runtime-provided input file (e.g. the task description) into the workspace (path-guarded). */
  async writeInput(ws: Workspace, relative: string, content: string): Promise<void> {
    await writeWorkspaceFile(ws, relative, content);
  }

  /**
   * Reads the regular files directly inside `out/` (no recursion). Anything else is rejected with a reason code.
   * Limits: `maxFiles` entries and `maxBytes` per file.
   */
  async collectOutputs(
    ws: Workspace,
    limits: { maxFiles: number; maxBytes: number },
  ): Promise<{ files: CollectedOutput[]; rejected: OutputRejection[] }> {
    const files: CollectedOutput[] = [];
    const rejected: OutputRejection[] = [];
    // TOCTOU-safe walk (review round 1 MINOR 9): the workspace and `out/` are opened ONCE with
    // O_DIRECTORY|O_NOFOLLOW and every later lookup goes through the open directory descriptor
    // (`/proc/self/fd/<fd>/<name>` = openat(fd, name)), so renaming/replacing a path component with a symlink after
    // the check cannot redirect a read. Device + inode of each opened object are verified against the workspace.
    const dirFlags = constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW;
    let wsFh: fs.FileHandle | null = null;
    let outFh: fs.FileHandle | null = null;
    try {
      try {
        wsFh = await fs.open(ws.dir, dirFlags);
      } catch {
        return { files, rejected: [{ name: OUTPUT_DIR, reason: 'OUTPUT_DIR_UNAVAILABLE' }] };
      }
      const wsSt = await wsFh.stat();
      try {
        outFh = await fs.open(`/proc/self/fd/${wsFh.fd}/${OUTPUT_DIR}`, dirFlags);
      } catch {
        // Classify (diagnostics only; nothing was opened): a symlink, something else, or missing.
        const l = await fs.lstat(`/proc/self/fd/${wsFh.fd}/${OUTPUT_DIR}`).catch(() => null);
        const reason = !l
          ? 'OUTPUT_DIR_UNAVAILABLE'
          : l.isSymbolicLink()
            ? 'SYMLINK_REFUSED'
            : 'NOT_A_DIRECTORY';
        return { files, rejected: [{ name: OUTPUT_DIR, reason }] };
      }
      const outSt = await outFh.stat();
      if (outSt.dev !== wsSt.dev) {
        return { files, rejected: [{ name: OUTPUT_DIR, reason: 'CROSS_DEVICE' }] };
      }
      const outPath = `/proc/self/fd/${outFh.fd}`;
      const entries = (await fs.readdir(outPath)).sort();
      for (const name of entries) {
        if (files.length >= limits.maxFiles) {
          rejected.push({ name: safeName(name), reason: 'TOO_MANY_FILES' });
          continue;
        }
        if (!OUTPUT_NAME_RE.test(name)) {
          rejected.push({ name: safeName(name), reason: 'INVALID_NAME' });
          continue;
        }
        try {
          const lst = await fs.lstat(`${outPath}/${name}`);
          if (lst.isSymbolicLink()) throw new PathGuardError('SYMLINK_REFUSED');
          if (!lst.isFile()) throw new PathGuardError('NOT_A_REGULAR_FILE');
          if (lst.size > limits.maxBytes) throw new PathGuardError('TOO_LARGE');
          // O_NONBLOCK: a FIFO swapped in after the lstat cannot block the worker.
          const fh = await fs.open(
            `${outPath}/${name}`,
            constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
          );
          try {
            const st = await fh.stat();
            if (!st.isFile() || st.nlink > 1) throw new PathGuardError('NOT_A_REGULAR_FILE');
            if (st.dev !== wsSt.dev || st.ino !== lst.ino) throw new PathGuardError('REPLACED');
            if (st.size > limits.maxBytes) throw new PathGuardError('TOO_LARGE');
            const bytes = await fh.readFile();
            if (bytes.length > limits.maxBytes) throw new PathGuardError('TOO_LARGE');
            files.push({ name, bytes });
          } finally {
            await fh.close();
          }
        } catch (err) {
          const reason =
            err instanceof PathGuardError
              ? err.reason
              : (err as NodeJS.ErrnoException).code === 'ELOOP'
                ? 'SYMLINK_REFUSED'
                : 'READ_FAILED';
          rejected.push({ name, reason });
        }
      }
      return { files, rejected };
    } finally {
      await outFh?.close();
      await wsFh?.close();
    }
  }

  async remove(ws: Workspace): Promise<void> {
    for (const m of mountsBelow(ws.dir)) this.#umount(m);
    await fs.rm(ws.dir, { recursive: true, force: true });
  }
}
/** Path-guarded write of a runtime-provided file into a workspace (no symlink following, sandbox-user owned). */
export async function writeWorkspaceFile(
  ws: Workspace,
  relative: string,
  content: string,
): Promise<void> {
  const p = await resolveInRoot(ws.dir, validateRelativePath(relative));
  const fh = await fs.open(
    p,
    constants.O_WRONLY | constants.O_CREAT | constants.O_TRUNC | constants.O_NOFOLLOW,
    0o644,
  );
  try {
    await fh.writeFile(content, 'utf8');
  } finally {
    await fh.close();
  }
  if (process.getuid?.() === 0) await fs.chown(p, UNPRIVILEGED, UNPRIVILEGED);
}

const safeName = (n: string) => n.replace(/[^A-Za-z0-9._-]/g, '_').slice(0, 100) || '_';

/**
 * The ONLY environment a sandboxed agent gets: a fixed minimal base plus validated extras. The worker's own
 * environment (gateway URL, session material, anything inherited) is never passed through.
 */
export function sandboxEnv(extra: Record<string, string> = {}): Record<string, string> {
  const base: Record<string, string> = {
    HOME: '/tmp',
    PATH: '/usr/local/bin:/usr/bin:/bin',
    LANG: 'C.UTF-8',
    TZ: 'UTC',
    NODE_ENV: 'production',
  };
  for (const [k, v] of Object.entries(extra)) {
    if (!/^JINXED_AGENT_[A-Z0-9_]{1,40}$/.test(k)) throw new Error(`env name not allowed: ${k}`);
    base[k] = v;
  }
  return base;
}
