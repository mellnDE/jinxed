import { randomBytes } from 'node:crypto';
import { constants, promises as fs } from 'node:fs';
import { isAbsolute, join, posix, sep } from 'node:path';

/**
 * Path guard for workspace access (spec §9, ADR-0006). Untrusted relative paths (from agents, tools, repository
 * content) are resolved strictly inside a root:
 *  - syntactic rejection: empty/oversized, NUL, backslashes, absolute POSIX paths, Windows drive letters (`C:`), UNC
 *    (`\\server`), `..` segments, `~` home expansion;
 *  - filesystem check: every existing component is resolved with realpath, so a symlink that points outside the root
 *    (directly or via a parent directory) is rejected; for not-yet-existing targets the deepest existing parent must
 *    be inside the root;
 *  - `openInRoot` opens with O_NOFOLLOW so the final component cannot be swapped for a symlink after the check.
 */
export class PathGuardError extends Error {
  override name = 'PathGuardError';
  constructor(readonly reason: string) {
    super(`path rejected: ${reason}`);
  }
}

const MAX_PATH = 4096;

/** Pure syntactic validation; returns the normalized POSIX relative path. */
export function validateRelativePath(input: unknown): string {
  if (typeof input !== 'string' || input.length === 0) throw new PathGuardError('EMPTY');
  if (input.length > MAX_PATH) throw new PathGuardError('TOO_LONG');
  if (input.includes('\0')) throw new PathGuardError('NUL_BYTE');
  if (input.includes('\\')) throw new PathGuardError('BACKSLASH');
  if (/^[A-Za-z]:/.test(input)) throw new PathGuardError('WINDOWS_DRIVE');
  if (input.startsWith('/') || isAbsolute(input)) throw new PathGuardError('ABSOLUTE');
  if (input === '~' || input.startsWith('~/')) throw new PathGuardError('HOME_EXPANSION');
  const segments = input.split('/');
  if (segments.some((s) => s === '..')) throw new PathGuardError('TRAVERSAL');
  const norm = posix.normalize(input);
  if (norm === '..' || norm.startsWith('../') || posix.isAbsolute(norm)) {
    throw new PathGuardError('TRAVERSAL');
  }
  return norm === '.' ? '' : norm.replace(/\/+$/, '');
}

const inside = (realRoot: string, p: string) => p === realRoot || p.startsWith(realRoot + sep);

/**
 * Resolves `relative` inside `root` and returns the real absolute path. Throws PathGuardError when the path (or any
 * symlink on the way) leaves the root.
 */
export async function resolveInRoot(root: string, relative: unknown): Promise<string> {
  const rel = validateRelativePath(relative);
  const realRoot = await fs.realpath(root);
  let current = realRoot;
  const parts = rel === '' ? [] : rel.split('/');
  for (let i = 0; i < parts.length; i++) {
    const next = join(current, parts[i]!);
    let st;
    try {
      st = await fs.lstat(next);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
        // Not existing yet: the rest is created below `current`, which is verified to be inside the root.
        return join(current, ...parts.slice(i));
      }
      throw err;
    }
    if (st.isSymbolicLink()) {
      let target: string;
      try {
        target = await fs.realpath(next);
      } catch {
        throw new PathGuardError('DANGLING_SYMLINK');
      }
      if (!inside(realRoot, target)) throw new PathGuardError('SYMLINK_ESCAPE');
      current = target;
    } else {
      current = next;
    }
    if (!inside(realRoot, current)) throw new PathGuardError('ESCAPE');
  }
  return current;
}

/** Opens a file inside the root for reading without following a symlink in the final component. */
export async function openInRoot(root: string, relative: unknown) {
  const p = await resolveInRoot(root, relative);
  try {
    return await fs.open(p, constants.O_RDONLY | constants.O_NOFOLLOW);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ELOOP') throw new PathGuardError('SYMLINK_ESCAPE');
    throw err;
  }
}

const DIR_FLAGS = constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW;

function guardCode(err: unknown): PathGuardError {
  const code = (err as NodeJS.ErrnoException).code;
  if (code === 'ELOOP') return new PathGuardError('SYMLINK_REFUSED');
  if (code === 'ENOTDIR') return new PathGuardError('NOT_A_DIRECTORY');
  if (code === 'ENOENT') return new PathGuardError('MISSING');
  return new PathGuardError('IO_ERROR');
}

/** O_DIRECTORY|O_NOFOLLOW on a symlink fails with ENOTDIR (or ELOOP): name the symlink case explicitly. */
async function classify(p: string, err: unknown): Promise<PathGuardError> {
  const code = (err as NodeJS.ErrnoException).code;
  if (code === 'ENOTDIR' || code === 'ELOOP') {
    const l = await fs.lstat(p).catch(() => null);
    if (l?.isSymbolicLink()) return new PathGuardError('SYMLINK_REFUSED');
  }
  return guardCode(err);
}

