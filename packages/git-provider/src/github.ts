import { createSign } from 'node:crypto';
import { GitProviderError } from './errors';
import { isSafeRepoPath } from './paths';
import { ProviderToken, type PermissionGroup } from './token';
import type {
  BranchInfo,
  BranchProtection,
  CallOptions,
  CheckConclusion,
  CheckInfo,
  CompareResult,
  GitProvider,
  IssueCreate,
  IssueInfo,
  IssuePatch,
  KeyUse,
  MergeRequest,
  MergeResult,
  MergeStatus,
  ProviderCapabilities,
  PullCreate,
  PullPatch,
  PullRequestInfo,
  PushRequest,
  PushResult,
  ReleaseCreate,
  ReleaseInfo,
  RepoRef,
  RepositoryInfo,
  ReviewEvent,
  ReviewInfo,
  ReviewState,
  TokenRequest,
  TreeSnapshot,
  RepoPermission,
} from './port';
import { REPO_PERMISSIONS } from './port';

/**
 * GitHub adapter behind the provider-neutral port (ADR-0024). Status: **unverified** — built against the documented
 * REST API (docs/integrations/git-providers.md, sources G1/G2) and tested only against a mock transport
 * (`github.test.ts`); no request to github.com has been made from this repository. G10b (live, dedicated sandbox repo +
 * App installation) is BLOCKED until an operator provides an authorized installation (docs/runbooks/live-git-g10b.md).
 *
 * Design rules carried over from the research: installation tokens are minted with the App JWT and DOWN-SCOPED to the
 * repository ids and one permission group; merge always sends `sha` (expected head) and maps 409 → HEAD_MOVED,
 * 405 → NOT_MERGEABLE; `bypass_rules` is never sent; the actual merge is confirmed with GET .../merge; primary and
 * secondary rate limits become RATE_LIMITED with a retry time; a timed-out or 5xx mutation is `uncertain`.
 */
export const GITHUB_CAPABILITIES: ProviderCapabilities = Object.freeze({
  provider: 'github' as const,
  status: 'unverified' as const,
  atomicExpectedHeadMerge: true,
  mergeConfirmation: true,
  scopedTokens: true,
  webhookSignature: 'hmac-sha256' as const,
  webhookSignedTimestamp: false,
  branchProtection: true,
  checks: true,
  releases: true,
  issues: true,
  forcePush: false as const,
});

/** Fine-grained permission sets per action group (mapping itself is `unverified` until G10b). */
export const GITHUB_PERMISSIONS: Readonly<Record<PermissionGroup, Record<string, string>>> =
  Object.freeze({
    read: {
      metadata: 'read',
      contents: 'read',
      issues: 'read',
      pull_requests: 'read',
      checks: 'read',
      statuses: 'read',
    },
    write: {
      metadata: 'read',
      contents: 'write',
      issues: 'write',
      pull_requests: 'write',
      checks: 'read',
      statuses: 'read',
    },
    merge: {
      metadata: 'read',
      contents: 'write',
      pull_requests: 'write',
      checks: 'read',
      statuses: 'read',
    },
  });

export interface GitHubProviderOptions {
  /** GitHub App id (numeric). */
  appId: string;
  /** API base, https only (default https://api.github.com; GHES: https://<host>/api/v3). */
  baseUrl?: string;
  /** Injected transport (tests: a mock; production: global fetch through the egress proxy). */
  fetch: typeof fetch;
  timeoutMs?: number;
  now?: () => Date;
}

const DEFAULT_TIMEOUT_MS = 10_000;
const MAX_PAGES = 10;
const SHA_RE = /^[0-9a-f]{40}$/;
const str = (v: unknown, max = 65_536): string => (typeof v === 'string' ? v.slice(0, max) : '');
const obj = (v: unknown): Record<string, unknown> =>
  v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
