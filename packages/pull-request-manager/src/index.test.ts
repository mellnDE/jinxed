import { describe, expect, it } from 'vitest';
import type { ReviewInfo } from '@jinxed/git-provider';
import { buildPullRequestBody, evaluateMergeGate, type MergeGateFacts } from './index';

const H1 = 'a'.repeat(40);
const H2 = 'b'.repeat(40);
const BRANCH = 'jinxed/task-0a6e3f55-0000-4000-8000-000000000001';
const T1 = 'c'.repeat(64);
const T2 = 'd'.repeat(64);

function facts(over: (f: MergeGateFacts) => void = () => undefined): MergeGateFacts {
  const f: MergeGateFacts = {
    expectedHeadSha: H1,
    repository: {
      status: 'active',
      allowedTargetBranches: ['main'],
      protectedPaths: ['.github/workflows/**', 'policies'],
      requiredChecks: ['ci'],
      requiredApprovals: 1,
    },
    pr: {
      state: 'open',
      headSha: H1,
      headBranch: BRANCH,
      baseBranch: 'main',
      draft: false,
      fromFork: false,
      author: 'jinxed-app[bot]',
      mergeState: 'none',
    },
    provider: {
      headSha: H1,
      state: 'open',
      mergeable: true,
      protection: { protected: true, requiredChecks: ['ci'], requiredApprovals: 1 },
      changedPaths: ['src/a.ts'],
      checks: [
        {
          id: '1',
          name: 'ci',
          source: 'run:ci-app',
          status: 'completed',
          conclusion: 'success',
          sha: H1,
          completedAt: null,
        },
      ],
      reviews: [
        {
          id: '1',
          reviewer: 'human',
          state: 'APPROVED',
          commitSha: H1,
          submittedAt: '',
          reviewerPermission: 'write',
        },
      ],
      baseBranch: 'main',
      treeDigest: T1,
    },
    botLogins: ['jinxed-app[bot]'],
    verification: { outcome: 'ACCEPTED', status: 'DECIDED', headSha: H1, treeDigest: T1 },
    task: { state: 'ACCEPTED' },
    requireTaskBranch: true,
  };
  over(f);
  return f;
}

