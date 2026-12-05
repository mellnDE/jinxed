import { describe, expect, it } from 'vitest';
import type { ReviewInfo } from '@jinxed/git-provider';
import { buildPullRequestBody, evaluateMergeGate, type MergeGateFacts } from './index';

const H1 = 'a'.repeat(40);
const H2 = 'b'.repeat(40);
const BRANCH = 'jinxed/task-0a6e3f55-0000-4000-8000-000000000001';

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
          status: 'completed',
          conclusion: 'success',
          sha: H1,
          completedAt: null,
        },
      ],
      reviews: [{ id: '1', reviewer: 'human', state: 'APPROVED', commitSha: H1, submittedAt: '' }],
    },
    botLogins: ['jinxed-app[bot]'],
    verification: { outcome: 'ACCEPTED', status: 'DECIDED', headSha: H1 },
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
        }),
      ['CHANGES_REQUESTED'],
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
      ['MERGEABILITY_UNKNOWN', 'DIFF_UNAVAILABLE', 'BRANCH_PROTECTION_UNAVAILABLE'],
    ],
    ['target branch', (f) => (f.pr.baseBranch = 'release'), ['TARGET_BRANCH_NOT_ALLOWED']],
    ['not a task branch', (f) => (f.pr.headBranch = 'feature/x'), ['PR_NOT_TASK_BRANCH']],
    ['fork', (f) => (f.pr.fromFork = true), ['PR_FROM_FORK']],
    ['revoked repository', (f) => (f.repository.status = 'revoked'), ['REPOSITORY_NOT_ACTIVE']],
    [
      'verification rejected',
      (f) => (f.verification = { outcome: 'CHANGES_REQUESTED', status: 'DECIDED', headSha: H1 }),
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
