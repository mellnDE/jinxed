import type { PermissionGroup, ProviderToken } from './token';

/**
 * Provider-neutral Git port (spec §10.1, ADR-0024). There is NO provider-specific domain model above this interface:
 * a GitLab merge request maps onto `PullRequestInfo`, GitHub check runs and commit statuses onto `CheckInfo`.
 *
 * Every call carries a scoped `ProviderToken` (minted per repository and permission group). Adapters are untrusted
 * boundary connectors: everything they return (titles, bodies, file contents, logins) is untrusted DATA. Adapters never
 * decide policy; the merge gate, protected paths and approvals are enforced above the port and again by the database.
 */
export type ProviderKind = 'fake' | 'github';

export interface ProviderCapabilities {
  provider: ProviderKind;
  /** `tested` only for the deterministic fake; a real adapter stays `unverified` until its live gate (G10b) passed. */
  status: 'tested-fake' | 'unverified' | 'tested-live';
  /** Provider-side expected-head precondition on merge (GitHub `sha`, GitLab `sha`). */
  atomicExpectedHeadMerge: boolean;
  /** Read-back of the actual merge state (GitHub GET /pulls/{n}/merge). */
  mergeConfirmation: boolean;
  /** Down-scoped per-repository / per-permission installation tokens. */
  scopedTokens: boolean;
  webhookSignature: 'hmac-sha256';
  /** Whether the signature covers a timestamp (replay window) — GitHub: no (delivery-id dedup only). */
  webhookSignedTimestamp: boolean;
  branchProtection: boolean;
  checks: boolean;
  releases: boolean;
  issues: boolean;
  /** Force push is never offered by the port (spec §10.1); kept as an explicit flag for the capability matrix. */
  forcePush: false;
}

export interface RepoRef {
  /** Canonical provider repository id (GitHub numeric id as string). */
  providerRepoId: string;
  /** `owner/name` — used for URLs only, never for authorization. */
  fullName: string;
}

export interface RepositoryInfo {
  providerRepoId: string;
  fullName: string;
  defaultBranch: string;
  visibility: 'public' | 'private' | 'internal';
  archived: boolean;
}

export interface BranchInfo {
  name: string;
  sha: string;
}

export interface BranchProtection {
  protected: boolean;
  requiredChecks: string[];
  requiredApprovals: number;
  /** Approvals are dismissed by new commits (GitHub `dismiss_stale_reviews`). jinxed counts only head-SHA reviews. */
  dismissStaleReviews: boolean;
  allowForcePush: boolean;
}

export interface TreeFile {
  path: string;
  /** 100644 regular, 100755 executable. Symlinks/submodules are never materialised (refused by the snapshot). */
  mode: '100644' | '100755';
  contentBase64: string;
  size: number;
}

export interface TreeSnapshot {
  sha: string;
  files: TreeFile[];
  truncated: boolean;
}

export interface FileChange {
  path: string;
  /** null = delete */
  contentBase64: string | null;
  mode?: '100644' | '100755';
}

export interface PushRequest {
  branch: string;
  /** The commit the new commit builds on; must equal the branch head (or the base for a new branch). */
  parentSha: string;
  /** true = the branch does not exist yet and is created at the new commit. */
  createBranch: boolean;
  changes: FileChange[];
  message: string;
  author: { name: string; email: string };
}

export interface PushResult {
  branch: string;
  sha: string;
  parentSha: string;
}

export interface CompareResult {
  baseSha: string;
  headSha: string;
  mergeBaseSha: string;
  changedPaths: string[];
  aheadBy: number;
  behindBy: number;
}

export type IssueState = 'open' | 'closed';

export interface IssueInfo {
  number: number;
  providerIssueId: string;
  title: string;
  body: string;
  state: IssueState;
  labels: string[];
  assignees: string[];
  author: string;
  updatedAt: string;
}

export interface IssueCreate {
  title: string;
  body: string;
  labels?: string[];
  assignees?: string[];
}

export interface IssuePatch {
  title?: string;
  body?: string;
  state?: IssueState;
  labels?: string[];
  assignees?: string[];
}

export type PullState = 'open' | 'closed' | 'merged';

export interface PullRequestInfo {
  number: number;
  providerPrId: string;
  title: string;
  body: string;
  state: PullState;
  headBranch: string;
  headSha: string;
  baseBranch: string;
  baseSha: string;
  /** null = provider has not computed it yet */
  mergeable: boolean | null;
  draft: boolean;
  author: string;
  /** Head lives in another repository (fork) → untrusted build context, never secrets. */
  fromFork: boolean;
  mergeSha: string | null;
  updatedAt: string;
}

export interface PullCreate {
  title: string;
  body: string;
  head: string;
  base: string;
  draft?: boolean;
}

export interface PullPatch {
  title?: string;
  body?: string;
  state?: 'open' | 'closed';
}

export type ReviewEvent = 'APPROVE' | 'REQUEST_CHANGES' | 'COMMENT';
export type ReviewState = 'APPROVED' | 'CHANGES_REQUESTED' | 'COMMENTED' | 'DISMISSED';

/** A reviewer's permission on the repository as the PROVIDER reports it (GitHub collaborator permission / role). */
export const REPO_PERMISSIONS = ['admin', 'maintain', 'write', 'triage', 'read', 'none'] as const;
export type RepoPermission = (typeof REPO_PERMISSIONS)[number];
/** Only these count as approvers (review round 1 M1: a drive-by approval of a login without write access is ignored). */
export const APPROVER_PERMISSIONS: readonly RepoPermission[] = ['admin', 'maintain', 'write'];