describe('merge gate (T-014 / T-017)', () => {
  it('eligible only with every fact in place', () => {
    expect(evaluateMergeGate(facts())).toMatchObject({ eligible: true, reasons: [] });
  });

  it.each<[string, (f: MergeGateFacts) => void, string[]]>([
    [
      'CI failed',
      (f) => (f.provider!.checks = [{ ...f.provider!.checks[0]!, conclusion: 'failure' }]),
      ['CI_FAILED'],
    ],
    [
      'CI pending',
      (f) =>
        (f.provider!.checks = [
          { ...f.provider!.checks[0]!, status: 'in_progress', conclusion: null },
        ]),
      ['CI_PENDING'],
    ],
    [
      'no CI at all',
      (f) => (f.provider!.checks = []),
      ['CI_NO_CHECKS', 'CI_REQUIRED_CHECK_MISSING'],
    ],
    [
      'check of an older SHA',
      (f) => (f.provider!.checks = [{ ...f.provider!.checks[0]!, sha: H2 }]),
      ['CI_NO_CHECKS', 'CI_REQUIRED_CHECK_MISSING'],
    ],
    ['missing approval', (f) => (f.provider!.reviews = []), ['APPROVALS_MISSING']],
    [
      'approval by the author / a bot does not count',
      (f) =>
        (f.provider!.reviews = [
          {
            id: '2',
            reviewer: 'jinxed-app[bot]',
            state: 'APPROVED',
            commitSha: H1,
            submittedAt: '',
            reviewerPermission: 'write',
          },
        ]),
      ['APPROVALS_MISSING'],
    ],
    [
      'changes requested at head',
      (f) =>
        (f.provider!.reviews as ReviewInfo[]).push({
          id: '3',
          reviewer: 'other',
          state: 'CHANGES_REQUESTED',
          commitSha: H1,
          submittedAt: '',
          reviewerPermission: 'write',
        }),
      ['CHANGES_REQUESTED'],
    ],
    [
      'M1: an approval of a login without write permission does not count',
      (f) =>
        (f.provider!.reviews = [
          {
            id: '4',
            reviewer: 'drive-by-stranger',
            state: 'APPROVED',
            commitSha: H1,
            submittedAt: '',
            reviewerPermission: 'read',
          },
          {
            id: '5',
            reviewer: 'unknown-login',
            state: 'APPROVED',
            commitSha: H1,
            submittedAt: '',
            reviewerPermission: null,
          },
        ]),
      ['APPROVALS_MISSING'],
    ],
    [
      'minor 6: changes requested at an OLDER sha still block (latest decisive review per reviewer)',
      (f) =>
        (f.provider!.reviews as ReviewInfo[]).push({
          id: '6',
          reviewer: 'maintainer',
          state: 'CHANGES_REQUESTED',
          commitSha: H2,
          submittedAt: '',
          reviewerPermission: 'maintain',
        }),
      ['CHANGES_REQUESTED'],
    ],
    [
      'minor 1: a green status never masks a failing check run of the same name',
      (f) =>
        (f.provider!.checks = [
          { ...f.provider!.checks[0]!, conclusion: 'failure' },
          { ...f.provider!.checks[0]!, id: '2', source: 'status', conclusion: 'success' },
        ]),
      ['CI_FAILED'],
    ],
    [
      'minor 7: the live base branch differs from the mirror',
      (f) => (f.provider!.baseBranch = 'release'),
      ['TARGET_BRANCH_NOT_ALLOWED', 'BASE_BRANCH_CHANGED'],
    ],
    [
      'B1: the tree at the head is not the verified tree',
      (f) => (f.provider!.treeDigest = T2),
      ['VERIFICATION_TREE_MISMATCH'],
    ],
    [
      'B1: the tree at the head is unreadable',
      (f) => (f.provider!.treeDigest = null),
      ['TREE_UNAVAILABLE'],
    ],
    [
      'B1: a verification without a tree digest never unlocks a merge',
      (f) => (f.verification!.treeDigest = null),
      ['VERIFICATION_TREE_MISMATCH'],
    ],
    [
      'protected path',
      (f) => (f.provider!.changedPaths = ['src/a.ts', '.github/workflows/ci.yml']),
      ['PROTECTED_PATH_CHANGED'],
    ],
    ['diff unknown', (f) => (f.provider!.changedPaths = null), ['DIFF_UNAVAILABLE']],
    ['conflict', (f) => (f.provider!.mergeable = false), ['MERGE_CONFLICT']],
    [
      'provider unreadable',
      (f) => (f.provider = null),
      [
        'MERGEABILITY_UNKNOWN',
        'DIFF_UNAVAILABLE',
        'BRANCH_PROTECTION_UNAVAILABLE',
        'TREE_UNAVAILABLE',
      ],
    ],
    [
      'target branch',
      (f) => {
        f.pr.baseBranch = 'release';
        f.provider!.baseBranch = 'release';
      },
      ['TARGET_BRANCH_NOT_ALLOWED'],
    ],
    ['not a task branch', (f) => (f.pr.headBranch = 'feature/x'), ['PR_NOT_TASK_BRANCH']],
    ['fork', (f) => (f.pr.fromFork = true), ['PR_FROM_FORK']],
    ['revoked repository', (f) => (f.repository.status = 'revoked'), ['REPOSITORY_NOT_ACTIVE']],
    [
      'verification rejected',
      (f) =>
        (f.verification = {
          outcome: 'CHANGES_REQUESTED',
          status: 'DECIDED',
          headSha: H1,
          treeDigest: T1,
        }),
      ['VERIFICATION_NOT_ACCEPTED'],
    ],
    ['no verification', (f) => (f.verification = null), ['VERIFICATION_MISSING']],
    [
      'uncertain merge pending reconciliation',
      (f) => (f.pr.mergeState = 'uncertain'),
      ['MERGE_IN_PROGRESS'],
    ],
  ])('%s blocks', (_n, mutate, reasons) => {
    const r = evaluateMergeGate(facts(mutate));
    expect(r.eligible).toBe(false);
    expect(r.reasons).toEqual(reasons);
  });

  it('a re-run of a check supersedes the failed run of the same source', () => {
    const r = evaluateMergeGate(
      facts((f) => {
        const ok = f.provider!.checks[0]!;
        f.provider!.checks = [{ ...ok, id: '0', conclusion: 'failure' }, ok];
      }),
    );
    expect(r).toMatchObject({ eligible: true, reasons: [] });
  });

  it('a dismissed change request no longer blocks; a maintainer approval counts', () => {
    const r = evaluateMergeGate(
      facts((f) => {
        const base = { commitSha: H2, submittedAt: '', reviewerPermission: 'maintain' as const };
        (f.provider!.reviews as ReviewInfo[]).push(
          { ...base, id: '7', reviewer: 'm', state: 'CHANGES_REQUESTED' },
          { ...base, id: '8', reviewer: 'm', state: 'DISMISSED' },
        );
      }),
    );
    expect(r.eligible).toBe(true);
    expect(r.approvals).toEqual({ required: 1, valid: ['human'], ignored: [] });
  });

  it('a new head SHA invalidates verification, CI and approvals of the old one', () => {
    const r = evaluateMergeGate(
      facts((f) => {
        f.pr.headSha = H2;
        f.provider!.headSha = H2;
      }),
    );
    expect(r.reasons).toEqual([
      'STALE_HEAD_SHA',
      'CI_NO_CHECKS',
      'CI_REQUIRED_CHECK_MISSING',
      'APPROVALS_MISSING',
      'VERIFICATION_NOT_AT_HEAD',
    ]);
    // re-requested with the new SHA: verification is still bound to the old head
    const r2 = evaluateMergeGate(
      facts((f) => {
        f.expectedHeadSha = H2;
        f.pr.headSha = H2;
        f.provider!.headSha = H2;
        f.provider!.checks = [
          {
            id: '9',
            name: 'ci',
            source: 'run:ci-app',
            status: 'completed',
            conclusion: 'success',
            sha: H2,
            completedAt: null,
          },
        ];
        (f.provider!.reviews as ReviewInfo[]).push({
          id: '9',
          reviewer: 'human',
          state: 'APPROVED',
          commitSha: H2,
          submittedAt: '',
          reviewerPermission: 'admin',
        });
      }),
    );
    expect(r2.reasons).toEqual(['VERIFICATION_NOT_AT_HEAD']);
  });

  it('the PR body carries goal, change, evidence, risks, rollback and the fake marker', () => {
    const body = buildPullRequestBody({
      goal: 'g',
      change: 'c',
      evidence: ['runner report r1'],
      risks: [],
      rollback: 'revert',
      taskId: 't1',
      fake: true,
    });
    for (const s of [
      'FAKE',
      '## Goal',
      '## Change',
      '## Test evidence',
      '- runner report r1',
      '## Risks',
      '## Rollback',
    ])
      expect(body).toContain(s);
  });
});
