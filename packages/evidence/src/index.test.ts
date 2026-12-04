import { describe, expect, it } from 'vitest';
import type { AdversarialReviewReport } from '@jinxed/contracts';
import { claimsSupported, deriveClaims } from './index';

const H = 'a'.repeat(64);
const art = {
  ref: 'artifact:11111111-1111-4111-8111-111111111111',
  versionId: '11111111-1111-4111-8111-111111111111',
  sha256: H,
  name: 'r.txt',
};
const review = (
  verdict: 'supported' | 'contradicted' | 'insufficient',
  refs: string[],
): AdversarialReviewReport => ({
  schemaVersion: 1,
  kind: 'adversarial_review',
  runId: '22222222-2222-4222-8222-222222222222',
  candidateDigest: H,
  blindLockHash: null,
  findings: [{ criterion: 0, verdict, evidenceRefs: refs }],
  overall: verdict === 'supported' ? 'PASS' : 'FAIL',
  reasonCodes: [],
});

describe('claim derivation', () => {
  it('general: supported only with a candidate artifact as evidence', () => {
    const ok = deriveClaims({
      kind: 'general',
      criteria: ['c'],
      artifacts: [art],
      runner: [],
      expectedChecks: 0,
      adversarial: review('supported', [art.ref]),
    });
    expect(ok.claims[0]!.status).toBe('supported');
    expect(ok.evidence).toHaveLength(1);
    expect(claimsSupported('general', ok.claims)).toBe(true);
    // a ref the candidate does not contain (guessed / foreign artifact) is not evidence
    const foreign = deriveClaims({
      kind: 'general',
      criteria: ['c'],
      artifacts: [art],
      runner: [],
      expectedChecks: 0,
      adversarial: review('supported', ['artifact:33333333-3333-4333-8333-333333333333']),
    });
    expect(foreign.claims[0]!.status).toBe('insufficient');
    expect(claimsSupported('general', foreign.claims)).toBe(false);
    // no review at all: insufficient (missing evidence never passes)
    const none = deriveClaims({
      kind: 'general',
      criteria: ['c'],
      artifacts: [art],
      runner: [],
      expectedChecks: 0,
      adversarial: null,
    });
    expect(none.claims[0]!.status).toBe('insufficient');
    expect(
      deriveClaims({
        kind: 'general',
        criteria: ['c'],
        artifacts: [art],
        runner: [],
        expectedChecks: 0,
        adversarial: review('contradicted', [art.ref]),
      }).claims[0]!.status,
    ).toBe('contradicted');
  });

  it('software: verified only when every baseline check exited 0', () => {
    const r = (exitCode: number | null) => ({
      reportId: 'r1',
      reportHash: H,
      checkName: 'unit',
      checkKind: 'test' as const,
      exitCode,
    });
    expect(
      deriveClaims({
        kind: 'software',
        criteria: ['c'],
        artifacts: [],
        runner: [r(0)],
        expectedChecks: 1,
        adversarial: null,
      }).claims[0]!.status,
    ).toBe('verified');
    expect(
      deriveClaims({
        kind: 'software',
        criteria: ['c'],
        artifacts: [],
        runner: [r(1)],
        expectedChecks: 1,
        adversarial: null,
      }).claims[0]!.status,
    ).toBe('contradicted');
    expect(
      deriveClaims({
        kind: 'software',
        criteria: ['c'],
        artifacts: [],
        runner: [r(null)],
        expectedChecks: 1,
        adversarial: null,
      }).claims[0]!.status,
    ).toBe('contradicted');
    // a missing check report is never a pass
    expect(
      deriveClaims({
        kind: 'software',
        criteria: ['c'],
        artifacts: [],
        runner: [r(0)],
        expectedChecks: 2,
        adversarial: null,
      }).claims[0]!.status,
    ).toBe('contradicted');
    expect(
      deriveClaims({
        kind: 'software',
        criteria: ['c'],
        artifacts: [],
        runner: [],
        expectedChecks: 0,
        adversarial: null,
      }).claims[0]!.status,
    ).toBe('contradicted');
  });
});
