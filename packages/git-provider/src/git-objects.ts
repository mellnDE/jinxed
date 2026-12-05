import { createHash } from 'node:crypto';

/**
 * Git object ids (SHA-1, git's own object format) so the fake provider produces the same commit/tree/blob ids real
 * `git` would for the same content, author and timestamps. Used by FakeGitProvider and by the worker-side workspace
 * to detect unchanged files. Not a security primitive (SHA-1): integrity of stored candidates is SHA-256 elsewhere.
 */
export const SHA_RE = /^[0-9a-f]{40}$/;

const sha1 = (parts: (Buffer | string)[]) => {
  const h = createHash('sha1');
  for (const p of parts) h.update(p);
  return h.digest('hex');
};

export function blobSha(content: Buffer): string {
  return sha1([`blob ${content.length}\0`, content]);
}

interface Entry {
  name: string;
  mode: string;
  sha: string;
  dir: boolean;
}

/** Tree id of a flat path → {sha, mode} map (directories are built recursively, git's sort order). */
export function treeSha(files: ReadonlyMap<string, { sha: string; mode: string }>): string {
  const root = new Map<string, unknown>();
  for (const [path, f] of files) {
    const segs = path.split('/');
    let node = root;
    for (const seg of segs.slice(0, -1)) {
      let next = node.get(seg);
      if (!(next instanceof Map)) {
        next = new Map<string, unknown>();
        node.set(seg, next);
      }
      node = next as Map<string, unknown>;
    }
    node.set(segs[segs.length - 1]!, f);
  }
  const build = (node: Map<string, unknown>): string => {
    const entries: Entry[] = [];
    for (const [name, v] of node) {
      if (v instanceof Map) entries.push({ name, mode: '40000', sha: build(v), dir: true });
      else {
        const f = v as { sha: string; mode: string };
        entries.push({ name, mode: f.mode, sha: f.sha, dir: false });
      }
    }
    // git sorts tree entries by name, comparing directories as if they had a trailing '/'
    entries.sort((a, b) => {
      const ka = Buffer.from(a.dir ? `${a.name}/` : a.name);
      const kb = Buffer.from(b.dir ? `${b.name}/` : b.name);
      return Buffer.compare(ka, kb);
    });
    const body = Buffer.concat(
      entries.map((e) =>
        Buffer.concat([Buffer.from(`${e.mode} ${e.name}\0`), Buffer.from(e.sha, 'hex')]),
      ),
    );
    return sha1([`tree ${body.length}\0`, body]);
  };
  return build(root);
}

export interface CommitInput {
  tree: string;
  parents: string[];
  author: { name: string; email: string };
  /** seconds since epoch (UTC) */
  time: number;
  message: string;
}

export function commitSha(c: CommitInput): string {
  const who = `${c.author.name} <${c.author.email}> ${c.time} +0000`;
  const text =
    `tree ${c.tree}\n` +
    c.parents.map((p) => `parent ${p}\n`).join('') +
    `author ${who}\ncommitter ${who}\n\n${c.message.endsWith('\n') ? c.message : `${c.message}\n`}`;
  const body = Buffer.from(text, 'utf8');
  return sha1([`commit ${body.length}\0`, body]);
}
