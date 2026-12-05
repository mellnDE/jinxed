import { ExecutorRefusal, type Executor, type ExecutorContext } from '@jinxed/action-broker';
import {
  CANDIDATE_TREE_LIMITS,
  isSafeRepoPath,
  protectedPathHits,
  SHA_RE,
  taskBranchName,
  treeDigest,
  type FileChange,
} from '@jinxed/git-provider';
import { autonomousIssueProblems, issueDedupKey, triage } from '@jinxed/issue-manager';
import { buildPullRequestBody } from '@jinxed/pull-request-manager';
import {
  call,
  numberOf,
  parseResource,
  withRepoToken,
  type GitRuntime,
  type ParsedResource,
} from './access';
import { evaluateGate } from './gate';
import {
  asSystemPrincipal,
  audit,
  loadIssue,
  loadPullRequest,
  loadRepository,
  loadTaskBranch,
  repoRef,
  upsertIssue,
  upsertPullRequest,
  type GitScope,
  type RepositoryRow,
} from './store';

/**
 * Action Broker executors of the Git lifecycle (ADR-0024). They run INSIDE the broker transaction, after policy,
 * external scope, kill switch, lease and approval were re-checked, and re-check their own preconditions right before
 * the provider call (registry state, task branch, head SHA, merge gate). Any failed precondition is an
 * ExecutorRefusal → audited DENY, nothing executed. Payloads are validated here (the broker only hashes them).
 */
export const MAX_PUSH_FILES = 500;
export const MAX_PUSH_BYTES = 5 * 1024 * 1024;
export const MAX_FILE_BYTES = 1024 * 1024;

const scopeOf = (c: ExecutorContext): GitScope => ({
  q: c.q,
  organizationId: c.organizationId,
  projectId: c.projectId,
  actorId: c.principalId,
  correlationId: c.correlationId ?? null,
});

const str = (v: unknown, max: number, min = 0): string => {
  if (typeof v !== 'string' || v.length < min || v.length > max) {
    throw new ExecutorRefusal('PAYLOAD_INVALID');
  }
  return v;
};
const optStr = (v: unknown, max: number): string | undefined =>
  v === undefined ? undefined : str(v, max);
const strList = (v: unknown, maxItems: number, maxLen: number): string[] => {
  if (v === undefined) return [];
  if (!Array.isArray(v) || v.length > maxItems) throw new ExecutorRefusal('PAYLOAD_INVALID');
  return v.map((x) => str(x, maxLen));
};
const B64_RE = /^[A-Za-z0-9+/]*={0,2}$/;

async function repoOf(s: GitScope, p: ParsedResource): Promise<RepositoryRow> {
  // No row lock: agents may read but never update the registry (RLS hides rows from FOR UPDATE/SHARE). A concurrent
  // revocation is still caught: the token mint re-reads the installation and the DB guards re-check the repository.
  const repo = await loadRepository(s, p.repositoryId);
  if (!repo) throw new ExecutorRefusal('REPOSITORY_NOT_FOUND');
  if (repo.status !== 'active') throw new ExecutorRefusal('REPOSITORY_NOT_ACTIVE');
  return repo;
}

async function taskRepository(s: GitScope, taskId: string): Promise<string | null> {
  const r = await s.q.query<{ repo: string | null }>(
    `SELECT input ->> 'repositoryId' AS repo FROM jinxed.tasks
     WHERE organization_id = $1 AND project_id = $2 AND id = $3`,
    [s.organizationId, s.projectId, taskId],
  );
  return r.rows[0]?.repo ?? null;
}

const AGENT_AUTHOR = { name: 'jinxed agent', email: 'agent@jinxed.invalid' };

