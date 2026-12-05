import {
  APPROVER_PERMISSIONS,
  protectedPathHits,
  type CheckInfo,
  type ReviewInfo,
} from '@jinxed/git-provider';

/**
 * Pull Request Manager domain rules (spec §10.3, T-014/T-016/T-017, ADR-0024): the merge gate as a PURE function over
 * facts the caller loaded from the database (verification, registry) and from the provider (head, checks, reviews,
 * protection, diff). Nothing here is claimed by an agent: CI facts come from the provider, verification from the WP-08
 * run bound to the head SHA. Every missing fact blocks (fail closed). The gate is evaluated before an approval is
 * requested AND again by the merge executor right before the provider call; the database re-checks the bindings.
 */
export const MERGE_BLOCK_REASONS = [
  'REPOSITORY_NOT_ACTIVE',
  'PR_NOT_OPEN',
  'PR_DRAFT',
  'PR_FROM_FORK',
  'PR_NOT_TASK_BRANCH',
  'STALE_HEAD_SHA',
  'TARGET_BRANCH_NOT_ALLOWED',
  'BASE_BRANCH_CHANGED',
  'MERGEABILITY_UNKNOWN',
  'MERGE_CONFLICT',
  'DIFF_UNAVAILABLE',
  'PROTECTED_PATH_CHANGED',
  'BRANCH_PROTECTION_UNAVAILABLE',
  'CI_NO_CHECKS',
  'CI_REQUIRED_CHECK_MISSING',
  'CI_PENDING',
  'CI_FAILED',
  'CHANGES_REQUESTED',
  'APPROVALS_MISSING',
  'VERIFICATION_MISSING',
  'VERIFICATION_NOT_ACCEPTED',
  'VERIFICATION_NOT_AT_HEAD',
  'TREE_UNAVAILABLE',
  'VERIFICATION_TREE_MISMATCH',
  'TASK_NOT_ACCEPTED',
  'MERGE_IN_PROGRESS',
  'ALREADY_MERGED',
] as const;
export type MergeBlockReason = (typeof MERGE_BLOCK_REASONS)[number];

export interface MergeGateFacts {
  expectedHeadSha: string;
  repository: {
    status: 'active' | 'revoked';
    allowedTargetBranches: readonly string[];
    protectedPaths: readonly string[];
    requiredChecks: readonly string[];
    requiredApprovals: number;
  };
  pr: {
    state: 'open' | 'closed' | 'merged';
    headSha: string;
    headBranch: string;
    baseBranch: string;
    draft: boolean;
    fromFork: boolean;
    author: string;
    /** jinxed-side merge bookkeeping (uncertain merges must be reconciled first). */
    mergeState: 'none' | 'requested' | 'uncertain' | 'merged' | 'failed';
  };
  /** Live provider read, right now (null = could not be read → block). */
  provider: {
    headSha: string;
    /** The PR's base branch as the provider reports it NOW (a retarget after review is caught here). */
    baseBranch: string;
    state: 'open' | 'closed' | 'merged';
    mergeable: boolean | null;
    protection: {
      protected: boolean;
      requiredChecks: readonly string[];
      requiredApprovals: number;
    } | null;
    changedPaths: readonly string[] | null;
    checks: readonly CheckInfo[];
    reviews: readonly ReviewInfo[];
    /** treeDigest() of the tree AT the live head, read from the provider (null = unreadable/truncated → block). */
    treeDigest: string | null;
  } | null;
  /** Logins of jinxed's own provider identities (their reviews never count as approvals). */
  botLogins: readonly string[];
  /** WP-08 verification of the PR's task, bound to a head SHA (null = no task / no run). */
  verification: {
    outcome: string | null;
    status: string;
    headSha: string | null;
    /** Server-derived digest of the tree the trusted runner verified (B1: bound at push, re-checked here). */
    treeDigest: string | null;
  } | null;
  task: { state: string } | null;
  /** Task branches only: jinxed merges what it verified on its own task branch (`jinxed/task-<uuid>`). */
  requireTaskBranch: boolean;
}

export interface MergeGateReport {
  eligible: boolean;
  reasons: MergeBlockReason[];
  headSha: string;
  requiredChecks: { name: string; conclusion: string | null; status: string }[];
  approvals: { required: number; valid: string[]; ignored: string[] };
  protectedPathHits: string[];
  verification: {
    headSha: string | null;
    outcome: string | null;
    atHead: boolean;
    treeMatches: boolean;
  };
}

