import { JinxedError } from '@jinxed/contracts';
import { appendAuditEvent, type AuditDecision } from '@jinxed/audit';
import type { Queryable } from '@jinxed/persistence';
import type {
  CheckInfo,
  IssueInfo,
  PullRequestInfo,
  RepoRef,
  ReviewInfo,
} from '@jinxed/git-provider';
import { issueDedupKey, triage } from '@jinxed/issue-manager';
import { SYSTEM_PRINCIPAL_ID } from '@jinxed/task-engine';

/** A transaction-bound scope of the git lifecycle (RLS applies; actor = current principal). */
export interface GitScope {
  q: Queryable;
  organizationId: string;
  projectId: string;
  actorId: string;
  correlationId?: string | null;
}

export interface InstallationRow {
  id: string;
  organization_id: string;
  project_id: string;
  provider: 'fake' | 'github';
  external_id: string;
  key_secret_name: string;
  webhook_secret_name: string;
  permissions: string[];
  /** The installation's own provider identity (its reviews/comments never count as human approvals). */
  bot_login: string | null;
  status: 'active' | 'revoked';
  version: number;
  created_by: string;
  created_at: Date;
  updated_at: Date;
}

export interface RepositoryRow {
  id: string;
  organization_id: string;
  project_id: string;
  installation_id: string;
  provider: 'fake' | 'github';
  provider_repo_id: string;
  full_name: string;
  default_branch: string;
  visibility: 'public' | 'private' | 'internal';
  allowed_target_branches: string[];
  protected_paths: string[];
  required_checks: string[];
  required_approvals: number;
  issue_task_labels: string[];
  merge_method: 'merge' | 'squash' | 'rebase';
  status: 'active' | 'revoked';
  last_reconciled_at: Date | null;
  version: number;
  created_by: string;
  created_at: Date;
  updated_at: Date;
}

export interface TaskBranchRow {
  id: string;
  repository_id: string;
  task_id: string;
  branch: string;
  base_branch: string;
  base_sha: string;
  head_sha: string;
  created_at: Date;
  updated_at: Date;
}

export interface IssueRow {
  id: string;
  repository_id: string;
  number: number;
  provider_issue_id: string;
  title: string;
  body: string;
  state: 'open' | 'closed';
  labels: string[];
  author: string;
  triage_category: string;
  triage_priority: string;
  confidential: boolean;
  dedup_key: string;
  origin_task_id: string | null;
  provider_updated_at: Date | null;
  synced_at: Date;
  version: number;
  created_at: Date;
  linked_task_id?: string | null;
}

export interface PullRequestRow {
  id: string;
  organization_id: string;
  project_id: string;
  repository_id: string;
  number: number;
  provider_pr_id: string;
  task_id: string | null;
  title: string;
  body: string;
  state: 'open' | 'closed' | 'merged';
  head_branch: string;
  head_sha: string;
  base_branch: string;
  base_sha: string;
  draft: boolean;
  from_fork: boolean;
  author: string;
  mergeable: boolean | null;
  merge_state: 'none' | 'requested' | 'uncertain' | 'merged' | 'failed';
  merge_sha: string | null;
  provider_updated_at: Date | null;
  synced_at: Date;
  version: number;
  created_at: Date;
}

export interface MergeAttemptRow {
  id: string;
  pull_request_id: string;
  expected_head_sha: string;
  verification_run_id: string;
  method: 'merge' | 'squash' | 'rebase';
  status: 'requested' | 'uncertain' | 'merged' | 'failed';
  reason: string | null;
  merge_sha: string | null;
  gate_report: Record<string, unknown>;
  idempotency_key: string;
  requested_by: string;
  version: number;
  created_at: Date;
  updated_at: Date;
}

export interface ReleaseRow {
  id: string;
  repository_id: string;
  tag: string;
  target_sha: string;
  previous_sha: string | null;
  pull_request_ids: string[];
  changelog: string;
  rollback_plan: Record<string, unknown>;
  status: 'draft' | 'published';
  provider_release_id: string | null;
  version: number;
  created_by: string;
  created_at: Date;
  updated_at: Date;
}

/**
 * Runs fn with the SYSTEM principal in the current transaction (review round 1 M2): provider mirrors (issues, PRs,
 * reviews, checks) and merge outcomes are system-written only — RLS refuses them to humans, lease holders and merge
 * requesters. Server code switches here ONLY to record a result the provider has just returned (or a merge intent's
 * bookkeeping after the human's own guarded insert); the original principal is restored afterwards.
 */