function parseChanges(v: unknown): FileChange[] {
  if (!Array.isArray(v) || v.length < 1 || v.length > MAX_PUSH_FILES) {
    throw new ExecutorRefusal('PUSH_CHANGES_INVALID');
  }
  const seen = new Set<string>();
  let total = 0;
  return v.map((c: unknown) => {
    const o = (c && typeof c === 'object' ? c : {}) as Record<string, unknown>;
    if (!isSafeRepoPath(o['path'])) throw new ExecutorRefusal('PUSH_PATH_UNSAFE');
    const path = o['path'];
    if (seen.has(path.toLowerCase())) throw new ExecutorRefusal('PUSH_PATH_DUPLICATE');
    seen.add(path.toLowerCase());
    const content = o['contentBase64'];
    if (content !== null) {
      if (typeof content !== 'string' || !B64_RE.test(content) || content.length % 4 !== 0) {
        throw new ExecutorRefusal('PUSH_CONTENT_INVALID');
      }
      const bytes = (content.length / 4) * 3;
      if (bytes > MAX_FILE_BYTES * 1.01) throw new ExecutorRefusal('PUSH_FILE_TOO_LARGE');
      total += bytes;
    }
    const mode = o['mode'] ?? '100644';
    if (mode !== '100644' && mode !== '100755') throw new ExecutorRefusal('PUSH_MODE_INVALID');
    if (total > MAX_PUSH_BYTES) throw new ExecutorRefusal('PUSH_TOO_LARGE');
    return { path, contentBase64: content as string | null, mode };
  });
}

// ---------------------------------------------------------------------------------------------------------------

function pushExecutor(rt: GitRuntime): Executor {
  return {
    id: 'git.provider.push',
    async run(c) {
      const s = scopeOf(c);
      if (!c.taskId || !c.attemptId) throw new ExecutorRefusal('PUSH_REQUIRES_LEASE');
      const p = parseResource(c.resourceId);
      const branch = taskBranchName(c.taskId);
      if (p.kind !== 'branch' || p.value !== branch) {
        throw new ExecutorRefusal('BRANCH_NOT_TASK_BRANCH');
      }
      const repo = await repoOf(s, p);
      if ((await taskRepository(s, c.taskId)) !== repo.id) {
        throw new ExecutorRefusal('TASK_REPOSITORY_MISMATCH');
      }
      const parentSha = str(c.payload['parentSha'], 40, 40);
      if (!SHA_RE.test(parentSha)) throw new ExecutorRefusal('PAYLOAD_INVALID');
      const message = str(c.payload['message'] ?? `jinxed task ${c.taskId}`, 2000, 1).replace(
        // eslint-disable-next-line no-control-regex -- strip control characters from an untrusted commit message
        /[\u0000-\u0008\u000b-\u001f\u007f]/g,
        '',
      );
      const changes = parseChanges(c.payload['changes']);
      const paths = changes.map((x) => x.path).sort();
      // protected paths (tests, CI, policies…) are never written by an agent push (spec §10.1, T-016)
      const hits = protectedPathHits(paths, repo.protected_paths);
      if (hits.length) {
        throw new ExecutorRefusal('PROTECTED_PATH_CHANGED', 'protected path', {
          reasons: ['PROTECTED_PATH_CHANGED'],
        });
      }
      return withRepoToken(rt, s, repo, 'write', async (provider, token) => {
        const o = { token, timeoutMs: rt.timeoutMs ?? 10_000 };
        const ref = repoRef(repo);
        let row = await loadTaskBranch(s, repo.id, c.taskId!);
        const remote = await call(() => provider.getBranch(o, ref, branch));
        let createBranch = false;
        if (!row) {
          if (remote) throw new ExecutorRefusal('BRANCH_EXISTS_UNTRACKED');
          const base = await call(() => provider.getBranch(o, ref, repo.default_branch));
          if (!base) throw new ExecutorRefusal('BASE_BRANCH_MISSING');
          if (base.sha !== parentSha) throw new ExecutorRefusal('STALE_PARENT');
          await s.q.query(
            `INSERT INTO jinxed.git_task_branches (organization_id, project_id, repository_id, task_id, branch,
               base_branch, base_sha, head_sha, created_by)
             VALUES ($1, $2, $3, $4, $5, $6, $7, $7, $8)`,
            [
              s.organizationId,
              s.projectId,
              repo.id,
              c.taskId,
              branch,
              repo.default_branch,
              base.sha,
              s.actorId,
            ],
          );
          row = await loadTaskBranch(s, repo.id, c.taskId!);
          createBranch = true;
        } else {
          if (row.head_sha !== parentSha) throw new ExecutorRefusal('STALE_PARENT');
          if (!remote || remote.sha !== row.head_sha) throw new ExecutorRefusal('BRANCH_DIVERGED');
        }
        const res = await call(() =>
          provider.push(o, ref, {
            branch,
            parentSha,
            createBranch,
            changes,
            message,
            author: AGENT_AUTHOR,
          }),
        );
        // B1: the server digest of the tree AT the new head, read back from the provider right after the push (the
        // candidate the runner verifies and the merge gate re-checks). Unreadable/truncated → NULL: such a head can
        // never be verified or merged (fail closed), but the push itself is recorded.
        const digest = await provider
          .readTree(o, ref, res.sha, CANDIDATE_TREE_LIMITS)
          .then((t) => (t.truncated ? null : treeDigest(t.files)))
          .catch(() => null);
        await s.q.query(
          `INSERT INTO jinxed.git_pushes (organization_id, project_id, repository_id, task_id, attempt_id, branch,
             parent_sha, new_sha, base_sha, changed_paths, pushed_by, tree_digest)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)`,
          [
            s.organizationId,
            s.projectId,
            repo.id,
            c.taskId,
            c.attemptId,
            branch,
            parentSha,
            res.sha,
            row!.base_sha,
            paths,
            s.actorId,
            digest,
          ],
        );
        return {
          repositoryId: repo.id,
          branch,
          sha: res.sha,
          treeDigest: digest,
          parentSha,
          baseSha: row!.base_sha,
          changedPaths: paths,
          fake: provider.kind === 'fake',
        };
      });
    },
  };
}

