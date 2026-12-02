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