export async function asSystemPrincipal<T>(
  s: GitScope,
  fn: (sys: GitScope) => Promise<T>,
): Promise<T> {
  if (s.actorId === SYSTEM_PRINCIPAL_ID) return fn(s);
  const cur = (
    await s.q.query<{ p: string | null }>(
      "SELECT current_setting('jinxed.principal_id', true) AS p",
    )
  ).rows[0]?.p;
  await s.q.query("SELECT set_config('jinxed.principal_id', $1, true)", [SYSTEM_PRINCIPAL_ID]);
  try {
    return await fn({ ...s, actorId: SYSTEM_PRINCIPAL_ID });
  } finally {
    // an aborted transaction rolls back anyway (the restore then fails and is irrelevant)
    await s.q
      .query("SELECT set_config('jinxed.principal_id', $1, true)", [cur ?? ''])
      .catch(() => undefined);
  }
}

export const repoRef = (r: RepositoryRow): RepoRef => ({
  providerRepoId: r.provider_repo_id,
  fullName: r.full_name,
});

export async function loadRepository(
  s: GitScope,
  repositoryId: string,
  opts: { lock?: boolean } = {},
): Promise<RepositoryRow | null> {
  if (!UUID_RE.test(repositoryId)) return null;
  const r = await s.q.query<RepositoryRow>(
    `SELECT * FROM jinxed.git_repositories WHERE organization_id = $1 AND project_id = $2 AND id = $3
     ${opts.lock ? 'FOR SHARE' : ''}`,
    [s.organizationId, s.projectId, repositoryId],
  );
  return r.rows[0] ?? null;
}

export async function requireActiveRepository(
  s: GitScope,
  repositoryId: string,
): Promise<RepositoryRow> {
  const repo = await loadRepository(s, repositoryId, { lock: true });
  if (!repo) throw new JinxedError('NOT_FOUND', 'not found');
  return repo;
}

export async function loadInstallation(
  s: GitScope,
  installationId: string,
): Promise<InstallationRow | null> {
  const r = await s.q.query<InstallationRow>(
    `SELECT * FROM jinxed.git_installations WHERE organization_id = $1 AND project_id = $2 AND id = $3`,
    [s.organizationId, s.projectId, installationId],
  );
  return r.rows[0] ?? null;
}

export async function loadPullRequest(
  s: GitScope,
  where: { id: string } | { repositoryId: string; number: number },
  opts: { lock?: boolean } = {},
): Promise<PullRequestRow | null> {
  if ('id' in where && !UUID_RE.test(where.id)) return null;
  const r = await s.q.query<PullRequestRow>(
    'id' in where
      ? `SELECT * FROM jinxed.git_pull_requests WHERE organization_id = $1 AND project_id = $2 AND id = $3
         ${opts.lock ? 'FOR UPDATE' : ''}`
      : `SELECT * FROM jinxed.git_pull_requests WHERE organization_id = $1 AND project_id = $2
           AND repository_id = $3 AND number = $4 ${opts.lock ? 'FOR UPDATE' : ''}`,
    'id' in where
      ? [s.organizationId, s.projectId, where.id]
      : [s.organizationId, s.projectId, where.repositoryId, where.number],
  );
  return r.rows[0] ?? null;
}

export async function loadIssue(
  s: GitScope,
  where: { id: string } | { repositoryId: string; number: number },
): Promise<IssueRow | null> {
  if ('id' in where && !UUID_RE.test(where.id)) return null;
  const r = await s.q.query<IssueRow>(
    `SELECT i.*, l.task_id AS linked_task_id FROM jinxed.git_issues i
       LEFT JOIN jinxed.git_issue_task_links l ON l.issue_id = i.id
     WHERE i.organization_id = $1 AND i.project_id = $2 AND ${
       'id' in where ? 'i.id = $3' : 'i.repository_id = $3 AND i.number = $4'
     }`,
    'id' in where
      ? [s.organizationId, s.projectId, where.id]
      : [s.organizationId, s.projectId, where.repositoryId, where.number],
  );
  return r.rows[0] ?? null;
}

export async function loadTaskBranch(
  s: GitScope,
  repositoryId: string,
  taskId: string,
): Promise<TaskBranchRow | null> {
  const r = await s.q.query<TaskBranchRow>(
    `SELECT * FROM jinxed.git_task_branches WHERE organization_id = $1 AND project_id = $2
       AND repository_id = $3 AND task_id = $4`,
    [s.organizationId, s.projectId, repositoryId, taskId],
  );
  return r.rows[0] ?? null;
}

const clip = (s: string, n: number) => s.slice(0, n);
const login = (s: string) => clip(s.replace(/[^\x20-\x7e]/g, '?'), 100);