function issueCreateExecutor(rt: GitRuntime): Executor {
  return {
    id: 'git.provider.issue.create',
    async run(c) {
      const s = scopeOf(c);
      const p = parseResource(c.resourceId);
      if (p.kind !== 'repo') throw new ExecutorRefusal('RESOURCE_INVALID');
      const repo = await repoOf(s, p);
      const title = str(c.payload['title'], 300, 1);
      const body = str(c.payload['body'] ?? '', 16_000);
      const labels = strList(c.payload['labels'], 20, 100);
      const t = triage({ title, body, labels });
      const dedup = issueDedupKey({ repositoryId: repo.id, title });
      const dup = await s.q.query<{ id: string }>(
        `SELECT id FROM jinxed.git_issues WHERE organization_id = $1 AND project_id = $2 AND repository_id = $3
           AND dedup_key = $4 AND state = 'open' LIMIT 1`,
        [s.organizationId, s.projectId, repo.id, dedup],
      );
      const agent = c.principalKind !== 'human';
      const problems = agent
        ? autonomousIssueProblems({
            reason: optStr(c.payload['reason'], 2000),
            acceptanceCriteria: strList(c.payload['acceptanceCriteria'], 20, 2000),
            component: optStr(c.payload['component'], 200),
            triage: t,
            repositoryVisibility: repo.visibility,
            duplicateOf: dup.rows[0]?.id ?? null,
          })
        : [
            ...(dup.rows[0] ? ['ISSUE_DUPLICATE'] : []),
            ...(t.confidential && repo.visibility === 'public'
              ? ['SECURITY_DETAILS_NOT_PUBLIC']
              : []),
          ];
      if (problems.length) {
        throw new ExecutorRefusal(problems[0]!, 'issue refused', { reasons: problems });
      }
      return withRepoToken(rt, s, repo, 'write', async (provider, token) => {
        const info = await call(() =>
          provider.createIssue({ token }, repoRef(repo), { title, body, labels }),
        );
        const { row } = await asSystemPrincipal(s, (sys) =>
          upsertIssue(sys, repo, info, c.taskId ?? null),
        );
        return {
          repositoryId: repo.id,
          issueId: row.id,
          number: info.number,
          category: t.category,
          fake: provider.kind === 'fake',
        };
      });
    },
  };
}

