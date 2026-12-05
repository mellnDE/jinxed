/**
 * Repository path and branch name rules (spec §8.1 path traversal, §10.1 allowed branches / path rules, ADR-0024).
 * Everything coming from a repository, a worker or a provider is untrusted: paths are validated before they are
 * materialised, pushed or matched against protected-path rules.
 */
// eslint-disable-next-line no-control-regex -- the point is to detect control characters in untrusted paths
const CONTROL = /[\u0000-\u001f\u007f]/;

export const MAX_PATH_LENGTH = 1024;

/** A canonical, relative, '/'-separated repository path without traversal or `.git` components. */
export function isSafeRepoPath(p: unknown): p is string {
  if (typeof p !== 'string' || p.length < 1 || p.length > MAX_PATH_LENGTH) return false;
  if (CONTROL.test(p) || p.includes('\\') || p.startsWith('/')) return false;
  return p.split('/').every((seg) => {
    if (seg === '' || seg === '.' || seg === '..' || seg.length > 255) return false;
    // `.git` in any case (case-insensitive filesystems) and its NTFS/HFS equivalents
    const lower = seg.toLowerCase().replace(/[. ]+$/, '');
    return lower !== '.git' && lower !== 'git~1';
  });
}

/** Branch names jinxed creates or targets (subset of git check-ref-format, no `@{`, no `..`, no `.lock`). */
export function isSafeBranchName(b: unknown): b is string {
  if (typeof b !== 'string' || b.length < 1 || b.length > 200) return false;
  if (!/^[A-Za-z0-9._/-]+$/.test(b)) return false;
  if (b.includes('..') || b.includes('//') || b.startsWith('/') || b.endsWith('/')) return false;
  if (b.endsWith('.lock') || b.endsWith('.') || b === 'HEAD') return false;
  return b.split('/').every((s) => s.length > 0 && !s.startsWith('.') && !s.startsWith('-'));
}

/** Branch of a task (one branch per task; every attempt pushes on top of it). */
export const taskBranchName = (taskId: string) => `jinxed/task-${taskId.toLowerCase()}`;
export const TASK_BRANCH_RE =
  /^jinxed\/task-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** A protected-path pattern: `dir/**`, `**\/name`, `*.ext`, `exact/path` (`*` never crosses `/`). */
export function isValidPathPattern(p: unknown): p is string {
  if (typeof p !== 'string' || p.length < 1 || p.length > 300) return false;
  if (CONTROL.test(p) || p.includes('\\') || p.startsWith('/')) return false;
  return p.split('/').every((s) => s !== '' && s !== '.' && s !== '..');
}

function patternRegex(pattern: string): RegExp {
  let re = '';
  for (let i = 0; i < pattern.length; i++) {
    const c = pattern[i]!;
    if (c === '*' && pattern[i + 1] === '*') {
      // `**/` matches zero or more directories; a trailing `**` matches everything below
      if (pattern[i + 2] === '/') {
        re += '(?:.*/)?';
        i += 2;
      } else {
        re += '.*';
        i += 1;
      }
    } else if (c === '*') re += '[^/]*';
    else if (c === '?') re += '[^/]';
    else re += c.replace(/[.+^${}()|[\]\\]/g, '\\$&');
  }
  // case-insensitive: a protected `CODEOWNERS` must also protect `codeowners` on case-insensitive checkouts
  return new RegExp(`^${re}$`, 'i');
}

/**
 * The protected patterns a set of changed paths touches. A pattern without wildcards also protects everything below it
 * (`policies` protects `policies/x.json`).
 */
export function protectedPathHits(
  changedPaths: readonly string[],
  patterns: readonly string[],
): string[] {
  const hits = new Set<string>();
  for (const pat of patterns) {
    const exact = patternRegex(pat);
    const below = /[*?]/.test(pat) ? null : patternRegex(`${pat}/**`);
    for (const p of changedPaths) {
      if (exact.test(p) || below?.test(p)) hits.add(pat);
    }
  }
  return [...hits].sort();
}