const arr = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);
const sha = (v: unknown): string => {
  const s = str(v, 40);
  if (!SHA_RE.test(s)) throw new GitProviderError('VALIDATION', 'provider returned an invalid sha');
  return s;
};

const b64url = (b: Buffer | string) => Buffer.from(b).toString('base64url');

export class GitHubProvider implements GitProvider {
  readonly kind = 'github' as const;
  readonly capabilities = GITHUB_CAPABILITIES;
  readonly #base: string;
  readonly #fetch: typeof fetch;
  readonly #timeout: number;
  readonly #now: () => Date;
  readonly #appId: string;

  constructor(opts: GitHubProviderOptions) {
    const base = opts.baseUrl ?? 'https://api.github.com';
    const u = new URL(base);
    if (u.protocol !== 'https:' || u.username || u.password || u.search || u.hash) {
      throw new Error('GitHub base URL must be a plain https URL');
    }
    if (!/^[0-9]{1,20}$/.test(opts.appId)) throw new Error('invalid GitHub App id');
    this.#base = base.replace(/\/+$/, '');
    this.#fetch = opts.fetch;
    this.#timeout = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.#now = opts.now ?? (() => new Date());
    this.#appId = opts.appId;
  }

  /** App JWT (RS256, 9 minutes, iat backdated 60 s for clock drift) signed with the App key from the broker handle. */
  appJwt(key: KeyUse): string {
    const now = Math.floor(this.#now().getTime() / 1000);
    const head = b64url(JSON.stringify({ alg: 'RS256', typ: 'JWT' }));
    const body = b64url(JSON.stringify({ iat: now - 60, exp: now + 540, iss: this.#appId }));
    const sig = key((pem) => createSign('RSA-SHA256').update(`${head}.${body}`).sign(pem));
    return `${head}.${body}.${b64url(sig)}`;
  }

  async mintToken(req: TokenRequest, key: KeyUse): Promise<ProviderToken> {
    if (!/^[0-9]{1,20}$/.test(req.installationId)) {
      throw new GitProviderError('VALIDATION', 'invalid installation id');
    }
    const ids = req.repositories.map((r) => {
      if (!/^[0-9]{1,20}$/.test(r.providerRepoId)) {
        throw new GitProviderError('VALIDATION', 'invalid repository id');
      }
      return Number(r.providerRepoId);
    });
    if (ids.length === 0 || ids.length > 500) {
      throw new GitProviderError('VALIDATION', 'token needs 1..500 repositories');
    }
    const jwt = this.appJwt(key);
    const r = await this.#request(
      'POST',
      `/app/installations/${req.installationId}/access_tokens`,
      { auth: `Bearer ${jwt}`, mutation: false },
      { repository_ids: ids, permissions: GITHUB_PERMISSIONS[req.permission] },
    );
    const body = obj(r.body);
    const token = str(body['token'], 500);
    const expires = new Date(str(body['expires_at'], 40));
    if (!token || Number.isNaN(expires.getTime())) {
      throw new GitProviderError('VALIDATION', 'token response malformed');
    }
    return new ProviderToken(
      token,
      'github',
      req.installationId,
      req.repositories.map((x) => x.providerRepoId),
      req.permission,
      expires,
      this.#now,
    );
  }

  /** Review round 1 minor 3: the installation token is revoked at GitHub (`DELETE /installation/token`, 204). */
  async revokeToken(token: ProviderToken): Promise<void> {
    let auth: string | null = null;
    try {
      auth = token.use('github', (v) => `Bearer ${v}`);
    } catch {
      auth = null; // already revoked or expired locally
    }
    token.revoke();
    if (!auth) return;
    await this.#request('DELETE', '/installation/token', { auth, mutation: false }).catch(
      () => undefined, // best effort: the token expires anyway (TTL ≤ 1 h)
    );
  }

  async getRepository(o: CallOptions, repo: RepoRef): Promise<RepositoryInfo> {
    const b = obj((await this.#get(o, repo, '')).body);
    // canonical id check: a renamed/transferred/replaced repository behind the same name is refused (fail closed)
    if (String(b['id']) !== repo.providerRepoId) {
      throw new GitProviderError('NOT_FOUND', 'repository id mismatch');
    }
    const vis = str(b['visibility'], 20);
    return {
      providerRepoId: repo.providerRepoId,
      fullName: str(b['full_name'], 200),
      defaultBranch: str(b['default_branch'], 200),
      visibility: vis === 'public' || vis === 'internal' ? vis : 'private',
      archived: b['archived'] === true,
    };
  }

  async getBranch(o: CallOptions, repo: RepoRef, branch: string): Promise<BranchInfo | null> {
    const r = await this.#get(o, repo, `/branches/${encodeURIComponent(branch)}`, true);
    if (r.status === 404) return null;
    return { name: branch, sha: sha(obj(obj(r.body)['commit'])['sha']) };
  }

  async getBranchProtection(
    o: CallOptions,
    repo: RepoRef,
    branch: string,
  ): Promise<BranchProtection> {
    const r = await this.#get(o, repo, `/branches/${encodeURIComponent(branch)}/protection`, true);
    if (r.status === 404) {
      return {
        protected: false,
        requiredChecks: [],
        requiredApprovals: 0,
        dismissStaleReviews: false,
        allowForcePush: false,
      };
    }
    const b = obj(r.body);
    const rsc = obj(b['required_status_checks']);
    const checks = new Set<string>(arr(rsc['contexts']).map((c) => str(c, 200)));
    for (const c of arr(rsc['checks'])) checks.add(str(obj(c)['context'], 200));
    const rpr = obj(b['required_pull_request_reviews']);
    return {
      protected: true,
      requiredChecks: [...checks].filter(Boolean).sort(),
      requiredApprovals: Number(rpr['required_approving_review_count'] ?? 0) || 0,
      dismissStaleReviews: rpr['dismiss_stale_reviews'] === true,
      allowForcePush: obj(b['allow_force_pushes'])['enabled'] === true,
    };
  }

  async readTree(
    o: CallOptions,
    repo: RepoRef,
    at: string,
    limits: { maxFiles: number; maxBytes: number },
  ): Promise<TreeSnapshot> {
    const t = obj((await this.#get(o, repo, `/git/trees/${sha(at)}?recursive=1`)).body);
    let truncated = t['truncated'] === true;
    const files: TreeSnapshot['files'] = [];
    let bytes = 0;
    for (const e of arr(t['tree']).map(obj)) {
      // only regular / executable blobs; symlinks (120000) and submodules (160000) are never materialised
      if (e['type'] !== 'blob' || (e['mode'] !== '100644' && e['mode'] !== '100755')) continue;
      const path = str(e['path'], 2048);
      if (!isSafeRepoPath(path)) continue;
      const size = Number(e['size'] ?? 0);
      if (files.length >= limits.maxFiles || bytes + size > limits.maxBytes) {
        truncated = true;
        break;
      }
      const blob = obj((await this.#get(o, repo, `/git/blobs/${sha(e['sha'])}`)).body);
      if (blob['encoding'] !== 'base64') throw new GitProviderError('VALIDATION', 'blob encoding');
      const content = Buffer.from(str(blob['content'], 50_000_000).replace(/\n/g, ''), 'base64');
      bytes += content.length;
      files.push({
        path,
        mode: e['mode'] as '100644' | '100755',
        contentBase64: content.toString('base64'),
        size: content.length,
      });
    }
    return { sha: at, files, truncated };
  }

  async compare(
    o: CallOptions,
    repo: RepoRef,
    baseSha: string,
    headSha: string,
  ): Promise<CompareResult> {
    const b = obj((await this.#get(o, repo, `/compare/${sha(baseSha)}...${sha(headSha)}`)).body);
    const files = arr(b['files']).map((f) => str(obj(f)['filename'], 2048));
    // GitHub lists at most 300 files per page: an incomplete list could hide a protected path → refuse
    if (files.length >= 300) throw new GitProviderError('VALIDATION', 'diff too large to verify');
    return {
      baseSha,
      headSha,
      mergeBaseSha: sha(obj(b['merge_base_commit'])['sha']),
      changedPaths: [...new Set(files)].sort(),
      aheadBy: Number(b['ahead_by'] ?? 0),
      behindBy: Number(b['behind_by'] ?? 0),
    };
  }

  async push(o: CallOptions, repo: RepoRef, req: PushRequest): Promise<PushResult> {
    const ref = `heads/${req.branch}`;
    if (!req.createBranch) {
      const cur = await this.#get(o, repo, `/git/ref/${ref}`, true);
      if (cur.status === 404) throw new GitProviderError('NOT_FOUND', 'branch not found');
      if (sha(obj(obj(cur.body)['object'])['sha']) !== req.parentSha) {
        throw new GitProviderError('STALE_PARENT', 'parent is not the branch head');
      }
    }
    const parent = obj((await this.#get(o, repo, `/git/commits/${sha(req.parentSha)}`)).body);
    const tree: Record<string, unknown>[] = [];
    for (const c of req.changes) {
      if (!isSafeRepoPath(c.path)) throw new GitProviderError('VALIDATION', 'unsafe path');
      if (c.contentBase64 === null) {
        tree.push({ path: c.path, mode: '100644', type: 'blob', sha: null });
        continue;
      }
      const blob = await this.#mutate(o, repo, 'POST', '/git/blobs', {
        content: c.contentBase64,
        encoding: 'base64',
      });
      tree.push({
        path: c.path,
        mode: c.mode ?? '100644',
        type: 'blob',
        sha: sha(obj(blob)['sha']),
      });
    }
    const newTree = await this.#mutate(o, repo, 'POST', '/git/trees', {
      base_tree: sha(obj(parent['tree'])['sha']),
      tree,
    });
    const commit = await this.#mutate(o, repo, 'POST', '/git/commits', {
      message: req.message,
      tree: sha(obj(newTree)['sha']),
      parents: [req.parentSha],
      author: { name: req.author.name, email: req.author.email },
    });
    const newSha = sha(obj(commit)['sha']);
    if (req.createBranch) {
      await this.#mutate(o, repo, 'POST', '/git/refs', {
        ref: `refs/${ref}`,
        sha: newSha,
      });
    } else {
      // force: false → GitHub refuses a non-fast-forward update (422); never a force push
      await this.#mutate(o, repo, 'PATCH', `/git/refs/${ref}`, { sha: newSha, force: false });
    }
    return { branch: req.branch, sha: newSha, parentSha: req.parentSha };
  }

  async listIssues(
    o: CallOptions,
    repo: RepoRef,
    q: { state: 'open' | 'closed' | 'all'; limit: number },
  ): Promise<IssueInfo[]> {
    const per = Math.min(Math.max(q.limit, 1), 100);
    const b = (await this.#get(o, repo, `/issues?state=${q.state}&per_page=${per}`)).body;
    // the issues endpoint also lists pull requests; those carry a `pull_request` key
    return arr(b)
      .map(obj)
      .filter((i) => !('pull_request' in i))
      .map(issueOf);
  }

  async getIssue(o: CallOptions, repo: RepoRef, n: number): Promise<IssueInfo | null> {
    const r = await this.#get(o, repo, `/issues/${num(n)}`, true);
    if (r.status === 404) return null;
    const b = obj(r.body);
    return 'pull_request' in b ? null : issueOf(b);
  }

  async createIssue(o: CallOptions, repo: RepoRef, c: IssueCreate): Promise<IssueInfo> {
    return issueOf(obj(await this.#mutate(o, repo, 'POST', '/issues', { ...c })));
  }

  async updateIssue(o: CallOptions, repo: RepoRef, n: number, p: IssuePatch): Promise<IssueInfo> {
    return issueOf(obj(await this.#mutate(o, repo, 'PATCH', `/issues/${num(n)}`, { ...p })));
  }

  async commentIssue(
    o: CallOptions,
    repo: RepoRef,
    n: number,
    body: string,
  ): Promise<{ id: string }> {
    const b = obj(await this.#mutate(o, repo, 'POST', `/issues/${num(n)}/comments`, { body }));
    return { id: String(b['id']) };
  }

  async listPulls(
    o: CallOptions,
    repo: RepoRef,
    q: { state: 'open' | 'closed' | 'all'; limit: number },
  ): Promise<PullRequestInfo[]> {
    const per = Math.min(Math.max(q.limit, 1), 100);
    const b = (await this.#get(o, repo, `/pulls?state=${q.state}&per_page=${per}`)).body;
    return arr(b).map(obj).map(pullOf);
  }

  async getPull(o: CallOptions, repo: RepoRef, n: number): Promise<PullRequestInfo | null> {
    const r = await this.#get(o, repo, `/pulls/${num(n)}`, true);
    return r.status === 404 ? null : pullOf(obj(r.body));
  }

  async createPull(o: CallOptions, repo: RepoRef, c: PullCreate): Promise<PullRequestInfo> {
    return pullOf(
      obj(
        await this.#mutate(o, repo, 'POST', '/pulls', {
          title: c.title,
          body: c.body,
          head: c.head,
          base: c.base,
          draft: c.draft ?? false,
        }),
      ),
    );
  }

  async updatePull(
    o: CallOptions,
    repo: RepoRef,
    n: number,
    p: PullPatch,
  ): Promise<PullRequestInfo> {
    return pullOf(obj(await this.#mutate(o, repo, 'PATCH', `/pulls/${num(n)}`, { ...p })));
  }

  async listReviews(o: CallOptions, repo: RepoRef, n: number): Promise<ReviewInfo[]> {
    const items = await this.#pages(o, repo, `/pulls/${num(n)}/reviews`, (b) => arr(b));
    const reviews = items.map(obj).map(reviewOf);
    // review round 1 M1: the reviewer's repository permission decides whether an approval counts; resolved per login
    // (GET /collaborators/{login}/permission; role_name distinguishes maintain/triage). Unknown → null (never counts).
    const perms = new Map<string, RepoPermission | null>();
    for (const login of new Set(reviews.map((r) => r.reviewer))) {
      perms.set(login, await this.#permission(o, repo, login));
    }
    return reviews.map((r) => ({ ...r, reviewerPermission: perms.get(r.reviewer) ?? null }));
  }

  async #permission(o: CallOptions, repo: RepoRef, login: string): Promise<RepoPermission | null> {
    if (!/^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})(?:\[bot\])?$/.test(login)) return null;
    const r = await this.#get(
      o,
      repo,
      `/collaborators/${encodeURIComponent(login)}/permission`,
      true,
    );
    if (r.status === 404) return 'none';
    const b = obj(r.body);
    const role = str(b['role_name'], 20);
    const perm = str(b['permission'], 20);
    return (
      (REPO_PERMISSIONS as readonly string[]).includes(role)
        ? role
        : (REPO_PERMISSIONS as readonly string[]).includes(perm)
          ? perm
          : null
    ) as RepoPermission | null;
  }

  /** Paginated GET (per_page=100, at most MAX_PAGES pages; more → refused as truncated: fail closed). */
  async #pages(
    o: CallOptions,
    repo: RepoRef,
    suffix: string,
    items: (body: unknown) => unknown[],
  ): Promise<unknown[]> {
    const out: unknown[] = [];
    const sep = suffix.includes('?') ? '&' : '?';
    for (let page = 1; page <= MAX_PAGES; page++) {
      const got = items(
        (await this.#get(o, repo, `${suffix}${sep}per_page=100&page=${page}`)).body,
      );
      out.push(...got);
      if (got.length < 100) return out;
    }
    throw new GitProviderError('VALIDATION', 'too many pages (listing truncated)');
  }

  async createReview(
    o: CallOptions,
    repo: RepoRef,
    n: number,
    r: { commitSha: string; event: ReviewEvent; body: string },
  ): Promise<ReviewInfo> {
    return reviewOf(
      obj(
        await this.#mutate(o, repo, 'POST', `/pulls/${num(n)}/reviews`, {
          commit_id: sha(r.commitSha),
          event: r.event,
          body: r.body,
        }),
      ),
    );
  }

  async commentPull(
    o: CallOptions,
    repo: RepoRef,
    n: number,
    body: string,
  ): Promise<{ id: string }> {
    return this.commentIssue(o, repo, n, body);
  }

  async merge(o: CallOptions, repo: RepoRef, n: number, m: MergeRequest): Promise<MergeResult> {
    // `sha` is ALWAYS sent (expected head); `bypass_rules` is never sent (no admin bypass identity, §10.3)
    const b = obj(
      await this.#mutate(o, repo, 'PUT', `/pulls/${num(n)}/merge`, {
        sha: sha(m.expectedHeadSha),
        merge_method: m.method,
        commit_title: m.commitTitle,
      }),
    );
    if (b['merged'] !== true) throw new GitProviderError('NOT_MERGEABLE', 'merge not performed');
    return { merged: true, mergeSha: sha(b['sha']) };
  }

  async getMergeStatus(o: CallOptions, repo: RepoRef, n: number): Promise<MergeStatus> {
    const pr = await this.getPull(o, repo, n);
    if (!pr) throw new GitProviderError('NOT_FOUND', 'pull request not found');
    // actual confirmation: 204 merged / 404 not merged
    const confirm = await this.#get(o, repo, `/pulls/${num(n)}/merge`, true);
    const merged = confirm.status === 204 && pr.state === 'merged';
    return {
      merged,
      mergeSha: merged ? pr.mergeSha : null,
      headSha: pr.headSha,
      state: pr.state,
    };
  }

  async listChecks(o: CallOptions, repo: RepoRef, at: string): Promise<CheckInfo[]> {
    // filter=latest: the most recent run per (name, app) — a re-run supersedes the run it repeats
    const runs = await this.#pages(o, repo, `/commits/${sha(at)}/check-runs?filter=latest`, (b) =>
      arr(obj(b)['check_runs']),
    );
    const out: CheckInfo[] = runs.map(obj).map((c) => ({
      id: `run:${String(c['id'])}`,
      name: str(c['name'], 200),
      source: `run:${String(obj(c['app'])['id'] ?? 'unknown')}`,
      status: (['queued', 'in_progress', 'completed'].includes(str(c['status'], 20))
        ? str(c['status'], 20)
        : 'queued') as CheckInfo['status'],
      conclusion: conclusionOf(c['conclusion']),
      sha: sha(c['head_sha']),
      completedAt: str(c['completed_at'], 40) || null,
    }));
    // legacy commit statuses (combined status = the latest status per context) count as checks too
    const statuses = await this.#pages(o, repo, `/commits/${sha(at)}/status`, (b) =>
      arr(obj(b)['statuses']),
    );
    for (const s of statuses.map(obj)) {
      const state = str(s['state'], 20);
      out.push({
        id: `status:${String(s['id'])}`,
        name: str(s['context'], 200),
        source: 'status',
        status: state === 'pending' ? 'in_progress' : 'completed',
        conclusion:
          state === 'success'
            ? 'success'
            : state === 'failure' || state === 'error'
              ? 'failure'
              : null,
        sha: at,
        completedAt: str(s['updated_at'], 40) || null,
      });
    }
    return out;
  }

  async createRelease(o: CallOptions, repo: RepoRef, r: ReleaseCreate): Promise<ReleaseInfo> {
    const b = obj(
      await this.#mutate(o, repo, 'POST', '/releases', {
        tag_name: r.tag,
        target_commitish: sha(r.targetSha),
        name: r.name,
        body: r.body,
        draft: r.draft,
      }),
    );
    return {
      id: String(b['id']),
      tag: str(b['tag_name'], 200),
      targetSha: r.targetSha,
      draft: b['draft'] === true,
    };
  }