/**
 * Opens the directory `relative` below `root` component by component, openat-style (`/proc/self/fd/<fd>/<name>`
 * with O_DIRECTORY|O_NOFOLLOW): no component may be a symlink (refused, never followed — also not an in-root one)
 * and every component must be on the root's device. With `create`, missing components are created (mode 0700).
 * The returned handle pins the directory: a later rename/symlink swap of a path component cannot redirect use of it.
 * The caller closes it.
 */
export async function openDirInRoot(
  root: string,
  relative: string,
  opts: { create?: boolean; mode?: number } = {},
): Promise<{ fh: fs.FileHandle; dev: number }> {
  const rel = relative === '' ? '' : validateRelativePath(relative);
  let cur: fs.FileHandle;
  try {
    cur = await fs.open(root, DIR_FLAGS);
  } catch (err) {
    throw await classify(root, err);
  }
  try {
    const dev = (await cur.stat()).dev;
    for (const part of rel === '' ? [] : rel.split('/')) {
      const p = `/proc/self/fd/${cur.fd}/${part}`;
      let next: fs.FileHandle;
      try {
        next = await fs.open(p, DIR_FLAGS);
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== 'ENOENT' || !opts.create) {
          throw await classify(p, err);
        }
        try {
          // mkdir never follows a symlink in the final component (EEXIST instead)
          await fs.mkdir(p, { mode: opts.mode ?? 0o700 });
        } catch (e) {
          if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw guardCode(e);
        }
        try {
          next = await fs.open(p, DIR_FLAGS);
        } catch (e) {
          throw await classify(p, e);
        }
      }
      await cur.close();
      cur = next;
      if ((await cur.stat()).dev !== dev) throw new PathGuardError('CROSS_DEVICE');
    }
    return { fh: cur, dev };
  } catch (err) {
    await cur.close().catch(() => undefined);
    throw err instanceof PathGuardError ? err : guardCode(err);
  }
}

/**
 * Symlink-safe write of a RUNTIME-provided file into an agent-writable tree (WP-06 review round 1, MAJOR 2).
 *
 * - The parent directory is reached with `openDirInRoot` (no symlinked component, same device; created with
 *   `mkdirs`), and pinned by its descriptor.
 * - An existing target that is not a regular file (symlink, directory, FIFO, …) is refused.
 * - The content goes to a fresh temp file created with O_CREAT|O_EXCL|O_NOFOLLOW in the pinned directory, which is
 *   then renamed over the target. rename(2) replaces a directory ENTRY and never writes through a symlink or a hard
 *   link, so a link planted at the target after the check cannot redirect the write.
 */
export async function writeFileInRoot(
  root: string,
  relative: string,
  data: string | Buffer,
  opts: { mode?: number; mkdirs?: boolean; owner?: { uid: number; gid: number } } = {},
): Promise<void> {
  const rel = validateRelativePath(relative);
  if (rel === '') throw new PathGuardError('EMPTY');
  const name = posix.basename(rel);
  const dirRel = posix.dirname(rel) === '.' ? '' : posix.dirname(rel);
  const { fh: dir } = await openDirInRoot(root, dirRel, { create: opts.mkdirs ?? false });
  const base = `/proc/self/fd/${dir.fd}`;
  const tmp = `.jinxed-write-${randomBytes(12).toString('hex')}.tmp`;
  let created = false;
  try {
    const existing = await fs.lstat(`${base}/${name}`).catch((e: NodeJS.ErrnoException) => {
      if (e.code === 'ENOENT') return null;
      throw guardCode(e);
    });
    if (existing && existing.isSymbolicLink()) throw new PathGuardError('SYMLINK_REFUSED');
    if (existing && !existing.isFile()) throw new PathGuardError('NOT_A_REGULAR_FILE');
    const mode = opts.mode ?? 0o644;
    const fh = await fs.open(
      `${base}/${tmp}`,
      constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW,
      mode,
    );
    created = true;
    try {
      await fh.writeFile(data);
      await fh.chmod(mode);
      if (opts.owner) await fh.chown(opts.owner.uid, opts.owner.gid);
    } finally {
      await fh.close();
    }
    try {
      await fs.rename(`${base}/${tmp}`, `${base}/${name}`);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      throw new PathGuardError(
        code === 'EISDIR' || code === 'ENOTEMPTY' ? 'NOT_A_REGULAR_FILE' : 'IO_ERROR',
      );
    }
    created = false;
  } finally {
    if (created) await fs.unlink(`${base}/${tmp}`).catch(() => undefined);
    await dir.close();
  }
}