function issueUpdateExecutor(rt: GitRuntime): Executor {
  return {
    id: 'git.provider.issue.update',
    async run(c) {
      const s = scopeOf(c);
      const p = parseResource(c.resourceId);
      const n = numberOf(p, 'issue');
      const repo = await repoOf(s, p);
      const patch: Record<string, unknown> = {};
      if (c.payload['title'] !== undefined) patch['title'] = str(c.payload['title'], 300, 1);
      if (c.payload['body'] !== undefined) patch['body'] = str(c.payload['body'], 16_000);
      if (c.payload['labels'] !== undefined)
        patch['labels'] = strList(c.payload['labels'], 20, 100);
      if (c.payload['state'] !== undefined) {
        if (c.payload['state'] !== 'open' && c.payload['state'] !== 'closed') {
          throw new ExecutorRefusal('PAYLOAD_INVALID');
        }
        patch['state'] = c.payload['state'];
      }
      if (Object.keys(patch).length === 0) throw new ExecutorRefusal('PAYLOAD_INVALID');
      const cur = await loadIssue(s, { repositoryId: repo.id, number: n });
      if (!cur) throw new ExecutorRefusal('ISSUE_NOT_FOUND');
      if (
        patch['body'] !== undefined &&
        repo.visibility === 'public' &&
        triage({
          title: String(patch['title'] ?? cur.title),
          body: String(patch['body']),
          labels: [],
        }).confidential
      ) {
        throw new ExecutorRefusal('SECURITY_DETAILS_NOT_PUBLIC');
      }
      return withRepoToken(rt, s, repo, 'write', async (provider, token) => {
        const info = await call(() => provider.updateIssue({ token }, repoRef(repo), n, patch));
        const { row } = await asSystemPrincipal(s, (sys) => upsertIssue(sys, repo, info));
        return { repositoryId: repo.id, issueId: row.id, number: n, state: info.state };
      });
    },
  };
}

function commentExecutor(rt: GitRuntime, kind: 'issue' | 'pr'): Executor {
  return {
    id: `git.provider.${kind}.comment`,
    async run(c) {
      const s = scopeOf(c);
      const p = parseResource(c.resourceId);
      const n = numberOf(p, kind);
      const repo = await repoOf(s, p);
      const body = str(c.payload['body'], 10_000, 1);
      if (kind === 'issue') {
        const issue = await loadIssue(s, { repositoryId: repo.id, number: n });
        if (!issue) throw new ExecutorRefusal('ISSUE_NOT_FOUND');
        // no security details in public places (spec §10.2)
        if (
          repo.visibility === 'public' &&
          (issue.confidential || triage({ title: '', body, labels: [] }).confidential)
        ) {
          throw new ExecutorRefusal('SECURITY_DETAILS_NOT_PUBLIC');
        }
      } else if (!(await loadPullRequest(s, { repositoryId: repo.id, number: n }))) {
        throw new ExecutorRefusal('PR_NOT_FOUND');
      }
      return withRepoToken(rt, s, repo, 'write', async (provider, token) => {
        const r = await call(() =>
          kind === 'issue'
            ? provider.commentIssue({ token }, repoRef(repo), n, body)
            : provider.commentPull({ token }, repoRef(repo), n, body),
        );
        return { repositoryId: repo.id, number: n, commentId: r.id };
      });
    },
  };
}

