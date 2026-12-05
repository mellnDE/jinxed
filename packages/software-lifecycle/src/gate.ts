import {
  CANDIDATE_TREE_LIMITS,
  treeDigest,
  type GitProvider,
  type ProviderToken,
} from '@jinxed/git-provider';
import {
  evaluateMergeGate,
  type MergeGateFacts,
  type MergeGateReport,
} from '@jinxed/pull-request-manager';
import {
  loadInstallation,
  repoRef,
  type GitScope,
  type PullRequestRow,
  type RepositoryRow,
} from './store';

export interface VerificationFact {
  runId: string;
  status: string;
  outcome: string | null;
  headSha: string | null;
  repositoryId: string | null;
  treeDigest: string | null;
}

/** The latest verification run of a task (the merge gate binds to its candidate head SHA). */
export async function latestVerification(
  s: GitScope,
  taskId: string | null,
): Promise<VerificationFact | null> {
  if (!taskId) return null;
  const r = await s.q.query<{
    id: string;
    status: string;
    outcome: string | null;
    candidate_head_sha: string | null;
    candidate_repository_id: string | null;
    candidate_tree_digest: string | null;
  }>(
    `SELECT id, status, outcome, candidate_head_sha, candidate_repository_id, candidate_tree_digest
     FROM jinxed.verification_runs
     WHERE organization_id = $1 AND project_id = $2 AND subject_task_id = $3
     ORDER BY created_at DESC, round DESC LIMIT 1`,
    [s.organizationId, s.projectId, taskId],
  );
  const v = r.rows[0];
  return v
    ? {
        runId: v.id,
        status: v.status,
        outcome: v.outcome,
        headSha: v.candidate_head_sha,
        repositoryId: v.candidate_repository_id,
        treeDigest: v.candidate_tree_digest,
      }
    : null;
}

export interface GateResult {
  report: MergeGateReport;
  verification: VerificationFact | null;
}

/**
 * Loads every fact of the merge gate: jinxed state from the database and the provider state LIVE (head, state,
 * mergeability, branch protection, diff vs base, checks and reviews at the head). A provider read failure leaves
 * `provider` null → the gate blocks (fail closed).
 */
export async function evaluateGate(
  s: GitScope,
  repo: RepositoryRow,
  pr: PullRequestRow,
  expectedHeadSha: string,
  live: { provider: GitProvider; token: ProviderToken } | null,
): Promise<GateResult> {
  const verification = await latestVerification(s, pr.task_id);
  const installationBot = (await loadInstallation(s, repo.installation_id))?.bot_login ?? null;
  const task = pr.task_id
    ? ((
        await s.q.query<{ state: string }>(
          'SELECT state FROM jinxed.tasks WHERE organization_id = $1 AND project_id = $2 AND id = $3',
          [s.organizationId, s.projectId, pr.task_id],
        )
      ).rows[0] ?? null)
    : null;
  let provider: MergeGateFacts['provider'] = null;
  if (live) {
    try {
      const o = { token: live.token };
      const ref = repoRef(repo);
      const p = await live.provider.getPull(o, ref, pr.number);
      if (p) {
        const [protection, diff, checks, reviews, tree] = await Promise.all([
          live.provider.getBranchProtection(o, ref, p.baseBranch).catch(() => null),
          live.provider.compare(o, ref, p.baseSha, p.headSha).catch(() => null),
          live.provider.listChecks(o, ref, p.headSha),
          live.provider.listReviews(o, ref, pr.number),
          // B1: the tree AT the live head, re-hashed (must be the tree the trusted runner verified)
          live.provider
            .readTree(o, ref, p.headSha, CANDIDATE_TREE_LIMITS)
            .then((t) => (t.truncated ? null : treeDigest(t.files)))
            .catch(() => null),
        ]);
        provider = {
          headSha: p.headSha,
          baseBranch: p.baseBranch,
          treeDigest: tree,
          state: p.state,
          mergeable: p.mergeable,
          protection: protection
            ? {
                protected: protection.protected,
                requiredChecks: protection.requiredChecks,
                requiredApprovals: protection.requiredApprovals,
              }
            : null,
          changedPaths: diff ? diff.changedPaths : null,
          checks,
          reviews,
        };
      }
    } catch {
      provider = null;
    }
  }
  const report = evaluateMergeGate({
    expectedHeadSha,
    repository: {
      status: repo.status,
      allowedTargetBranches: repo.allowed_target_branches,
      protectedPaths: repo.protected_paths,
      requiredChecks: repo.required_checks,
      requiredApprovals: repo.required_approvals,
    },
    pr: {
      state: pr.state,
      headSha: pr.head_sha,
      headBranch: pr.head_branch,
      baseBranch: pr.base_branch,
      draft: pr.draft,
      fromFork: pr.from_fork,
      author: pr.author,
      mergeState: pr.merge_state,
    },
    provider,
    // M1: the installation's own provider identity never approves (besides any `[bot]` login)
    botLogins: installationBot ? [installationBot] : [],
    verification: verification
      ? {
          outcome: verification.outcome,
          status: verification.status,
          headSha: verification.repositoryId === repo.id ? verification.headSha : null,
          treeDigest: verification.repositoryId === repo.id ? verification.treeDigest : null,
        }
      : null,
    task,
    requireTaskBranch: true,
  });
  return { report, verification };
}
