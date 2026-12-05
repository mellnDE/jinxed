import { createHash, randomBytes } from 'node:crypto';
import { GitProviderError } from './errors';
import { blobSha, commitSha, treeSha } from './git-objects';
import { isSafeBranchName, isSafeRepoPath } from './paths';
import { ProviderToken, type PermissionGroup } from './token';
import { hmacHex } from './webhook';
import type {
  BranchInfo,
  BranchProtection,
  CallOptions,
  CheckConclusion,
  CheckInfo,
  CompareResult,
  FileChange,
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
  RepoPermission,
  ReviewState,
  TokenRequest,
  TreeSnapshot,
} from './port';
import { APPROVER_PERMISSIONS } from './port';

/**
 * FAKE Git provider (spec §10.1 "Fake Provider für sämtliche lokalen E2E Tests"; ADR-0024). In-memory, deterministic
 * (counters + injectable clock; git-format object ids), no network. It behaves like a strict hosting provider:
 *  - installation tokens are minted only with the installation key (fingerprint check), scoped to repositories and ONE
 *    permission group, expire, and die with the installation (revoked scope → UNAUTHORIZED);
 *  - no force push: a push must build on the current branch head (STALE_PARENT) and never targets a protected branch;
 *  - merge needs the expected head SHA (HEAD_MOVED), no conflicts, the protected base branch's required checks green
 *    AT THE HEAD SHA and enough approvals AT THE HEAD SHA from humans other than the author (NOT_MERGEABLE);
 *  - every change emits a signed webhook delivery (format: `fakeWebhookVerifier`);
 *  - fault injection: timeouts before/after the provider applied a mutation, outages and rate limits.
 * `simulate*` methods play the humans and the CI system outside jinxed. Everything is labelled fake.
 */
export type FakeOp =
  | 'mintToken'
  | 'push'
  | 'createIssue'
  | 'updateIssue'
  | 'commentIssue'
  | 'createPull'
  | 'updatePull'
  | 'createReview'
  | 'commentPull'
  | 'merge'
  | 'createRelease'
  | 'read';
export type FaultMode = 'timeout-before' | 'timeout-after' | 'unavailable' | 'rate-limited';

export interface FakeDelivery {
  deliveryId: string;
  event: string;
  headers: Record<string, string>;
  body: Buffer;
}

interface FileEntry {
  content: Buffer;
  mode: '100644' | '100755';
}
interface Commit {
  sha: string;
  parents: string[];
  files: Map<string, FileEntry>;
  time: number;
}
interface Installation {
  externalId: string;
  keyFingerprint: string;
  permissions: Set<PermissionGroup>;
  repositories: Set<string>;
  revoked: boolean;
  webhookSecret: string | null;
  botLogin: string;
}
interface Issue extends IssueInfo {
  comments: { id: string; author: string; body: string }[];
}
interface Pull {
  number: number;
  providerPrId: string;
  title: string;
  body: string;
  state: 'open' | 'closed' | 'merged';
  headBranch: string;
  baseBranch: string;
  draft: boolean;
  author: string;
  mergeSha: string | null;
  /** head the PR was merged at (the branch may move later) */
  mergedHeadSha: string | null;
  updatedAt: string;
  comments: { id: string; author: string; body: string }[];
}
interface Repo {
  id: string;
  fullName: string;
  defaultBranch: string;
  visibility: 'public' | 'private' | 'internal';
  installationId: string;
  commits: Map<string, Commit>;
  branches: Map<string, string>;
  protection: Map<string, BranchProtection>;
  issues: Map<number, Issue>;
  pulls: Map<number, Pull>;
  reviews: Map<number, Omit<ReviewInfo, 'reviewerPermission'>[]>;
  /** Provider-side collaborator permissions (unknown logins: `none`). */
  collaborators: Map<string, RepoPermission>;
  checks: CheckInfo[];
  releases: ReleaseInfo[];
  nextNumber: number;
}
interface TokenRec {
  installationId: string;
  repositories: string[];
  permission: PermissionGroup;
  expiresAt: Date;
  revoked: boolean;
}

export const FAKE_CAPABILITIES: ProviderCapabilities = Object.freeze({
  provider: 'fake' as const,
  status: 'tested-fake' as const,
  atomicExpectedHeadMerge: true,
  mergeConfirmation: true,
  scopedTokens: true,
  webhookSignature: 'hmac-sha256' as const,
  webhookSignedTimestamp: true,
  branchProtection: true,
  checks: true,
  releases: true,
  issues: true,
  forcePush: false as const,
});

const UNPROTECTED: BranchProtection = Object.freeze({
  protected: false,
  requiredChecks: [],
  requiredApprovals: 0,
  dismissStaleReviews: true,
  allowForcePush: false,
});

export const FAKE_TOKEN_TTL_MS = 10 * 60_000;
const AUTHOR = { name: 'jinxed fake', email: 'fake@jinxed.invalid' };

export interface FakeGitProviderOptions {
  /** Unique tag of this instance (delivery ids, token values). Default: random (unique per test). */
  seed?: string;
  /** First repository id (numeric, like GitHub). Default: random range. */
  repoIdBase?: number;
  /** Clock; default starts at 2026-01-01T00:00:00Z and advances one second per mutation (deterministic). */
  now?: () => Date;
  /** Delivery sink (e.g. POST to the API); deliveries are also kept in `deliveries`. */
  deliver?: (d: FakeDelivery) => void | Promise<void>;
}

