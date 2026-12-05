import { describe, expect, it } from 'vitest';
import { checkInjectedExecutors, ExecutorRefusal } from '@jinxed/action-broker';
import { FakeGitProvider, GitProviderError } from '@jinxed/git-provider';
import { JinxedError } from '@jinxed/contracts';
import { FakeSecretBroker } from '@jinxed/secret-broker';
import {
  branchResource,
  issueResource,
  numberOf,
  parseResource,
  prResource,
  releaseResource,
  repoResource,
  toRefusal,
} from './access';
import { gitExecutors } from './executors';

const R = '0f0e0d0c-0b0a-4908-8706-050403020100';

describe('canonical git resource ids', () => {
  it('round-trips every kind and refuses anything else', () => {
    expect(parseResource(repoResource(R))).toEqual({ repositoryId: R, kind: 'repo', value: null });
    expect(parseResource(branchResource(R, 'jinxed/task-x'))).toEqual({
      repositoryId: R,
      kind: 'branch',
      value: 'jinxed/task-x',
    });
    expect(numberOf(parseResource(issueResource(R, 7)), 'issue')).toBe(7);
    expect(numberOf(parseResource(prResource(R, 12)), 'pr')).toBe(12);
    expect(parseResource(releaseResource(R, 'v1.2.3')).value).toBe('v1.2.3');
    for (const bad of ['git:not-a-uuid', `GIT:${R}`, `git:${R}/tag/x`, `git:${R.toUpperCase()}`]) {
      expect(() => parseResource(bad)).toThrow(ExecutorRefusal);
    }
    expect(() => numberOf(parseResource(prResource(R, 1)), 'issue')).toThrow(ExecutorRefusal);
    expect(() => numberOf(parseResource(`git:${R}/pr/01`), 'pr')).toThrow(ExecutorRefusal);
  });
});

describe('provider / secret errors → executor refusals (fail closed, uncertainty named)', () => {
  it('maps each class', () => {
    const uncertain = toRefusal(new GitProviderError('TIMEOUT', 't', { uncertain: true }));
    expect(uncertain).toMatchObject({
      reason: 'PROVIDER_OUTCOME_UNCERTAIN',
      details: { reasons: ['PROVIDER_TIMEOUT'] },
    });
    expect(toRefusal(new GitProviderError('CONFLICT', 'c'))).toMatchObject({
      reason: 'PROVIDER_CONFLICT',
    });
    expect(
      toRefusal(new JinxedError('FORBIDDEN', 'x', { reason: 'PURPOSE_NOT_ALLOWED' })),
    ).toMatchObject({ reason: 'SECRET_PURPOSE_NOT_ALLOWED' });
    expect(toRefusal(new JinxedError('FORBIDDEN', 'x', { reason: 'not a code' }))).toMatchObject({
      reason: 'SECRET_DENIED',
    });
    const other = new Error('db');
    expect(toRefusal(other)).toBe(other);
  });
});

describe('executor map', () => {
  it('covers exactly the WP-10 provider actions and passes the broker injection check', () => {
    const map = gitExecutors({
      providers: { fake: new FakeGitProvider() },
      secrets: new FakeSecretBroker(),
    });
    expect(Object.keys(map).sort()).toEqual([
      'git.branch.push',
      'issue.comment',
      'issue.create',
      'issue.update',
      'pr.comment',
      'pr.create',
      'pr.merge',
      'pr.update',
      'release.create',
      'review.publish',
    ]);
    expect(Object.isFrozen(map)).toBe(true);
    expect(() => checkInjectedExecutors(map)).not.toThrow();
    for (const e of Object.values(map)) expect(e.id).toMatch(/^git\.provider\.[a-z.]+$/);
  });
});