function prCreateExecutor(rt: GitRuntime): Executor {
  return {
    id: 'git.provider.pr.create',
    async run(c) {
      const s = scopeOf(c);
      const p = parseResource(c.resourceId);
      const taskId = c.taskId ?? str(c.payload['taskId'], 36, 36);
      const branch = taskBranchName(taskId);
      if (p.kind !== 'branch' || p.value !== branch) {
        throw new ExecutorRefusal('BRANCH_NOT_TASK_BRANCH');
      }
      const repo = await repoOf(s, p);
      const tb = await loadTaskBranch(s, repo.id, taskId);
      if (!tb) throw new ExecutorRefusal('TASK_BRANCH_MISSING');
      const base = str(c.payload['base'] ?? tb.base_branch, 200, 1);
      if (!repo.allowed_target_branches.includes(base)) {
        throw new ExecutorRefusal('TARGET_BRANCH_NOT_ALLOWED');
      }
      const open = await s.q.query<{ id: string }>(
        `SELECT id FROM jinxed.git_pull_requests WHERE organization_id = $1 AND project_id = $2
           AND repository_id = $3 AND head_branch = $4 AND state = 'open' LIMIT 1`,
        [s.organizationId, s.projectId, repo.id, branch],
      );
      if (open.rows[0]) throw new ExecutorRefusal('PR_EXISTS');
      const title = str(c.payload['title'], 300, 1);
      return withRepoToken(rt, s, repo, 'write', async (provider, token) => {
        const body = buildPullRequestBody({
          goal: str(c.payload['goal'] ?? title, 2000),
          change: str(c.payload['change'] ?? '', 4000),
          evidence: strList(c.payload['evidence'], 20, 300),
          risks: strList(c.payload['risks'], 20, 300),
          rollback: str(c.payload['rollback'] ?? 'Revert the merge commit.', 1000),
          taskId,
          fake: provider.kind === 'fake',
        });
        const info = await call(() =>
          provider.createPull({ token }, repoRef(repo), {
            title,
            body,
            head: branch,
            base,
            draft: c.payload['draft'] === true,
          }),
        );
        const { row } = await asSystemPrincipal(s, (sys) =>
          upsertPullRequest(sys, repo, info, taskId),
        );
        return {
          repositoryId: repo.id,
          pullRequestId: row.id,
          number: info.number,
          headSha: info.headSha,
          fake: provider.kind === 'fake',
        };
      });
    },
  };
}

function prUpdateExecutor(rt: GitRuntime): Executor {
  return {
    id: 'git.provider.pr.update',
    async run(c) {
      const s = scopeOf(c);
      const p = parseResource(c.resourceId);
      const n = numberOf(p, 'pr');
      const repo = await repoOf(s, p);
      const cur = await loadPullRequest(s, { repositoryId: repo.id, number: n });
      if (!cur) throw new ExecutorRefusal('PR_NOT_FOUND');
      if (cur.merge_state === 'requested' || cur.merge_state === 'uncertain') {
        throw new ExecutorRefusal('MERGE_IN_PROGRESS');
      }
      const patch: Record<string, unknown> = {};
      if (c.payload['title'] !== undefined) patch['title'] = str(c.payload['title'], 300, 1);
      if (c.payload['body'] !== undefined) patch['body'] = str(c.payload['body'], 20_000);
      if (c.payload['state'] !== undefined) {
        if (c.payload['state'] !== 'open' && c.payload['state'] !== 'closed') {
          throw new ExecutorRefusal('PAYLOAD_INVALID');
        }
        patch['state'] = c.payload['state'];
      }
      if (Object.keys(patch).length === 0) throw new ExecutorRefusal('PAYLOAD_INVALID');
      return withRepoToken(rt, s, repo, 'write', async (provider, token) => {
        const info = await call(() => provider.updatePull({ token }, repoRef(repo), n, patch));
        const { row } = await asSystemPrincipal(s, (sys) => upsertPullRequest(sys, repo, info));
        return { repositoryId: repo.id, pullRequestId: row.id, number: n, state: info.state };
      });
    },
  };
}