export class FakeGitProvider implements GitProvider {
  readonly kind = 'fake' as const;
  readonly capabilities = FAKE_CAPABILITIES;
  readonly seed: string;
  readonly deliveries: FakeDelivery[] = [];
  readonly #installations = new Map<string, Installation>();
  readonly #repos = new Map<string, Repo>();
  readonly #tokens = new Map<string, TokenRec>();
  readonly #faults: { op: FakeOp | '*'; mode: FaultMode; remaining: number }[] = [];
  readonly #deliver: FakeGitProviderOptions['deliver'];
  #counter = 0;
  #tick = 0;
  #repoId: number;
  readonly #now: () => Date;
  /** Calls per operation (tests assert e.g. "merge was NOT called again after an uncertain timeout"). */
  readonly calls = new Map<string, number>();

  constructor(opts: FakeGitProviderOptions = {}) {
    this.seed = opts.seed ?? randomBytes(4).toString('hex');
    this.#repoId = opts.repoIdBase ?? 100_000 + (randomBytes(3).readUIntBE(0, 3) % 800_000) * 1000;
    const epoch = Date.UTC(2026, 0, 1);
    this.#now = opts.now ?? (() => new Date(epoch + this.#tick * 1000));
    this.#deliver = opts.deliver;
  }

  // ---------------------------------------------------------------------------------------------------------------
  // Setup (operator / provider side)