const OK_CONCLUSIONS = new Set(['success', 'neutral', 'skipped']);

export function evaluateMergeGate(f: MergeGateFacts): MergeGateReport {
  const reasons = new Set<MergeBlockReason>();
  const head = f.pr.headSha;
  if (f.repository.status !== 'active') reasons.add('REPOSITORY_NOT_ACTIVE');
  if (f.pr.state === 'merged' || f.pr.mergeState === 'merged') reasons.add('ALREADY_MERGED');
  else if (f.pr.state !== 'open') reasons.add('PR_NOT_OPEN');
  if (f.pr.mergeState === 'requested' || f.pr.mergeState === 'uncertain') {
    reasons.add('MERGE_IN_PROGRESS');
  }
  if (f.pr.draft) reasons.add('PR_DRAFT');
  if (f.pr.fromFork) reasons.add('PR_FROM_FORK');
  if (f.requireTaskBranch && !/^jinxed\/task-[0-9a-f-]{36}$/.test(f.pr.headBranch)) {
    reasons.add('PR_NOT_TASK_BRANCH');
  }
  if (f.expectedHeadSha !== head) reasons.add('STALE_HEAD_SHA');
  if (!f.repository.allowedTargetBranches.includes(f.pr.baseBranch)) {
    reasons.add('TARGET_BRANCH_NOT_ALLOWED');
  }

  const p = f.provider;
  let hits: string[] = [];
  const required = new Set(f.repository.requiredChecks);
  let requiredApprovals = f.repository.requiredApprovals;
  const valid: string[] = [];
  const ignored: string[] = [];
  const reqView: MergeGateReport['requiredChecks'] = [];
  if (!p) {
    reasons.add('MERGEABILITY_UNKNOWN');
    reasons.add('DIFF_UNAVAILABLE');
    reasons.add('BRANCH_PROTECTION_UNAVAILABLE');
    reasons.add('TREE_UNAVAILABLE');
  } else {
    if (p.headSha !== head || p.headSha !== f.expectedHeadSha) reasons.add('STALE_HEAD_SHA');
    if (p.state === 'merged') reasons.add('ALREADY_MERGED');
    else if (p.state !== 'open') reasons.add('PR_NOT_OPEN');
    // review round 1 minor 7: the LIVE base decides (a retarget after review never merges into another branch)
    if (p.baseBranch !== f.pr.baseBranch) reasons.add('BASE_BRANCH_CHANGED');
    if (!f.repository.allowedTargetBranches.includes(p.baseBranch)) {
      reasons.add('TARGET_BRANCH_NOT_ALLOWED');
    }
    if (p.mergeable === null) reasons.add('MERGEABILITY_UNKNOWN');
    else if (!p.mergeable) reasons.add('MERGE_CONFLICT');
    if (p.changedPaths === null) reasons.add('DIFF_UNAVAILABLE');
    else {
      hits = protectedPathHits(p.changedPaths, f.repository.protectedPaths);
      if (hits.length) reasons.add('PROTECTED_PATH_CHANGED');
    }
    if (!p.protection) reasons.add('BRANCH_PROTECTION_UNAVAILABLE');
    else {
      for (const c of p.protection.requiredChecks) required.add(c);
      requiredApprovals = Math.max(requiredApprovals, p.protection.requiredApprovals);
    }
    if (p.treeDigest === null) reasons.add('TREE_UNAVAILABLE');
    // CI: only checks reported by the provider FOR THE HEAD SHA count. Per name, the latest result of EACH source
    // (a CI app's check run — re-runs supersede — or a status context) must be green: one source never masks another
    // (review round 1 minor 1).
    const bySource = new Map<string, CheckInfo>();
    for (const c of p.checks) if (c.sha === head) bySource.set(`${c.name}\u0000${c.source}`, c);
    const byName = new Map<string, CheckInfo[]>();
    for (const c of bySource.values()) byName.set(c.name, [...(byName.get(c.name) ?? []), c]);
    if (byName.size === 0) reasons.add('CI_NO_CHECKS');
    const worst = (cs: CheckInfo[]): CheckInfo =>
      cs.find((c) => c.status !== 'completed') ??
      cs.find((c) => !c.conclusion || !OK_CONCLUSIONS.has(c.conclusion)) ??
      cs[0]!;
    for (const name of [...required].sort()) {
      const cs = byName.get(name);
      const c = cs ? worst(cs) : undefined;
      reqView.push({ name, conclusion: c?.conclusion ?? null, status: c?.status ?? 'missing' });
      if (!c) reasons.add('CI_REQUIRED_CHECK_MISSING');
    }
    for (const c of bySource.values()) {
      if (c.status !== 'completed') reasons.add('CI_PENDING');
      else if (!c.conclusion || !OK_CONCLUSIONS.has(c.conclusion)) reasons.add('CI_FAILED');
    }
    // approvals: the latest DECISIVE review per reviewer (any SHA). Changes requested block until that reviewer
    // approves or the review is dismissed — also when requested at an older SHA (review round 1 minor 6). An approval
    // counts only AT THE HEAD SHA, from a reviewer with write/maintain/admin permission on the repository as the
    // provider reports it (M1), never the author or a jinxed bot identity.
    const latestReview = new Map<string, ReviewInfo>();
    for (const r of p.reviews) {
      if (r.state === 'COMMENTED') continue;
      latestReview.set(r.reviewer, r);
    }
    for (const r of latestReview.values()) {
      if (
        r.reviewer === f.pr.author ||
        f.botLogins.includes(r.reviewer) ||
        r.reviewer.endsWith('[bot]')
      ) {
        continue;
      }
      if (r.state === 'CHANGES_REQUESTED') reasons.add('CHANGES_REQUESTED');
      if (r.state !== 'APPROVED' || r.commitSha !== head) continue; // a new commit invalidates older approvals
      if (r.reviewerPermission && APPROVER_PERMISSIONS.includes(r.reviewerPermission)) {
        valid.push(r.reviewer);
      } else {
        ignored.push(r.reviewer);
      }
    }
    if (valid.length < requiredApprovals) reasons.add('APPROVALS_MISSING');
  }

  const v = f.verification;
  const atHead = !!v && v.headSha === head;
  const treeMatches = !!v && !!v.treeDigest && !!p && p.treeDigest === v.treeDigest;
  if (!v) reasons.add('VERIFICATION_MISSING');
  else {
    if (v.status !== 'DECIDED' || v.outcome !== 'ACCEPTED')
      reasons.add('VERIFICATION_NOT_ACCEPTED');
    if (!atHead) reasons.add('VERIFICATION_NOT_AT_HEAD');
    // B1: the verified tree (server digest bound at push, materialised by the runner) is the tree being merged
    if (!v.treeDigest || (p && p.treeDigest !== null && p.treeDigest !== v.treeDigest)) {
      reasons.add('VERIFICATION_TREE_MISMATCH');
    }
  }
  if (!f.task || !['ACCEPTED', 'APPROVAL_REQUIRED', 'COMPLETED'].includes(f.task.state)) {
    reasons.add('TASK_NOT_ACCEPTED');
  }
  const list = MERGE_BLOCK_REASONS.filter((r) => reasons.has(r));
  return {
    eligible: list.length === 0,
    reasons: list,
    headSha: head,
    requiredChecks: reqView,
    approvals: { required: requiredApprovals, valid: valid.sort(), ignored: ignored.sort() },
    protectedPathHits: hits,
    verification: { headSha: v?.headSha ?? null, outcome: v?.outcome ?? null, atHead, treeMatches },
  };
}

