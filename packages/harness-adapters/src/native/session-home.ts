import { promises as fs } from 'node:fs';
import { posix } from 'node:path';
import { HarnessError } from './errors';

/**
 * Per-session harness state (WP-06): every session gets its OWN home, harness config directory, provider state
 * directory and temp directory below `<root>/<organizationId>/<projectId>/<sessionId>/` (mode 0700). Nothing is shared
 * between sessions, and a session of project A can never be pointed at a directory of project B: the path is derived
 * from validated ids only (never from agent or provider input), symlinks are refused, and the tree is removed on
 * terminate. The CLI's `HOME`, config dir (`PI_CODING_AGENT_DIR`, `CODEX_HOME`, `CLAUDE_CONFIG_DIR`) and session
 * storage all point inside it, so no harness reads the operator's real home (no global login, keychain or settings).
 */
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export interface SessionScope {
  organizationId: string;
  projectId: string;
  sessionId: string;
}

export interface SessionDirs {
  base: string;
  home: string;
  config: string;
  state: string;
  tmp: string;
}

export class SessionHomes {
  readonly root: string;
  constructor(root: string) {
    if (!posix.isAbsolute(root) || root.split('/').includes('..')) {
      throw new HarnessError('INVALID_CONFIG', 'SESSION_ROOT_NOT_ABSOLUTE');
    }
    this.root = posix.normalize(root);
  }

  dirsOf(scope: SessionScope): SessionDirs {
    for (const id of [scope.organizationId, scope.projectId, scope.sessionId]) {
      if (!UUID_RE.test(id)) throw new HarnessError('INVALID_CONFIG', 'SCOPE_ID_INVALID');
    }
    const base = posix.join(this.root, scope.organizationId, scope.projectId, scope.sessionId);
    return {
      base,
      home: posix.join(base, 'home'),
      config: posix.join(base, 'config'),
      state: posix.join(base, 'state'),
      tmp: posix.join(base, 'tmp'),
    };
  }

  /** Creates a FRESH tree; an existing session tree is refused (no reuse of another session's state). */
  async create(scope: SessionScope): Promise<SessionDirs> {
    const d = this.dirsOf(scope);
    await fs.mkdir(this.root, { recursive: true, mode: 0o700 });
    await this.#noSymlinks(posix.dirname(posix.dirname(d.base)));
    await fs.mkdir(posix.dirname(d.base), { recursive: true, mode: 0o700 });
    await this.#noSymlinks(posix.dirname(d.base));
    try {
      await fs.mkdir(d.base, { mode: 0o700 });
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'EEXIST') {
        throw new HarnessError('SESSION_STATE', 'SESSION_STATE_EXISTS');
      }
      throw err;
    }
    for (const p of [d.home, d.config, d.state, d.tmp]) await fs.mkdir(p, { mode: 0o700 });
    return d;
  }

  /** Opens the existing tree of THIS session (resume); refuses links and missing trees. */
  async open(scope: SessionScope): Promise<SessionDirs> {
    const d = this.dirsOf(scope);
    for (const p of [d.base, d.home, d.config, d.state, d.tmp]) {
      const st = await fs.lstat(p).catch(() => null);
      if (!st || !st.isDirectory())
        throw new HarnessError('SESSION_STATE', 'SESSION_STATE_MISSING');
    }
    return d;
  }

  async remove(scope: SessionScope): Promise<void> {
    const d = this.dirsOf(scope);
    await fs.rm(d.base, { recursive: true, force: true });
  }

  async #noSymlinks(p: string): Promise<void> {
    // every component between root and p must be a real directory (when it exists)
    const rel = posix.relative(this.root, p);
    let cur = this.root;
    for (const part of rel === '' ? [] : rel.split('/')) {
      cur = posix.join(cur, part);
      const st = await fs.lstat(cur).catch(() => null);
      if (st && (st.isSymbolicLink() || !st.isDirectory())) {
        throw new HarnessError('INVALID_CONFIG', 'SESSION_PATH_NOT_DIRECTORY');
      }
    }
  }
}