  // ---------------------------------------------------------------------------------------------------------------

  #path(repo: RepoRef, suffix: string): string {
    if (!/^[A-Za-z0-9_.-]{1,100}\/[A-Za-z0-9_.-]{1,100}$/.test(repo.fullName)) {
      throw new GitProviderError('VALIDATION', 'invalid repository name');
    }
    return `/repos/${repo.fullName}${suffix}`;
  }

  async #get(o: CallOptions, repo: RepoRef, suffix: string, allow404 = false) {
    this.#scope(o, repo, 'read');
    return this.#request(
      'GET',
      this.#path(repo, suffix),
      { auth: o.token.use('github', (v) => `Bearer ${v}`), mutation: false, allow404 },
      undefined,
      o.timeoutMs,
    );
  }

  async #mutate(
    o: CallOptions,
    repo: RepoRef,
    method: 'POST' | 'PATCH' | 'PUT',
    suffix: string,
    body: unknown,
  ): Promise<unknown> {
    this.#scope(o, repo, suffix.endsWith('/merge') ? 'merge' : 'write');
    return (
      await this.#request(
        method,
        this.#path(repo, suffix),
        { auth: o.token.use('github', (v) => `Bearer ${v}`), mutation: true },
        body,
        o.timeoutMs,
      )
    ).body;
  }

  /** The port never sends a request the token does not cover (defence in depth; GitHub enforces it again). */
  #scope(o: CallOptions, repo: RepoRef, need: PermissionGroup): void {
    if (!o.token.covers(repo.providerRepoId, need)) {
      throw new GitProviderError('FORBIDDEN', 'token does not cover this repository/permission');
    }
  }

  async #request(
    method: string,
    path: string,
    opts: { auth: string; mutation: boolean; allow404?: boolean },
    body?: unknown,
    timeoutMs?: number,
  ): Promise<{ status: number; body: unknown }> {
    let res: Response;
    try {
      res = await this.#fetch(`${this.#base}${path}`, {
        method,
        headers: {
          accept: 'application/vnd.github+json',
          'x-github-api-version': '2022-11-28',
          'user-agent': 'jinxed-git-provider',
          authorization: opts.auth,
          ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
        },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
        redirect: 'error',
        signal: AbortSignal.timeout(timeoutMs ?? this.#timeout),
      });
    } catch (err) {
      const timeout =
        (err as Error).name === 'TimeoutError' || (err as Error).name === 'AbortError';
      // a mutation that may have reached the provider is uncertain → reconcile, never retry blindly
      throw new GitProviderError(
        timeout ? 'TIMEOUT' : 'UNAVAILABLE',
        timeout ? 'provider timeout' : 'provider unreachable',
        { uncertain: opts.mutation },
      );
    }
    const status = res.status;
    let parsed: unknown = null;
    const text = await res.text().catch(() => '');
    if (text) {
      try {
        parsed = JSON.parse(text);
      } catch {
        parsed = null;
      }
    }
    if (status >= 200 && status < 300) return { status, body: parsed };
    if (status === 404 && opts.allow404) return { status, body: null };
    const remaining = res.headers.get('x-ratelimit-remaining');
    const retryAfter = res.headers.get('retry-after');
    if ((status === 403 || status === 429) && (remaining === '0' || retryAfter !== null)) {
      const reset = Number(res.headers.get('x-ratelimit-reset'));
      const retryAt = retryAfter
        ? new Date(this.#now().getTime() + Math.max(1, Number(retryAfter) || 60) * 1000)
        : Number.isFinite(reset) && reset > 0
          ? new Date(reset * 1000)
          : new Date(this.#now().getTime() + 60_000);
      throw new GitProviderError('RATE_LIMITED', 'rate limited', { status, retryAt });
    }
    const code =
      status === 401
        ? 'UNAUTHORIZED'
        : status === 403
          ? 'FORBIDDEN'
          : status === 404
            ? 'NOT_FOUND'
            : status === 409
              ? path.endsWith('/merge')
                ? 'HEAD_MOVED'
                : 'CONFLICT'
              : status === 405
                ? 'NOT_MERGEABLE'
                : status === 422
                  ? path.includes('/git/refs')
                    ? 'STALE_PARENT'
                    : 'VALIDATION'
                  : 'UNAVAILABLE';
    throw new GitProviderError(code, `provider responded ${status}`, {
      status,
      uncertain: code === 'UNAVAILABLE' && opts.mutation,
    });
  }
}