/**
 * PR description (spec §10.3: goal, change, test evidence, risks, rollback hint). Task-derived text is untrusted and
 * bounded; the provider renders Markdown, so the evidence is listed as plain references.
 */
export function buildPullRequestBody(i: {
  goal: string;
  change: string;
  evidence: readonly string[];
  risks: readonly string[];
  rollback: string;
  taskId: string;
  fake: boolean;
}): string {
  const clip = (s: string, n: number) => s.replace(/\r/g, '').slice(0, n);
  const list = (xs: readonly string[]) =>
    xs.length
      ? xs
          .slice(0, 20)
          .map((x) => `- ${clip(x, 300)}`)
          .join('\n')
      : '- none recorded';
  return [
    i.fake ? '> FAKE: created by jinxed against a fake provider / fake harness.' : null,
    `## Goal\n\n${clip(i.goal, 2000)}`,
    `## Change\n\n${clip(i.change, 4000)}`,
    `## Test evidence\n\n${list(i.evidence)}`,
    `## Risks\n\n${list(i.risks)}`,
    `## Rollback\n\n${clip(i.rollback, 1000)}`,
    `---\njinxed task \`${i.taskId}\` — merge only through the jinxed merge gate (verified head SHA, CI, approvals).`,
  ]
    .filter((x): x is string => x !== null)
    .join('\n\n');
}
