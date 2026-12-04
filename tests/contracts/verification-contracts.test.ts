import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  AdversarialReviewReport,
  ArbitrationVerdict,
  BlindReviewReport,
  isValid,
  RunnerCheckReport,
} from '@jinxed/contracts';

// WP-08: verification contracts v1 (additive). Reports carry no identity, approval, trust or provenance field: a
// reviewer cannot claim to be someone else, a worker cannot ship a "trusted" test result, an arbiter cannot widen
// its verdict beyond one run + bundle hash.
const FIX = join(import.meta.dirname, 'fixtures', 'v1');
const load = async (n: string) =>
  JSON.parse(await readFile(join(FIX, `${n}.json`), 'utf8')) as Record<string, unknown>;

describe('BlindReviewReport v1', () => {
  it.each([
    ['reviewerId', (r: Record<string, unknown>) => ({ ...r, reviewerId: 'x' })],
    ['trust', (r: Record<string, unknown>) => ({ ...r, trust: 'trusted' })],
    ['executionOutput', (r: Record<string, unknown>) => ({ ...r, executionOutput: 'leaked' })],
    ['no checks', (r: Record<string, unknown>) => ({ ...r, criteriaChecks: [] })],
    [
      'criterion out of range',
      (r: Record<string, unknown>) => ({
        ...r,
        criteriaChecks: [{ criterion: 50, check: 'x' }],
      }),
    ],
    ['bad snapshot hash', (r: Record<string, unknown>) => ({ ...r, snapshotHash: 'abc' })],
  ])('rejects %s', async (_n, mutate) => {
    const r = await load('BlindReviewReport');
    expect(isValid(BlindReviewReport, r)).toBe(true);
    expect(isValid(BlindReviewReport, mutate(r))).toBe(false);
  });
});

describe('AdversarialReviewReport v1', () => {
  it.each([
    ['approved flag', (r: Record<string, unknown>) => ({ ...r, approved: true })],
    [
      'unknown verdict',
      (r: Record<string, unknown>) => ({
        ...r,
        findings: [{ criterion: 0, verdict: 'verified', evidenceRefs: [] }],
      }),
    ],
    [
      'non-artifact evidence ref',
      (r: Record<string, unknown>) => ({
        ...r,
        findings: [
          { criterion: 0, verdict: 'supported', evidenceRefs: ['https://evil.example/x'] },
        ],
      }),
    ],
  ])('rejects %s', async (_n, mutate) => {
    const r = await load('AdversarialReviewReport');
    expect(isValid(AdversarialReviewReport, r)).toBe(true);
    expect(isValid(AdversarialReviewReport, mutate(r))).toBe(false);
  });
});

describe('ArbitrationVerdict v1', () => {
  it.each([
    [
      'an outcome outside the arbiter decisions',
      (r: Record<string, unknown>) => ({
        ...r,
        decision: 'ACCEPTED_OVERRIDE_GATES',
      }),
    ],
    ['a policy override field', (r: Record<string, unknown>) => ({ ...r, overridePolicy: true })],
    ['several runs', (r: Record<string, unknown>) => ({ ...r, runId: [r.runId] })],
  ])('rejects %s', async (_n, mutate) => {
    const r = await load('ArbitrationVerdict');
    expect(isValid(ArbitrationVerdict, r)).toBe(true);
    expect(isValid(ArbitrationVerdict, mutate(r))).toBe(false);
  });
});

describe('RunnerCheckReport v1', () => {
  it.each([
    [
      'a "passed" claim instead of an exit code',
      (r: Record<string, unknown>) => {
        const { exitCode: _e, ...rest } = r;
        return { ...rest, passed: true };
      },
    ],
    [
      'an unknown check kind',
      (r: Record<string, unknown>) => ({
        ...r,
        check: { name: 'x', kind: 'vibes' },
      }),
    ],
    ['exit code > 255', (r: Record<string, unknown>) => ({ ...r, exitCode: 256 })],
  ])('rejects %s', async (_n, mutate) => {
    const r = await load('RunnerCheckReport');
    expect(isValid(RunnerCheckReport, r)).toBe(true);
    expect(isValid(RunnerCheckReport, mutate(r))).toBe(false);
  });
});