const num = (n: number) => {
  if (!Number.isSafeInteger(n) || n < 1) throw new GitProviderError('VALIDATION', 'invalid number');
  return n;
};

function conclusionOf(v: unknown): CheckConclusion | null {
  const c = str(v, 30);
  return (
    (
      [
        'success',
        'failure',
        'neutral',
        'cancelled',
        'skipped',
        'timed_out',
        'action_required',
        'stale',
      ] as const
    ).find((x) => x === c) ?? null
  );
}

function issueOf(i: Record<string, unknown>): IssueInfo {
  return {
    number: Number(i['number']),
    providerIssueId: String(i['id']),
    title: str(i['title'], 1000),
    body: str(i['body']),
    state: i['state'] === 'closed' ? 'closed' : 'open',
    labels: arr(i['labels']).map((l) => str(typeof l === 'string' ? l : obj(l)['name'], 100)),
    assignees: arr(i['assignees']).map((a) => str(obj(a)['login'], 100)),
    author: str(obj(i['user'])['login'], 100),
    updatedAt: str(i['updated_at'], 40),
  };
}

function pullOf(p: Record<string, unknown>): PullRequestInfo {
  const head = obj(p['head']);
  const base = obj(p['base']);
  const merged = p['merged'] === true || (p['merged_at'] !== null && p['merged_at'] !== undefined);
  return {
    number: Number(p['number']),
    providerPrId: String(p['id']),
    title: str(p['title'], 1000),
    body: str(p['body']),
    state: merged ? 'merged' : p['state'] === 'closed' ? 'closed' : 'open',
    headBranch: str(head['ref'], 200),
    headSha: sha(head['sha']),
    baseBranch: str(base['ref'], 200),
    baseSha: sha(base['sha']),
    mergeable: typeof p['mergeable'] === 'boolean' ? (p['mergeable'] as boolean) : null,
    draft: p['draft'] === true,
    author: str(obj(p['user'])['login'], 100),
    fromFork: String(obj(head['repo'])['id']) !== String(obj(base['repo'])['id']),
    mergeSha:
      merged && SHA_RE.test(str(p['merge_commit_sha'], 40)) ? str(p['merge_commit_sha'], 40) : null,
    updatedAt: str(p['updated_at'], 40),
  };
}

function reviewOf(r: Record<string, unknown>): ReviewInfo {
  const s = str(r['state'], 30);
  const state: ReviewState =
    s === 'APPROVED' || s === 'CHANGES_REQUESTED' || s === 'DISMISSED' ? s : 'COMMENTED';
  return {
    id: String(r['id']),
    reviewer: str(obj(r['user'])['login'], 100),
    state,
    commitSha: sha(r['commit_id']),
    submittedAt: str(r['submitted_at'], 40),
    reviewerPermission: null,
  };
}
