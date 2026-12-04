import { constants, promises as fs } from 'node:fs';
import { posix } from 'node:path';
import {
  PathGuardError,
  currentOwner,
  openDirInRoot,
  ownerLiveness,
  writeFileInRoot,
} from '@jinxed/worker-runtime';
import { HarnessError } from './errors';

/**
 * Per-session harness state (WP-06): every session gets its OWN home, harness config directory, provider state
 * directory and temp directory below `<root>/<organizationId>/<projectId>/<sessionId>/` (mode 0700). Nothing is shared
 * between sessions, and a session of project A can never be pointed at a directory of project B: the path is derived
 * from validated ids only (never from agent or provider input), symlinks are refused at every level (descriptor-based
 * walk), the tree is removed on terminate, and trees of a crashed worker process are reaped (`reapOrphans`). The CLI's `HOME`, config dir (`PI_CODING_AGENT_DIR`, `CODEX_HOME`, `CLAUDE_CONFIG_DIR`) and session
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

export const SESSION_OWNER_FILE = '.jinxed-owner';

const guarded = async <T>(fn: () => Promise<T>, reason: string): Promise<T> => {
  try {
    return await fn();
  } catch (err) {
    if (err instanceof HarnessError) throw err;
    throw new HarnessError(
      err instanceof PathGuardError ? 'INVALID_CONFIG' : 'SESSION_STATE',
      reason,
    );
  }
};

export class SessionHomes {
  readonly root: string;
  readonly #ownerOf: () => string | null;
  constructor(root: string, opts: { owner?: () => string | null } = {}) {
    if (!posix.isAbsolute(root) || root.split('/').includes('..')) {
      throw new HarnessError('INVALID_CONFIG', 'SESSION_ROOT_NOT_ABSOLUTE');
    }
    this.root = posix.normalize(root);
    this.#ownerOf = opts.owner ?? (() => currentOwner());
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

  /**
   * Creates a FRESH tree; an existing session tree is refused (no reuse of another session's state). Every level
   * is reached through an open directory descriptor (O_NOFOLLOW, same device): a symlink planted at any component
   * is refused, never followed (round 1 MAJOR 2). The tree records its owner process (`<boot>.<pidns>.<pid>.<start>.
   * <host>`) so a later worker can prove it orphaned (round 1 MINOR 8).
   */
  async create(scope: SessionScope): Promise<SessionDirs> {
    const d = this.dirsOf(scope);
    await fs.mkdir(this.root, { recursive: true, mode: 0o700 });
    const { fh } = await guarded(
      () =>
        openDirInRoot(this.root, `${scope.organizationId}/${scope.projectId}`, { create: true }),
      'SESSION_PATH_NOT_DIRECTORY',
    );
    try {
      try {
        await fs.mkdir(`/proc/self/fd/${fh.fd}/${scope.sessionId}`, { mode: 0o700 });
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === 'EEXIST') {
          throw new HarnessError('SESSION_STATE', 'SESSION_STATE_EXISTS');
        }
        throw err;
      }
    } finally {
      await fh.close();
    }
    const rel = posix.relative(this.root, d.base);
    const { fh: base } = await guarded(
      () => openDirInRoot(this.root, rel),
      'SESSION_PATH_NOT_DIRECTORY',
    );
    try {
      for (const sub of ['home', 'config', 'state', 'tmp']) {
        await fs.mkdir(`/proc/self/fd/${base.fd}/${sub}`, { mode: 0o700 });
      }
    } finally {
      await base.close();
    }
    const owner = this.#ownerOf();
    if (owner) {
      await guarded(
        () => writeFileInRoot(d.base, SESSION_OWNER_FILE, owner, { mode: 0o600 }),
        'SESSION_OWNER_UNWRITABLE',
      );
    }
    return d;
  }

  /** Opens the existing tree of THIS session (resume); refuses links (at any level) and missing trees. */
  async open(scope: SessionScope): Promise<SessionDirs> {
    const d = this.dirsOf(scope);
    for (const p of [d.base, d.home, d.config, d.state, d.tmp]) {
      const { fh } = await guarded(
        () => openDirInRoot(this.root, posix.relative(this.root, p)),
        'SESSION_STATE_MISSING',
      ).catch(() => {
        throw new HarnessError('SESSION_STATE', 'SESSION_STATE_MISSING');
      });
      await fh.close();
    }
    return d;
  }

  /** Removes the session tree. The project directory is pinned first, so a symlinked parent is never followed. */
  async remove(scope: SessionScope): Promise<void> {
    this.dirsOf(scope);
    let pinned;
    try {
      pinned = await openDirInRoot(this.root, `${scope.organizationId}/${scope.projectId}`);
    } catch {
      return; // nothing (or nothing safe) to remove
    }
    try {
      // fs.rm never follows symlinks inside the tree it removes
      await fs.rm(`/proc/self/fd/${pinned.fh.fd}/${scope.sessionId}`, {
        recursive: true,
        force: true,
      });
    } finally {
      await pinned.fh.close();
    }
  }

  /**
   * Removes session trees left behind by a crashed worker process (round 1 MINOR 8). A tree is removed only when its
   * owner record names a process that is PROVABLY dead (same boot, pid namespace and host; pid gone or reused —
   * `ownerLiveness`, the rule of the sandbox reaper). Trees without a readable owner record, of a live or
   * unverifiable owner, or reached through a symlink are never touched (fail closed). Returns the number removed.
   */
  async reapOrphans(): Promise<number> {
    let removed = 0;
    const list = async (rel: string): Promise<string[]> => {
      try {
        const { fh } = await openDirInRoot(this.root, rel);
        try {
          return (await fs.readdir(`/proc/self/fd/${fh.fd}`)).filter((n) => UUID_RE.test(n));
        } finally {
          await fh.close();
        }
      } catch {
        return [];
      }
    };
    for (const org of await list('')) {
      for (const project of await list(org)) {
        for (const session of await list(`${org}/${project}`)) {
          const owner = await this.#readOwner(`${org}/${project}/${session}`);
          if (owner === null || ownerLiveness(owner) !== 'dead') continue;
          await this.remove({ organizationId: org, projectId: project, sessionId: session });
          removed += 1;
        }
      }
    }
    return removed;
  }

  async #readOwner(rel: string): Promise<string | null> {
    try {
      const { fh: dir } = await openDirInRoot(this.root, rel);
      try {
        const fh = await fs.open(
          `/proc/self/fd/${dir.fd}/${SESSION_OWNER_FILE}`,
          constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
        );
        try {
          const st = await fh.stat();
          if (!st.isFile() || st.size > 256) return null;
          return (await fh.readFile('utf8')).trim();
        } finally {
          await fh.close();
        }
      } finally {
        await dir.close();
      }
    } catch {
      return null;
    }
  }
}