  /** Registers an installation; the key material is identified by its SHA-256 fingerprint only. */
  addInstallation(i: {
    externalId: string;
    keyFingerprint: string;
    permissions?: PermissionGroup[];
    webhookSecret?: string;
  }): void {
    this.#installations.set(i.externalId, {
      externalId: i.externalId,
      keyFingerprint: i.keyFingerprint,
      permissions: new Set(i.permissions ?? ['read', 'write', 'merge']),
      repositories: new Set(),
      revoked: false,
      webhookSecret: i.webhookSecret ?? null,
      botLogin: `fake-app-${i.externalId}[bot]`,
    });
  }

  static fingerprint(material: string): string {
    return createHash('sha256').update(material).digest('hex');
  }

  setWebhookSecret(installationId: string, secret: string | null): void {
    this.#inst(installationId).webhookSecret = secret;
  }

  /** Provider-side revocation (uninstall / suspend): every token of the installation stops working. */
  revokeInstallation(installationId: string): void {
    this.#inst(installationId).revoked = true;
    this.#emit(installationId, null, 'installation', { action: 'deleted' });
  }

  createRepository(r: {
    installationId: string;
    fullName: string;
    defaultBranch?: string;
    visibility?: 'public' | 'private' | 'internal';
    files: Record<string, string>;
  }): RepoRef & { headSha: string } {
    const inst = this.#inst(r.installationId);
    const id = String(this.#repoId++);
    const files = new Map<string, FileEntry>();
    for (const [p, c] of Object.entries(r.files)) {
      if (!isSafeRepoPath(p)) throw new Error(`unsafe fixture path ${p}`);
      files.set(p, { content: Buffer.from(c, 'utf8'), mode: '100644' });
    }
    const repo: Repo = {
      id,
      fullName: r.fullName,
      defaultBranch: r.defaultBranch ?? 'main',
      visibility: r.visibility ?? 'private',
      installationId: r.installationId,
      commits: new Map(),
      branches: new Map(),
      protection: new Map(),
      issues: new Map(),
      pulls: new Map(),
      reviews: new Map(),
      collaborators: new Map(),
      checks: [],
      releases: [],
      nextNumber: 1,
    };
    const c = this.#commit(repo, [], files, 'initial commit (fake fixture)');
    repo.branches.set(repo.defaultBranch, c.sha);
    this.#repos.set(id, repo);
    inst.repositories.add(id);
    return { providerRepoId: id, fullName: r.fullName, headSha: c.sha };
  }

  setProtection(providerRepoId: string, branch: string, p: Partial<BranchProtection>): void {
    this.#repo(providerRepoId).protection.set(branch, {
      ...UNPROTECTED,
      protected: true,
      ...p,
      allowForcePush: false,
    });
  }

  /** Provider-side repository permission of a login (who may approve). Unknown logins have `none`. */
  setCollaborator(providerRepoId: string, login: string, permission: RepoPermission): void {
    this.#repo(providerRepoId).collaborators.set(login, permission);
  }

  /** Fails the next `times` calls of `op` ('*' = any operation). */
  injectFault(op: FakeOp | '*', mode: FaultMode, times = 1): void {
    this.#faults.push({ op, mode, remaining: times });
  }

  clearFaults(): void {
    this.#faults.length = 0;
  }

  takeDeliveries(): FakeDelivery[] {
    return this.deliveries.splice(0, this.deliveries.length);
  }

  // ---------------------------------------------------------------------------------------------------------------
  // Simulated actors outside jinxed (humans, CI)

  simulateIssue(
    providerRepoId: string,
    i: { title: string; body: string; labels?: string[]; author?: string },
  ): IssueInfo {
    const repo = this.#repo(providerRepoId);
    const issue = this.#newIssue(repo, { ...i, author: i.author ?? 'octo-human' });
    this.#emitRepo(repo, 'issues', { action: 'opened', issue: { number: issue.number } });
    return this.#issueView(issue);
  }

  simulateIssueUpdate(providerRepoId: string, n: number, p: IssuePatch): IssueInfo {
    const repo = this.#repo(providerRepoId);
    const issue = this.#applyIssue(repo, n, p);
    this.#emitRepo(repo, 'issues', { action: 'edited', issue: { number: n } });
    return issue;
  }

  /** CI result for a commit (the ONLY source of check facts; never claimed by an agent). */
  simulateCheck(
    providerRepoId: string,
    sha: string,
    name: string,
    conclusion: CheckConclusion | 'in_progress',
    source = 'run:fake-ci',
  ): CheckInfo {
    const repo = this.#repo(providerRepoId);
    if (!repo.commits.has(sha)) throw new Error('unknown commit');
    const done = conclusion !== 'in_progress';
    const check: CheckInfo = {
      id: String(++this.#counter),
      name,
      source,
      status: done ? 'completed' : 'in_progress',
      conclusion: done ? conclusion : null,
      sha,
      completedAt: done ? this.#stamp() : null,
    };
    repo.checks.push(check);
    this.#emitRepo(repo, 'check_run', {
      action: done ? 'completed' : 'created',
      check_run: { id: Number(check.id), name, head_sha: sha, status: check.status },
    });
    return check;
  }

  simulateReview(
    providerRepoId: string,
    n: number,
    reviewer: string,
    state: ReviewState,
    sha?: string,
  ): ReviewInfo {
    const repo = this.#repo(providerRepoId);
    const pr = this.#pull(repo, n);
    const r = this.#reviewView(
      repo,
      this.#addReview(repo, pr, reviewer, state, sha ?? this.#head(repo, pr)),
    );
    this.#emitRepo(repo, 'pull_request_review', {
      action: 'submitted',
      review: { id: Number(r.id), commit_id: r.commitSha },
      pull_request: { number: n },
    });
    return r;
  }

  /** A human retargets a PR to another base branch (the merge gate compares the LIVE base). */
  simulateBaseChange(providerRepoId: string, n: number, base: string): void {
    const repo = this.#repo(providerRepoId);
    const pr = this.#pull(repo, n);
    // a new base branch is created at the default branch head (fake fixture convenience)
    if (!repo.branches.has(base)) repo.branches.set(base, repo.branches.get(repo.defaultBranch)!);
    pr.baseBranch = base;
    pr.updatedAt = this.#stamp();
    this.#emitRepo(repo, 'pull_request', this.#prPayload(repo, pr, 'edited'));
  }

  /** A human push (moves a PR head → new SHA; or the base branch → possible conflicts). Bypasses protection. */
  simulatePush(
    providerRepoId: string,
    branch: string,
    changes: Record<string, string | null>,
  ): string {
    const repo = this.#repo(providerRepoId);
    const head = repo.branches.get(branch);
    if (!head) throw new Error('unknown branch');
    const files = new Map(repo.commits.get(head)!.files);
    for (const [p, c] of Object.entries(changes)) {
      if (c === null) files.delete(p);
      else files.set(p, { content: Buffer.from(c, 'utf8'), mode: '100644' });
    }
    const commit = this.#commit(repo, [head], files, 'human push (fake)');
    this.#moveBranch(repo, branch, head, commit.sha);
    return commit.sha;
  }

  // ---------------------------------------------------------------------------------------------------------------
  // Port

  async mintToken(req: TokenRequest, key: KeyUse): Promise<ProviderToken> {
    this.#fault('mintToken', false);
    const inst = this.#installations.get(req.installationId);
    if (!inst || inst.revoked)
      throw new GitProviderError('UNAUTHORIZED', 'installation unavailable');
    const fp = key((m) => FakeGitProvider.fingerprint(m));
    if (fp !== inst.keyFingerprint)
      throw new GitProviderError('UNAUTHORIZED', 'installation key rejected');
    if (!inst.permissions.has(req.permission)) {
      throw new GitProviderError('FORBIDDEN', 'permission not granted to the installation');
    }
    const repos = req.repositories.map((r) => r.providerRepoId);
    if (repos.length === 0 || repos.some((r) => !inst.repositories.has(r))) {
      throw new GitProviderError('FORBIDDEN', 'repository not in the installation');
    }
    const value = `fake-${this.seed}-${++this.#counter}-${randomBytes(8).toString('hex')}-dev-only`;
    const expiresAt = new Date(this.#now().getTime() + FAKE_TOKEN_TTL_MS);
    this.#tokens.set(value, {
      installationId: inst.externalId,
      repositories: repos,
      permission: req.permission,
      expiresAt,
      revoked: false,
    });
    return new ProviderToken(
      value,
      'fake',
      inst.externalId,
      repos,
      req.permission,
      expiresAt,
      this.#now,
    );
  }

  async revokeToken(token: ProviderToken): Promise<void> {
    this.calls.set('revokeToken', (this.calls.get('revokeToken') ?? 0) + 1);
    try {
      const rec = token.use('fake', (v) => this.#tokens.get(v));
      if (rec) rec.revoked = true;
    } catch {
      // already revoked / expired locally: nothing to do
    } finally {
      token.revoke();
    }
  }

  /** Tokens minted and not revoked at the provider (tests: every call revokes its token). */
  liveTokenCount(): number {
    const now = this.#now().getTime();
    return [...this.#tokens.values()].filter((t) => !t.revoked && t.expiresAt.getTime() > now)
      .length;
  }

  async getRepository(o: CallOptions, ref: RepoRef): Promise<RepositoryInfo> {
    const repo = this.#auth(o, ref, 'read');
    return {
      providerRepoId: repo.id,
      fullName: repo.fullName,
      defaultBranch: repo.defaultBranch,
      visibility: repo.visibility,
      archived: false,
    };
  }

  async getBranch(o: CallOptions, ref: RepoRef, branch: string): Promise<BranchInfo | null> {
    const repo = this.#auth(o, ref, 'read');
    const sha = repo.branches.get(branch);
    return sha ? { name: branch, sha } : null;
  }

  async getBranchProtection(
    o: CallOptions,
    ref: RepoRef,
    branch: string,
  ): Promise<BranchProtection> {
    const repo = this.#auth(o, ref, 'read');
    const p = repo.protection.get(branch) ?? UNPROTECTED;
    return { ...p, requiredChecks: [...p.requiredChecks] };
  }

  async readTree(
    o: CallOptions,
    ref: RepoRef,
    sha: string,
    limits: { maxFiles: number; maxBytes: number },
  ): Promise<TreeSnapshot> {
    const repo = this.#auth(o, ref, 'read');
    const c = repo.commits.get(sha);
    if (!c) throw new GitProviderError('NOT_FOUND', 'commit not found');
    const files: TreeSnapshot['files'] = [];
    let bytes = 0;
    let truncated = false;
    for (const path of [...c.files.keys()].sort()) {
      const f = c.files.get(path)!;
      if (files.length >= limits.maxFiles || bytes + f.content.length > limits.maxBytes) {
        truncated = true;
        break;
      }
      bytes += f.content.length;
      files.push({
        path,
        mode: f.mode,
        contentBase64: f.content.toString('base64'),
        size: f.content.length,
      });
    }
    return { sha, files, truncated };
  }

  async compare(o: CallOptions, ref: RepoRef, base: string, head: string): Promise<CompareResult> {
    const repo = this.#auth(o, ref, 'read');
    if (!repo.commits.has(base) || !repo.commits.has(head)) {
      throw new GitProviderError('NOT_FOUND', 'commit not found');
    }
    const mb = this.#mergeBase(repo, base, head);
    return {
      baseSha: base,
      headSha: head,
      mergeBaseSha: mb,
      changedPaths: this.#diff(repo, mb, head),
      aheadBy: this.#distance(repo, head, mb),
      behindBy: this.#distance(repo, base, mb),
    };
  }

  async push(o: CallOptions, ref: RepoRef, req: PushRequest): Promise<PushResult> {
    const repo = this.#auth(o, ref, 'write');
    return this.#mutate('push', () => {
      if (!isSafeBranchName(req.branch))
        throw new GitProviderError('VALIDATION', 'invalid branch name');
      if ((repo.protection.get(req.branch) ?? UNPROTECTED).protected) {
        throw new GitProviderError('PROTECTED_BRANCH', 'branch is protected');
      }
      const current = repo.branches.get(req.branch);
      if (req.createBranch) {
        if (current) throw new GitProviderError('CONFLICT', 'branch already exists');
      } else if (!current) {
        throw new GitProviderError('NOT_FOUND', 'branch not found');
      } else if (current !== req.parentSha) {
        // never a force push: the new commit must build on the current head
        throw new GitProviderError('STALE_PARENT', 'parent is not the branch head', {
          status: 422,
        });
      }
      const parent = repo.commits.get(req.parentSha);
      if (!parent) throw new GitProviderError('VALIDATION', 'unknown parent commit');
      const files = applyChanges(parent.files, req.changes);
      const commit = this.#commit(repo, [parent.sha], files, req.message, req.author);
      if (req.createBranch) {
        repo.branches.set(req.branch, commit.sha);
        this.#emitRepo(repo, 'push', {
          ref: `refs/heads/${req.branch}`,
          before: '0'.repeat(40),
          after: commit.sha,
        });
      } else this.#moveBranch(repo, req.branch, parent.sha, commit.sha);
      return { branch: req.branch, sha: commit.sha, parentSha: parent.sha };
    });
  }

  async listIssues(
    o: CallOptions,
    ref: RepoRef,
    q: { state: 'open' | 'closed' | 'all'; limit: number },
  ): Promise<IssueInfo[]> {
    const repo = this.#auth(o, ref, 'read');
    return [...repo.issues.values()]
      .filter((i) => q.state === 'all' || i.state === q.state)
      .slice(0, q.limit)
      .map((i) => this.#issueView(i));
  }

  async getIssue(o: CallOptions, ref: RepoRef, n: number): Promise<IssueInfo | null> {
    const repo = this.#auth(o, ref, 'read');
    const i = repo.issues.get(n);
    return i ? this.#issueView(i) : null;
  }

  async createIssue(o: CallOptions, ref: RepoRef, c: IssueCreate): Promise<IssueInfo> {
    const repo = this.#auth(o, ref, 'write');
    return this.#mutate('createIssue', () => {
      const issue = this.#newIssue(repo, {
        ...c,
        author: this.#inst(repo.installationId).botLogin,
      });
      this.#emitRepo(repo, 'issues', { action: 'opened', issue: { number: issue.number } });
      return this.#issueView(issue);
    });
  }

  async updateIssue(o: CallOptions, ref: RepoRef, n: number, p: IssuePatch): Promise<IssueInfo> {
    const repo = this.#auth(o, ref, 'write');
    return this.#mutate('updateIssue', () => {
      const i = this.#applyIssue(repo, n, p);
      this.#emitRepo(repo, 'issues', {
        action: p.state === 'closed' ? 'closed' : p.state === 'open' ? 'reopened' : 'edited',
        issue: { number: n },
      });
      return i;
    });
  }

  async commentIssue(
    o: CallOptions,
    ref: RepoRef,
    n: number,
    body: string,
  ): Promise<{ id: string }> {
    const repo = this.#auth(o, ref, 'write');
    return this.#mutate('commentIssue', () => {
      const i = repo.issues.get(n);
      if (!i) throw new GitProviderError('NOT_FOUND', 'issue not found');
      const id = String(++this.#counter);
      i.comments.push({ id, author: this.#inst(repo.installationId).botLogin, body });
      this.#emitRepo(repo, 'issue_comment', { action: 'created', issue: { number: n } });
      return { id };
    });
  }

  async listPulls(
    o: CallOptions,
    ref: RepoRef,
    q: { state: 'open' | 'closed' | 'all'; limit: number },
  ): Promise<PullRequestInfo[]> {
    const repo = this.#auth(o, ref, 'read');
    return [...repo.pulls.values()]
      .filter(
        (p) => q.state === 'all' || (q.state === 'open' ? p.state === 'open' : p.state !== 'open'),
      )
      .slice(0, q.limit)
      .map((p) => this.#pullView(repo, p));
  }

  async getPull(o: CallOptions, ref: RepoRef, n: number): Promise<PullRequestInfo | null> {
    const repo = this.#auth(o, ref, 'read');
    const p = repo.pulls.get(n);
    return p ? this.#pullView(repo, p) : null;
  }

  async createPull(o: CallOptions, ref: RepoRef, c: PullCreate): Promise<PullRequestInfo> {
    const repo = this.#auth(o, ref, 'write');
    return this.#mutate('createPull', () => {
      if (!repo.branches.has(c.head) || !repo.branches.has(c.base) || c.head === c.base) {
        throw new GitProviderError('VALIDATION', 'invalid head/base');
      }
      if ([...repo.pulls.values()].some((p) => p.state === 'open' && p.headBranch === c.head)) {
        throw new GitProviderError('VALIDATION', 'a pull request already exists for this head');
      }
      const n = repo.nextNumber++;
      const pr: Pull = {
        number: n,
        providerPrId: String(++this.#counter),
        title: c.title,
        body: c.body,
        state: 'open',
        headBranch: c.head,
        baseBranch: c.base,
        draft: c.draft ?? false,
        author: this.#inst(repo.installationId).botLogin,
        mergeSha: null,
        mergedHeadSha: null,
        updatedAt: this.#stamp(),
        comments: [],
      };
      repo.pulls.set(n, pr);
      this.#emitRepo(repo, 'pull_request', this.#prPayload(repo, pr, 'opened'));
      return this.#pullView(repo, pr);
    });
  }

  async updatePull(
    o: CallOptions,
    ref: RepoRef,
    n: number,
    p: PullPatch,
  ): Promise<PullRequestInfo> {
    const repo = this.#auth(o, ref, 'write');
    return this.#mutate('updatePull', () => {
      const pr = this.#pull(repo, n);
      if (pr.state === 'merged') throw new GitProviderError('VALIDATION', 'pull request merged');
      if (p.title !== undefined) pr.title = p.title;
      if (p.body !== undefined) pr.body = p.body;
      let action = 'edited';
      if (p.state && p.state !== pr.state) {
        pr.state = p.state;
        action = p.state === 'closed' ? 'closed' : 'reopened';
      }
      pr.updatedAt = this.#stamp();
      this.#emitRepo(repo, 'pull_request', this.#prPayload(repo, pr, action));
      return this.#pullView(repo, pr);
    });
  }

  async listReviews(o: CallOptions, ref: RepoRef, n: number): Promise<ReviewInfo[]> {
    const repo = this.#auth(o, ref, 'read');
    this.#pull(repo, n);
    return (repo.reviews.get(n) ?? []).map((r) => this.#reviewView(repo, r));
  }

  #permissionOf(repo: Repo, login: string): RepoPermission {
    if (login === this.#inst(repo.installationId).botLogin) return 'write';
    return repo.collaborators.get(login) ?? 'none';
  }

  #reviewView(repo: Repo, r: Omit<ReviewInfo, 'reviewerPermission'>): ReviewInfo {
    return { ...r, reviewerPermission: this.#permissionOf(repo, r.reviewer) };
  }

  async createReview(
    o: CallOptions,
    ref: RepoRef,
    n: number,
    r: { commitSha: string; event: ReviewEvent; body: string },
  ): Promise<ReviewInfo> {
    const repo = this.#auth(o, ref, 'write');
    return this.#mutate('createReview', () => {
      const pr = this.#pull(repo, n);
      if (r.commitSha !== this.#head(repo, pr)) {
        throw new GitProviderError('VALIDATION', 'review commit is not the head');
      }
      const state: ReviewState =
        r.event === 'APPROVE'
          ? 'APPROVED'
          : r.event === 'REQUEST_CHANGES'
            ? 'CHANGES_REQUESTED'
            : 'COMMENTED';
      const rv = this.#addReview(
        repo,
        pr,
        this.#inst(repo.installationId).botLogin,
        state,
        r.commitSha,
      );
      this.#emitRepo(repo, 'pull_request_review', {
        action: 'submitted',
        review: { id: Number(rv.id), commit_id: rv.commitSha },
        pull_request: { number: n },
      });
      return this.#reviewView(repo, rv);
    });
  }

  async commentPull(
    o: CallOptions,
    ref: RepoRef,
    n: number,
    body: string,
  ): Promise<{ id: string }> {
    const repo = this.#auth(o, ref, 'write');
    return this.#mutate('commentPull', () => {
      const pr = this.#pull(repo, n);
      const id = String(++this.#counter);
      pr.comments.push({ id, author: this.#inst(repo.installationId).botLogin, body });
      return { id };
    });
  }

  async merge(o: CallOptions, ref: RepoRef, n: number, m: MergeRequest): Promise<MergeResult> {
    const repo = this.#auth(o, ref, 'merge');
    return this.#mutate('merge', () => {
      const pr = this.#pull(repo, n);
      if (pr.state !== 'open') throw new GitProviderError('NOT_MERGEABLE', 'pull request closed');
      const head = this.#head(repo, pr);
      if (m.expectedHeadSha !== head) {
        throw new GitProviderError('HEAD_MOVED', 'head does not match the expected SHA', {
          status: 409,
        });
      }
      const base = repo.branches.get(pr.baseBranch)!;
      const merged = this.#mergedFiles(repo, base, head);
      if (!merged) throw new GitProviderError('NOT_MERGEABLE', 'merge conflict', { status: 405 });
      const prot = repo.protection.get(pr.baseBranch) ?? UNPROTECTED;
      const failed = this.#protectionFailures(repo, pr, prot, head);
      if (failed.length) {
        throw new GitProviderError('NOT_MERGEABLE', `branch protection: ${failed.join(', ')}`, {
          status: 405,
        });
      }
      const parents = m.method === 'merge' ? [base, head] : [base];
      const commit = this.#commit(repo, parents, merged, m.commitTitle);
      pr.state = 'merged';
      pr.mergeSha = commit.sha;
      pr.mergedHeadSha = head;
      pr.updatedAt = this.#stamp();
      // the base branch is protected against pushes, not against the provider's own merge
      repo.branches.set(pr.baseBranch, commit.sha);
      this.#emitRepo(repo, 'pull_request', {
        ...this.#prPayload(repo, pr, 'closed'),
        merged: true,
      });
      this.#emitRepo(repo, 'push', {
        ref: `refs/heads/${pr.baseBranch}`,
        before: base,
        after: commit.sha,
      });
      return { merged: true as const, mergeSha: commit.sha };
    });
  }

  async getMergeStatus(o: CallOptions, ref: RepoRef, n: number): Promise<MergeStatus> {
    const repo = this.#auth(o, ref, 'read');
    const pr = this.#pull(repo, n);
    return {
      merged: pr.state === 'merged',
      mergeSha: pr.mergeSha,
      headSha: this.#head(repo, pr),
      state: pr.state,
    };
  }

  async listChecks(o: CallOptions, ref: RepoRef, sha: string): Promise<CheckInfo[]> {
    const repo = this.#auth(o, ref, 'read');
    return repo.checks.filter((c) => c.sha === sha).map((c) => ({ ...c }));
  }

  async createRelease(o: CallOptions, ref: RepoRef, r: ReleaseCreate): Promise<ReleaseInfo> {
    const repo = this.#auth(o, ref, 'write');
    return this.#mutate('createRelease', () => {
      if (!repo.commits.has(r.targetSha))
        throw new GitProviderError('VALIDATION', 'unknown target');
      if (repo.releases.some((x) => x.tag === r.tag)) {
        throw new GitProviderError('VALIDATION', 'tag exists');
      }
      const rel: ReleaseInfo = {
        id: String(++this.#counter),
        tag: r.tag,
        targetSha: r.targetSha,
        draft: r.draft,
      };
      repo.releases.push(rel);
      return { ...rel };
    });
  }

  // ---------------------------------------------------------------------------------------------------------------
  // internals

  #stamp(): string {
    this.#tick++;
    return this.#now().toISOString();
  }

  #inst(id: string): Installation {
    const i = this.#installations.get(id);
    if (!i) throw new Error('unknown installation');
    return i;
  }

  #repo(id: string): Repo {
    const r = this.#repos.get(id);
    if (!r) throw new Error('unknown repository');
    return r;
  }

  #fault(op: FakeOp, mutation: boolean): 'after' | null {
    const f = this.#faults.find((x) => (x.op === op || x.op === '*') && x.remaining > 0);
    if (!f) return null;
    f.remaining--;
    switch (f.mode) {
      case 'timeout-before':
        throw new GitProviderError('TIMEOUT', 'provider timeout (fake)', { uncertain: mutation });
      case 'unavailable':
        throw new GitProviderError('UNAVAILABLE', 'provider unavailable (fake)', { status: 503 });
      case 'rate-limited':
        throw new GitProviderError('RATE_LIMITED', 'rate limited (fake)', {
          status: 429,
          retryAt: new Date(this.#now().getTime() + 60_000),
        });
      case 'timeout-after':
        return 'after';
    }
  }

  /** Auth + read fault injection. Every call is counted (by operation) for the tests. */
  #auth(o: CallOptions, ref: RepoRef, need: PermissionGroup): Repo {
    const rec = o.token.use('fake', (v) => this.#tokens.get(v));
    if (!rec || rec.revoked) throw new GitProviderError('UNAUTHORIZED', 'bad credentials');
    if (this.#now().getTime() >= rec.expiresAt.getTime()) {
      throw new GitProviderError('UNAUTHORIZED', 'token expired');
    }
    const inst = this.#installations.get(rec.installationId);
    if (!inst || inst.revoked) throw new GitProviderError('UNAUTHORIZED', 'installation revoked');
    if (
      !o.token.covers(ref.providerRepoId, need) ||
      !rec.repositories.includes(ref.providerRepoId)
    ) {
      throw new GitProviderError('FORBIDDEN', 'token does not cover this repository/permission');
    }
    const repo = this.#repos.get(ref.providerRepoId);
    if (!repo || repo.installationId !== inst.externalId) {
      throw new GitProviderError('NOT_FOUND', 'repository not found');
    }
    if (need === 'read') this.#fault('read', false);
    return repo;
  }

  #mutate<T>(op: FakeOp, fn: () => T): T {
    this.calls.set(op, (this.calls.get(op) ?? 0) + 1);
    const after = this.#fault(op, true);
    const out = fn();
    if (after) {
      throw new GitProviderError('TIMEOUT', 'provider timeout after accepting (fake)', {
        uncertain: true,
      });
    }
    return out;
  }

  #commit(
    repo: Repo,
    parents: string[],
    files: Map<string, FileEntry>,
    message: string,
    author = AUTHOR,
  ): Commit {
    this.#tick++;
    const time = Math.floor(this.#now().getTime() / 1000);
    const tree = treeSha(
      new Map([...files].map(([p, f]) => [p, { sha: blobSha(f.content), mode: f.mode }])),
    );
    const sha = commitSha({ tree, parents, author, time, message });
    const c: Commit = { sha, parents, files, time };
    repo.commits.set(sha, c);
    return c;
  }

  #moveBranch(repo: Repo, branch: string, before: string, after: string): void {
    repo.branches.set(branch, after);
    this.#emitRepo(repo, 'push', { ref: `refs/heads/${branch}`, before, after });
    for (const pr of repo.pulls.values()) {
      if (pr.state === 'open' && pr.headBranch === branch) {
        pr.updatedAt = this.#stamp();
        this.#emitRepo(repo, 'pull_request', this.#prPayload(repo, pr, 'synchronize'));
      }
    }
  }

  #head(repo: Repo, pr: Pull): string {
    // a merged PR keeps the head it was merged at (the branch may move later)
    if (pr.state === 'merged' && pr.mergedHeadSha) return pr.mergedHeadSha;
    return repo.branches.get(pr.headBranch)!;
  }

  #pull(repo: Repo, n: number): Pull {
    const p = repo.pulls.get(n);
    if (!p) throw new GitProviderError('NOT_FOUND', 'pull request not found');
    return p;
  }

  #pullView(repo: Repo, p: Pull): PullRequestInfo {
    const head = this.#head(repo, p);
    const base = repo.branches.get(p.baseBranch)!;
    return {
      number: p.number,
      providerPrId: p.providerPrId,
      title: p.title,
      body: p.body,
      state: p.state,
      headBranch: p.headBranch,
      headSha: head,
      baseBranch: p.baseBranch,
      baseSha: base,
      mergeable: p.state === 'open' ? this.#mergedFiles(repo, base, head) !== null : null,
      draft: p.draft,
      author: p.author,
      fromFork: false,
      mergeSha: p.mergeSha,
      updatedAt: p.updatedAt,
    };
  }

  #prPayload(repo: Repo, p: Pull, action: string): Record<string, unknown> {
    return {
      action,
      pull_request: {
        number: p.number,
        head: { sha: this.#head(repo, p), ref: p.headBranch },
        base: { ref: p.baseBranch },
      },
    };
  }

  #newIssue(
    repo: Repo,
    c: { title: string; body: string; labels?: string[]; assignees?: string[]; author: string },
  ): Issue {
    const n = repo.nextNumber++;
    const issue: Issue = {
      number: n,
      providerIssueId: String(++this.#counter),
      title: c.title,
      body: c.body,
      state: 'open',
      labels: [...(c.labels ?? [])],
      assignees: [...(c.assignees ?? [])],
      author: c.author,
      updatedAt: this.#stamp(),
      comments: [],
    };
    repo.issues.set(n, issue);
    return issue;
  }

  #applyIssue(repo: Repo, n: number, p: IssuePatch): IssueInfo {
    const i = repo.issues.get(n);
    if (!i) throw new GitProviderError('NOT_FOUND', 'issue not found');
    if (p.title !== undefined) i.title = p.title;
    if (p.body !== undefined) i.body = p.body;
    if (p.state !== undefined) i.state = p.state;
    if (p.labels !== undefined) i.labels = [...p.labels];
    if (p.assignees !== undefined) i.assignees = [...p.assignees];
    i.updatedAt = this.#stamp();
    return this.#issueView(i);
  }

  #issueView(i: Issue): IssueInfo {
    return {
      number: i.number,
      providerIssueId: i.providerIssueId,
      title: i.title,
      body: i.body,
      state: i.state,
      labels: [...i.labels],
      assignees: [...i.assignees],
      author: i.author,
      updatedAt: i.updatedAt,
    };
  }

  #addReview(repo: Repo, pr: Pull, reviewer: string, state: ReviewState, sha: string) {
    const r: Omit<ReviewInfo, 'reviewerPermission'> = {
      id: String(++this.#counter),
      reviewer,
      state,
      commitSha: sha,
      submittedAt: this.#stamp(),
    };
    const list = repo.reviews.get(pr.number) ?? [];
    list.push(r);
    repo.reviews.set(pr.number, list);
    return r;
  }

  #protectionFailures(repo: Repo, pr: Pull, prot: BranchProtection, head: string): string[] {
    const out: string[] = [];
    for (const name of prot.requiredChecks) {
      // latest per source (re-runs supersede), every source green
      const bySource = new Map<string, CheckInfo>();
      for (const c of repo.checks) if (c.sha === head && c.name === name) bySource.set(c.source, c);
      const all = [...bySource.values()];
      if (all.length === 0 || all.some((c) => c.conclusion !== 'success')) {
        out.push(`required check ${name} not successful`);
      }
    }
    if (prot.requiredApprovals > 0) {
      const latestBy = new Map<string, Omit<ReviewInfo, 'reviewerPermission'>>();
      for (const r of repo.reviews.get(pr.number) ?? []) latestBy.set(r.reviewer, r);
      const approvals = [...latestBy.values()].filter(
        (r) =>
          r.state === 'APPROVED' &&
          r.commitSha === head &&
          r.reviewer !== pr.author &&
          !r.reviewer.endsWith('[bot]') &&
          APPROVER_PERMISSIONS.includes(this.#permissionOf(repo, r.reviewer)),
      ).length;
      if (approvals < prot.requiredApprovals) out.push('required approvals missing');
    }
    return out;
  }

  #ancestors(repo: Repo, sha: string): Map<string, number> {
    const seen = new Map<string, number>();
    const queue: [string, number][] = [[sha, 0]];
    while (queue.length) {
      const [s, d] = queue.shift()!;
      if (seen.has(s)) continue;
      seen.set(s, d);
      for (const p of repo.commits.get(s)?.parents ?? []) queue.push([p, d + 1]);
    }
    return seen;
  }

  #mergeBase(repo: Repo, a: string, b: string): string {
    const left = this.#ancestors(repo, a);
    let best: string | null = null;
    let bestD = Infinity;
    for (const [s, d] of this.#ancestors(repo, b)) {
      if (left.has(s) && d + left.get(s)! < bestD) {
        best = s;
        bestD = d + left.get(s)!;
      }
    }
    if (!best) throw new GitProviderError('VALIDATION', 'no common history');
    return best;
  }

  #distance(repo: Repo, from: string, to: string): number {
    return this.#ancestors(repo, from).get(to) ?? 0;
  }

  #diff(repo: Repo, from: string, to: string): string[] {
    const a = repo.commits.get(from)!.files;
    const b = repo.commits.get(to)!.files;
    const out = new Set<string>();
    for (const [p, f] of b) {
      const o = a.get(p);
      if (!o || !o.content.equals(f.content) || o.mode !== f.mode) out.add(p);
    }
    for (const p of a.keys()) if (!b.has(p)) out.add(p);
    return [...out].sort();
  }

  /** Three-way merge on file level: null when both sides changed the same path differently. */
  #mergedFiles(repo: Repo, base: string, head: string): Map<string, FileEntry> | null {
    const mb = this.#mergeBase(repo, base, head);
    const baseFiles = repo.commits.get(base)!.files;
    const headFiles = repo.commits.get(head)!.files;
    const ours = new Set(this.#diff(repo, mb, base));
    const theirs = this.#diff(repo, mb, head);
    const out = new Map(baseFiles);
    for (const p of theirs) {
      const h = headFiles.get(p);
      if (ours.has(p)) {
        const b = baseFiles.get(p);
        const same = (!h && !b) || (h && b && h.content.equals(b.content) && h.mode === b.mode);
        if (!same) return null;
        continue;
      }
      if (h) out.set(p, h);
      else out.delete(p);
    }
    return out;
  }

  #emitRepo(repo: Repo, event: string, payload: Record<string, unknown>): void {
    this.#emit(repo.installationId, repo, event, payload);
  }

  #emit(
    installationId: string,
    repo: Repo | null,
    event: string,
    payload: Record<string, unknown>,
  ): void {
    const inst = this.#installations.get(installationId);
    if (!inst?.webhookSecret) return;
    const body = Buffer.from(
      JSON.stringify({
        ...payload,
        installation: { id: Number(installationId) || installationId },
        ...(repo ? { repository: { id: Number(repo.id), full_name: repo.fullName } } : {}),
        sender: { login: 'fake-provider' },
      }),
    );
    const ts = Math.floor(this.#now().getTime() / 1000);
    const deliveryId = `fake-${this.seed}-${String(++this.#counter).padStart(6, '0')}`;
    const sig = hmacHex(inst.webhookSecret, Buffer.concat([Buffer.from(`${ts}.`), body]));
    const d: FakeDelivery = {
      deliveryId,
      event,
      body,
      headers: {
        'content-type': 'application/json',
        'x-jinxed-fake-delivery': deliveryId,
        'x-jinxed-fake-event': event,
        'x-jinxed-fake-timestamp': String(ts),
        'x-jinxed-fake-signature': `sha256=${sig}`,
      },
    };
    this.deliveries.push(d);
    if (this.#deliver) void this.#deliver(d);
  }
}

function applyChanges(base: Map<string, FileEntry>, changes: FileChange[]): Map<string, FileEntry> {
  const out = new Map(base);
  const seen = new Set<string>();
  for (const c of changes) {
    if (!isSafeRepoPath(c.path)) throw new GitProviderError('VALIDATION', 'unsafe path');
    if (seen.has(c.path)) throw new GitProviderError('VALIDATION', 'duplicate path');
    seen.add(c.path);
    if (c.contentBase64 === null) out.delete(c.path);
    else
      out.set(c.path, {
        content: Buffer.from(c.contentBase64, 'base64'),
        mode: c.mode ?? '100644',
      });
  }
  // a path cannot be both a file and a directory
  const paths = [...out.keys()];
  const set = new Set(paths);
  for (const p of paths) {
    const segs = p.split('/');
    for (let i = 1; i < segs.length; i++) {
      if (set.has(segs.slice(0, i).join('/'))) {
        throw new GitProviderError('VALIDATION', 'file/directory conflict');
      }
    }
  }
  return out;
}