/**
 * Upserts the mirror of a provider issue (untrusted text stored bounded, as data) with the deterministic triage and
 * dedup key. Returns the row and whether it is new.
 */
export async function upsertIssue(
  s: GitScope,
  repo: RepositoryRow,
  i: IssueInfo,
  originTaskId: string | null = null,
): Promise<{ row: IssueRow; created: boolean }> {
  const labels = i.labels.slice(0, 50).map((l) => clip(l, 100));
  const t = triage({ title: i.title, body: i.body, labels });
  const dedup = issueDedupKey({ repositoryId: repo.id, title: i.title });
  const r = await s.q.query<IssueRow & { inserted: boolean }>(
    `INSERT INTO jinxed.git_issues (organization_id, project_id, repository_id, number, provider_issue_id, title, body,
       state, labels, author, triage_category, triage_priority, confidential, dedup_key, origin_task_id,
       provider_updated_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16)
     ON CONFLICT (repository_id, number) DO UPDATE SET title = EXCLUDED.title, body = EXCLUDED.body,
       state = EXCLUDED.state, labels = EXCLUDED.labels, author = EXCLUDED.author,
       triage_category = EXCLUDED.triage_category, triage_priority = EXCLUDED.triage_priority,
       confidential = EXCLUDED.confidential, dedup_key = EXCLUDED.dedup_key,
       provider_updated_at = EXCLUDED.provider_updated_at
       WHERE (jinxed.git_issues.title, jinxed.git_issues.body, jinxed.git_issues.state, jinxed.git_issues.labels,
              jinxed.git_issues.author)
             IS DISTINCT FROM (EXCLUDED.title, EXCLUDED.body, EXCLUDED.state, EXCLUDED.labels, EXCLUDED.author)
     RETURNING *, (xmax = 0) AS inserted`,
    [
      s.organizationId,
      s.projectId,
      repo.id,
      i.number,
      i.providerIssueId,
      clip(i.title, 300),
      clip(i.body, 16_000),
      i.state,
      labels,
      login(i.author),
      t.category,
      t.priority,
      t.confidential,
      dedup,
      originTaskId,
      validDate(i.updatedAt),
    ],
  );
  if (r.rows[0]) return { row: r.rows[0], created: r.rows[0].inserted };
  const cur = await loadIssue(s, { repositoryId: repo.id, number: i.number });
  return { row: cur!, created: false };
}

export async function upsertPullRequest(
  s: GitScope,
  repo: RepositoryRow,
  p: PullRequestInfo,
  taskId: string | null = null,
): Promise<{
  row: PullRequestRow;
  created: boolean;
  headChanged: boolean;
  prevHead: string | null;
}> {
  const prev = await loadPullRequest(
    s,
    { repositoryId: repo.id, number: p.number },
    { lock: true },
  );
  if (!prev) {
    const r = await s.q.query<PullRequestRow>(
      `INSERT INTO jinxed.git_pull_requests (organization_id, project_id, repository_id, number, provider_pr_id,
         task_id, title, body, state, head_branch, head_sha, base_branch, base_sha, draft, from_fork, author,
         mergeable, merge_sha, provider_updated_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19)
       RETURNING *`,
      [
        s.organizationId,
        s.projectId,
        repo.id,
        p.number,
        p.providerPrId,
        taskId ?? (await taskOfBranch(s, repo.id, p.headBranch, p.fromFork)),
        clip(p.title, 300),
        clip(p.body, 20_000),
        p.state,
        clip(p.headBranch, 255),
        p.headSha,
        clip(p.baseBranch, 255),
        p.baseSha,
        p.draft,
        p.fromFork,
        login(p.author),
        p.mergeable,
        p.state === 'merged' ? p.mergeSha : null,
        validDate(p.updatedAt),
      ],
    );
    return { row: r.rows[0]!, created: true, headChanged: false, prevHead: null };
  }
  const nextState = prev.state === 'merged' ? 'merged' : p.state;
  const r = await s.q.query<PullRequestRow>(
    `UPDATE jinxed.git_pull_requests SET title = $4, body = $5, state = $6, head_sha = $7, base_sha = $8,
       base_branch = $9, draft = $10, mergeable = $11, author = $12,
       merge_sha = CASE WHEN merge_state = 'merged' THEN merge_sha ELSE $13 END, provider_updated_at = $14,
       task_id = COALESCE(task_id, $15)
     WHERE organization_id = $1 AND project_id = $2 AND id = $3 RETURNING *`,
    [
      s.organizationId,
      s.projectId,
      prev.id,
      clip(p.title, 300),
      clip(p.body, 20_000),
      nextState,
      p.headSha,
      p.baseSha,
      clip(p.baseBranch, 255),
      p.draft,
      p.mergeable,
      login(p.author),
      p.state === 'merged' ? p.mergeSha : null,
      validDate(p.updatedAt),
      taskId,
    ],
  );
  return {
    row: r.rows[0]!,
    created: false,
    headChanged: prev.head_sha !== p.headSha,
    prevHead: prev.head_sha,
  };
}

