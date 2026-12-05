import { createHash } from 'node:crypto';
import type { TreeFile } from './port';

/** Read limits for a candidate tree (runner, reviewers, merge gate): the same limits everywhere. */
export const CANDIDATE_TREE_LIMITS = { maxFiles: 5_000, maxBytes: 50 * 1024 * 1024 } as const;

const TREE_DIGEST_DOMAIN = 'jinxed.git-tree.v1\n';

/**
 * Server-side digest of a repository tree as jinxed materialises it (ADR-0024 §7, review round 1 B1): SHA-256 over
 * the sorted entries `path NUL mode NUL sha256(content) LF`, domain-separated. Computed from provider reads only
 * (after a push, by the trusted runner, and by the merge gate), never from an agent claim. Duplicate paths are refused.
 */
export function treeDigest(
  files: readonly Pick<TreeFile, 'path' | 'mode' | 'contentBase64'>[],
): string {
  const entries = files
    .map((f) => ({
      path: f.path,
      mode: f.mode,
      sha: createHash('sha256').update(Buffer.from(f.contentBase64, 'base64')).digest('hex'),
    }))
    .sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  const h = createHash('sha256').update(TREE_DIGEST_DOMAIN);
  let prev: string | null = null;
  for (const e of entries) {
    if (e.path === prev) throw new Error('duplicate path in tree');
    prev = e.path;
    h.update(`${e.path}\u0000${e.mode}\u0000${e.sha}\n`);
  }
  return h.digest('hex');
}