function reviewExecutor(rt: GitRuntime): Executor {
  return {
    id: 'git.provider.review.publish',
    async run(c) {
      const s = scopeOf(c);
      const p = parseResource(c.resourceId);
      const n = numberOf(p, 'pr');
      const repo = await repoOf(s, p);
      const head = c.resourceVersion ?? '';
      if (!SHA_RE.test(head)) throw new ExecutorRefusal('HEAD_SHA_REQUIRED');
      const event = c.payload['event'];
      if (event !== 'COMMENT' && event !== 'REQUEST_CHANGES' && event !== 'APPROVE') {
        throw new ExecutorRefusal('PAYLOAD_INVALID');
      }
      const body = str(c.payload['body'], 20_000, 1);
      return withRepoToken(rt, s, repo, 'write', async (provider, token) => {
        const live = await call(() => provider.getPull({ token }, repoRef(repo), n));
        if (!live) throw new ExecutorRefusal('PR_NOT_FOUND');
        // a review is bound to the commit it reviewed: a moved head invalidates it before it is published
        if (live.headSha !== head) throw new ExecutorRefusal('STALE_HEAD_SHA');
        const r = await call(() =>
          provider.createReview({ token }, repoRef(repo), n, { commitSha: head, event, body }),
        );
        return { repositoryId: repo.id, number: n, reviewId: r.id, commitSha: head, event };
      });
    },
  };
}

const GATE_DB_RE = /MERGE_GATE: ([A-Z_]{2,60})/;

/**
 * Merge INTENT (phase 1). Re-evaluates the full gate with live provider facts, then inserts the merge attempt, whose
 * database guard re-checks verification/CI/approvals at the expected head. The provider merge call itself happens
 * after this transaction committed (GitLifecycleService.performMerge), so an uncertain provider outcome is always
 * recorded and reconciled — never retried blindly.
 */
function mergeExecutor(rt: GitRuntime): Executor {
  return {
    id: 'git.provider.pr.merge',
    async run(c) {
      const s = scopeOf(c);
      if (c.principalKind !== 'human') throw new ExecutorRefusal('MERGE_REQUIRES_HUMAN');
      const p = parseResource(c.resourceId);
      const n = numberOf(p, 'pr');
      const expected = c.resourceVersion ?? '';
      if (!SHA_RE.test(expected)) throw new ExecutorRefusal('EXPECTED_HEAD_REQUIRED');
      const repo = await repoOf(s, p);
      // the mirror row is system-written (M2): the system takes the row lock for this transaction
      const pr = await asSystemPrincipal(s, (sys) =>
        loadPullRequest(sys, { repositoryId: repo.id, number: n }, { lock: true }),
      );
      if (!pr) throw new ExecutorRefusal('PR_NOT_FOUND');
      const method = c.payload['method'] ?? repo.merge_method;
      if (method !== 'merge' && method !== 'squash' && method !== 'rebase') {
        throw new ExecutorRefusal('PAYLOAD_INVALID');
      }
      const gate = await withRepoToken(rt, s, repo, 'read', (provider, token) =>
        evaluateGate(s, repo, pr, expected, { provider, token }),
      );
      if (!gate.report.eligible || !gate.verification) {
        throw new ExecutorRefusal('MERGE_GATE_BLOCKED', 'merge gate blocked', {
          reasons: gate.report.reasons,
        });
      }
      await s.q.query('SAVEPOINT jx_merge_intent');
      let attemptId: string;
      try {
        const ins = await s.q.query<{ id: string }>(
          `INSERT INTO jinxed.git_merge_attempts (organization_id, project_id, pull_request_id, expected_head_sha,
             verification_run_id, method, gate_report, idempotency_key, requested_by)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9) RETURNING id`,
          [
            s.organizationId,
            s.projectId,
            pr.id,
            expected,
            gate.verification.runId,
            method,
            JSON.stringify(gate.report),
            c.idempotencyKey,
            s.actorId,
          ],
        );
        attemptId = ins.rows[0]!.id;
        // bookkeeping of the guarded intent (the PR guard admits it only with this requested attempt)
        await asSystemPrincipal(s, (sys) =>
          sys.q.query(
            `UPDATE jinxed.git_pull_requests SET merge_state = 'requested'
             WHERE organization_id = $1 AND project_id = $2 AND id = $3`,
            [sys.organizationId, sys.projectId, pr.id],
          ),
        );
        await s.q.query('RELEASE SAVEPOINT jx_merge_intent');
      } catch (err) {
        await s.q.query('ROLLBACK TO SAVEPOINT jx_merge_intent');
        const m = GATE_DB_RE.exec(String((err as Error).message));
        if (m) {
          throw new ExecutorRefusal('MERGE_GATE_BLOCKED', 'merge gate blocked (database)', {
            reasons: [m[1]!],
          });
        }
        throw err;
      }
      await audit(s, {
        action: 'git.merge.intent',
        resourceId: `git_merge_attempt:${attemptId}`,
        decision: 'RECORDED',
        payload: { pullRequestId: pr.id, expectedHeadSha: expected },
      });
      return {
        mergeAttemptId: attemptId,
        pullRequestId: pr.id,
        number: n,
        expectedHeadSha: expected,
        verificationRunId: gate.verification.runId,
        phase: 'requested',
      };
    },
  };
}

