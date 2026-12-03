import { constants, promises as fs } from 'node:fs';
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

export class WorkspaceManager {
  constructor(readonly root: string) {
    if (!root.startsWith('/')) throw new Error('workspace root must be absolute');
  }

  async init(): Promise<void> {
    await fs.mkdir(this.root, { recursive: true, mode: 0o711 });
    await fs.chmod(this.root, 0o711); // traversable by the sandbox user, not listable
  }

  async create(attemptId: string): Promise<Workspace> {
    if (!UUID_RE.test(attemptId)) throw new Error('invalid attempt id');
    const dir = join(this.root, attemptId);
    await fs.rm(dir, { recursive: true, force: true });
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
    let outDir: string;
    try {
      outDir = await resolveInRoot(ws.dir, OUTPUT_DIR);
      const st = await fs.lstat(outDir);
      if (!st.isDirectory())
        return { files, rejected: [{ name: OUTPUT_DIR, reason: 'NOT_A_DIRECTORY' }] };
    } catch (err) {
      const reason = err instanceof PathGuardError ? err.reason : 'OUTPUT_DIR_UNAVAILABLE';
      return { files, rejected: [{ name: OUTPUT_DIR, reason }] };
    }
    const entries = (await fs.readdir(outDir)).sort();
    for (const name of entries) {
      if (files.length >= limits.maxFiles) {
        rejected.push({ name: safeName(name), reason: 'TOO_MANY_FILES' });
        continue;
      }
      if (!OUTPUT_NAME_RE.test(name)) {
        rejected.push({ name: safeName(name), reason: 'INVALID_NAME' });
        continue;
      }
      const rel = `${OUTPUT_DIR}/${name}`;
      try {
        const lst = await fs.lstat(join(outDir, name));
        if (lst.isSymbolicLink()) throw new PathGuardError('SYMLINK_REFUSED');
        if (!lst.isFile()) throw new PathGuardError('NOT_A_REGULAR_FILE');
        if (lst.size > limits.maxBytes) throw new PathGuardError('TOO_LARGE');
        // Re-resolve through the guard and open without following a link swapped in after the lstat.
        const p = await resolveInRoot(ws.dir, rel);
        const fh = await fs.open(p, constants.O_RDONLY | constants.O_NOFOLLOW);
        try {
          const st = await fh.stat();
          if (!st.isFile() || st.nlink > 1) throw new PathGuardError('NOT_A_REGULAR_FILE');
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
  }

  async remove(ws: Workspace): Promise<void> {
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