/** The task a jinxed task branch belongs to — only when that branch is registered for this repository. */
async function taskOfBranch(
  s: GitScope,
  repositoryId: string,
  branch: string,
  fromFork: boolean,
): Promise<string | null> {
  if (fromFork) return null;
  const r = await s.q.query<{ task_id: string }>(
    `SELECT task_id FROM jinxed.git_task_branches WHERE organization_id = $1 AND project_id = $2
       AND repository_id = $3 AND branch = $4`,
    [s.organizationId, s.projectId, repositoryId, branch],
  );
  return r.rows[0]?.task_id ?? null;
}

/** System reconciler only (RLS): the provider's reviews of a PR. */
export async function upsertReviews(
  s: GitScope,
  pr: PullRequestRow,
  reviews: readonly ReviewInfo[],
): Promise<void> {
  for (const rv of reviews.slice(0, 500)) {
    if (!/^[0-9a-f]{40}$/.test(rv.commitSha) || !/^[A-Za-z0-9_=-]{1,64}$/.test(rv.id)) continue;
    await s.q.query(
      `INSERT INTO jinxed.git_pr_reviews (organization_id, project_id, pull_request_id, provider_review_id, reviewer,
         state, commit_sha, submitted_at, reviewer_permission)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
       ON CONFLICT (pull_request_id, provider_review_id) DO UPDATE SET state = EXCLUDED.state,
         reviewer = EXCLUDED.reviewer, commit_sha = EXCLUDED.commit_sha, submitted_at = EXCLUDED.submitted_at,
         reviewer_permission = EXCLUDED.reviewer_permission, synced_at = now()`,
      [
        s.organizationId,
        s.projectId,
        pr.id,
        rv.id,
        login(rv.reviewer),
        rv.state,
        rv.commitSha,
        validDate(rv.submittedAt) ?? new Date(),
        rv.reviewerPermission,
      ],
    );
  }
}

/** System reconciler only (RLS): latest check per (sha, name, source) — every source of a name is kept (minor 1). */
export async function upsertChecks(
  s: GitScope,
  repo: RepositoryRow,
  checks: readonly CheckInfo[],
): Promise<void> {
  for (const c of checks.slice(0, 500)) {
    if (!/^[0-9a-f]{40}$/.test(c.sha) || c.name.length < 1 || c.name.length > 200) continue;
    await s.q.query(
      `INSERT INTO jinxed.git_checks (organization_id, project_id, repository_id, sha, name, provider_check_id, status,
         conclusion, completed_at, source)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
       ON CONFLICT (repository_id, sha, name, source) DO UPDATE SET provider_check_id = EXCLUDED.provider_check_id,
         status = EXCLUDED.status, conclusion = EXCLUDED.conclusion, completed_at = EXCLUDED.completed_at,
         synced_at = now()`,
      [
        s.organizationId,
        s.projectId,
        repo.id,
        c.sha,
        c.name,
        clip(c.id, 64) || 'unknown',
        c.status,
        c.conclusion,
        c.completedAt ? validDate(c.completedAt) : null,
        CHECK_SOURCE_RE.test(c.source) ? c.source : 'run:unknown',
      ],
    );
  }
}

export async function audit(
  s: GitScope,
  e: {
    action: string;
    resourceId: string;
    decision: AuditDecision;
    reasonCodes?: string[];
    payload?: unknown;
    resourceVersion?: string | number | null;
  },
): Promise<void> {
  await appendAuditEvent(s.q, {
    stream: { kind: 'project', organizationId: s.organizationId, projectId: s.projectId },
    actorId: s.actorId,
    action: e.action,
    resourceId: e.resourceId,
    resourceVersion: e.resourceVersion ?? null,
    decision: e.decision,
    reasonCodes: e.reasonCodes ?? [],
    correlationId: s.correlationId ?? null,
    ...(e.payload !== undefined ? { payload: e.payload } : {}),
  });
}

const CHECK_SOURCE_RE = /^(status|run:[A-Za-z0-9._-]{1,60})$/;

export const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

function validDate(v: string | null | undefined): Date | null {
  if (!v) return null;
  const d = new Date(v);
  return Number.isNaN(d.getTime()) ? null : d;
}