function releaseExecutor(rt: GitRuntime): Executor {
  return {
    id: 'git.provider.release.create',
    async run(c) {
      const s = scopeOf(c);
      const p = parseResource(c.resourceId);
      if (p.kind !== 'release' || !p.value) throw new ExecutorRefusal('RESOURCE_INVALID');
      const repo = await repoOf(s, p);
      const releaseId = str(c.payload['releaseId'], 36, 36);
      const r = await s.q.query<{
        id: string;
        tag: string;
        target_sha: string;
        changelog: string;
        status: string;
      }>(
        `SELECT id, tag, target_sha, changelog, status FROM jinxed.git_releases
         WHERE organization_id = $1 AND project_id = $2 AND id = $3 AND repository_id = $4 FOR UPDATE`,
        [s.organizationId, s.projectId, releaseId, repo.id],
      );
      const rel = r.rows[0];
      if (!rel || rel.tag !== p.value) throw new ExecutorRefusal('RELEASE_NOT_FOUND');
      if (rel.status !== 'draft') throw new ExecutorRefusal('RELEASE_ALREADY_PUBLISHED');
      return withRepoToken(rt, s, repo, 'write', async (provider, token) => {
        const info = await call(() =>
          provider.createRelease({ token }, repoRef(repo), {
            tag: rel.tag,
            targetSha: rel.target_sha,
            name: rel.tag,
            body: rel.changelog,
            draft: false,
          }),
        );
        await s.q.query(
          `UPDATE jinxed.git_releases SET status = 'published', provider_release_id = $4
           WHERE organization_id = $1 AND project_id = $2 AND id = $3`,
          [s.organizationId, s.projectId, rel.id, info.id],
        );
        return {
          repositoryId: repo.id,
          releaseId: rel.id,
          tag: rel.tag,
          providerReleaseId: info.id,
        };
      });
    },
  };
}

/** The executor map handed to the Action Broker (BrokerDeps.executors). */
export function gitExecutors(rt: GitRuntime): Readonly<Record<string, Executor>> {
  return Object.freeze({
    'git.branch.push': pushExecutor(rt),
    'issue.create': issueCreateExecutor(rt),
    'issue.update': issueUpdateExecutor(rt),
    'issue.comment': commentExecutor(rt, 'issue'),
    'pr.create': prCreateExecutor(rt),
    'pr.update': prUpdateExecutor(rt),
    'pr.comment': commentExecutor(rt, 'pr'),
    'review.publish': reviewExecutor(rt),
    'pr.merge': mergeExecutor(rt),
    'release.create': releaseExecutor(rt),
  });
}