export interface ReviewInfo {
  id: string;
  reviewer: string;
  state: ReviewState;
  commitSha: string;
  submittedAt: string;
  /** The reviewer's repository permission, resolved by the adapter from the provider (null = unknown → no approver). */
  reviewerPermission: RepoPermission | null;
}

export interface MergeRequest {
  /** ALWAYS sent: the provider must refuse when the head moved (no merge of an unverified commit). */
  expectedHeadSha: string;
  method: 'merge' | 'squash' | 'rebase';
  commitTitle: string;
}

export interface MergeResult {
  merged: true;
  mergeSha: string;
}

export interface MergeStatus {
  merged: boolean;
  mergeSha: string | null;
  /** head SHA of the PR as the provider reports it now */
  headSha: string;
  state: PullState;
}

export type CheckConclusion =
  | 'success'
  | 'failure'
  | 'neutral'
  | 'cancelled'
  | 'skipped'
  | 'timed_out'
  | 'action_required'
  | 'stale';

export interface CheckInfo {
  id: string;
  name: string;
  /**
   * Where the result comes from: `run:<app>` (a check run of one CI app; its re-runs supersede each other) or
   * `status` (a legacy commit status context). The gate requires EVERY source reporting a name to be green
   * (review round 1 minor 1: a later green status never masks a failing check run of the same name).
   */
  source: string;
  status: 'queued' | 'in_progress' | 'completed';
  conclusion: CheckConclusion | null;
  sha: string;
  completedAt: string | null;
}

export interface ReleaseCreate {
  tag: string;
  targetSha: string;
  name: string;
  body: string;
  draft: boolean;
}

export interface ReleaseInfo {
  id: string;
  tag: string;
  targetSha: string;
  draft: boolean;
}

/** Installation (App) key access: material never leaves the Secret Broker handle's `use` callback. */
export type KeyUse = <T>(fn: (material: string) => T) => T;

export interface TokenRequest {
  installationId: string;
  repositories: RepoRef[];
  permission: PermissionGroup;
}

export interface CallOptions {
  token: ProviderToken;
  /** Hard per-call timeout (default adapter-specific). A timed-out mutation is `uncertain`. */
  timeoutMs?: number;
}

export interface GitProvider {
  readonly kind: ProviderKind;
  readonly capabilities: ProviderCapabilities;

  /** Mints a short-lived token scoped to the repositories and ONE permission group (never more than installed). */
  mintToken(req: TokenRequest, key: KeyUse): Promise<ProviderToken>;
  /**
   * Revokes the token at the provider (GitHub `DELETE /installation/token`) and locally. Best effort: a failure leaves
   * the token to expire (short TTL); callers never depend on it for correctness.
   */
  revokeToken(token: ProviderToken): Promise<void>;

  getRepository(o: CallOptions, repo: RepoRef): Promise<RepositoryInfo>;
  getBranch(o: CallOptions, repo: RepoRef, branch: string): Promise<BranchInfo | null>;
  getBranchProtection(o: CallOptions, repo: RepoRef, branch: string): Promise<BranchProtection>;
  readTree(
    o: CallOptions,
    repo: RepoRef,
    sha: string,
    limits: { maxFiles: number; maxBytes: number },
  ): Promise<TreeSnapshot>;
  compare(o: CallOptions, repo: RepoRef, baseSha: string, headSha: string): Promise<CompareResult>;
  push(o: CallOptions, repo: RepoRef, req: PushRequest): Promise<PushResult>;

  listIssues(
    o: CallOptions,
    repo: RepoRef,
    q: { state: 'open' | 'closed' | 'all'; limit: number },
  ): Promise<IssueInfo[]>;
  getIssue(o: CallOptions, repo: RepoRef, n: number): Promise<IssueInfo | null>;
  createIssue(o: CallOptions, repo: RepoRef, c: IssueCreate): Promise<IssueInfo>;
  updateIssue(o: CallOptions, repo: RepoRef, n: number, p: IssuePatch): Promise<IssueInfo>;
  commentIssue(o: CallOptions, repo: RepoRef, n: number, body: string): Promise<{ id: string }>;

  listPulls(
    o: CallOptions,
    repo: RepoRef,
    q: { state: 'open' | 'closed' | 'all'; limit: number },
  ): Promise<PullRequestInfo[]>;
  getPull(o: CallOptions, repo: RepoRef, n: number): Promise<PullRequestInfo | null>;
  createPull(o: CallOptions, repo: RepoRef, c: PullCreate): Promise<PullRequestInfo>;
  updatePull(o: CallOptions, repo: RepoRef, n: number, p: PullPatch): Promise<PullRequestInfo>;
  listReviews(o: CallOptions, repo: RepoRef, n: number): Promise<ReviewInfo[]>;
  createReview(
    o: CallOptions,
    repo: RepoRef,
    n: number,
    r: { commitSha: string; event: ReviewEvent; body: string },
  ): Promise<ReviewInfo>;
  commentPull(o: CallOptions, repo: RepoRef, n: number, body: string): Promise<{ id: string }>;
  merge(o: CallOptions, repo: RepoRef, n: number, m: MergeRequest): Promise<MergeResult>;
  /** Read-back of the actual merge state (reconciliation after an uncertain merge). */
  getMergeStatus(o: CallOptions, repo: RepoRef, n: number): Promise<MergeStatus>;

  listChecks(o: CallOptions, repo: RepoRef, sha: string): Promise<CheckInfo[]>;
  createRelease(o: CallOptions, repo: RepoRef, r: ReleaseCreate): Promise<ReleaseInfo>;
}

/** Providers available to one process, by kind. Absent kind → DEPENDENCY_UNAVAILABLE (fail closed). */
export type GitProviderRegistry = Readonly<Partial<Record<ProviderKind, GitProvider>>>;
