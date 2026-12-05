import { describe, expect, it } from 'vitest';
import type { AdversarialReviewReport, IndependenceProfile } from '@jinxed/contracts';
import {
  claimsSupported,
  deriveClaims,
  independenceSatisfied,
  type RunIndependence,
} from './index';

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

  it('software: verified only when every baseline check exited 0 AND the criterion is explicitly supported', () => {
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
        adversarial: review('supported', []),
      }).claims[0]!.status,
    ).toBe('verified');
    // review round 1 (MAJOR 3): green checks alone never verify a criterion — an `insufficient` finding, a missing
    // finding for the criterion, or no review at all stays `insufficient` (and the run is not ACCEPTED)
    for (const adversarial of [review('insufficient', []), null]) {
      const d = deriveClaims({
        kind: 'software',
        criteria: ['c'],
        artifacts: [],
        runner: [r(0)],
        expectedChecks: 1,
        adversarial,
      });
      expect(d.claims[0]!.status).toBe('insufficient');
      expect(claimsSupported('software', d.claims)).toBe(false);
    }
    const twoCriteria = deriveClaims({
      kind: 'software',
      criteria: ['c0', 'c1'],
      artifacts: [],
      runner: [r(0)],
      expectedChecks: 1,
      adversarial: review('supported', []), // a finding for criterion 0 only
    });
    expect(twoCriteria.claims.map((c) => c.status)).toEqual(['verified', 'insufficient']);
    expect(claimsSupported('software', twoCriteria.claims)).toBe(false);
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

describe('independence gate (mirror of jinxed.verification_independent)', () => {
  const blind = {
    sawExecutionSolution: false,
    sawExecutionPlan: false,
    independentSession: true,
    independentWorkspace: true,
    separateModelFamily: 'unknown',
    independentSources: 'unknown',
    contaminationDetected: false,
  } satisfies IndependenceProfile as IndependenceProfile;
  const adversarial: IndependenceProfile = { ...blind, sawExecutionSolution: true };
  const run = (b = blind, a = adversarial): RunIndependence => ({
    blind: b,
    adversarial: a,
    contaminatedReviews: 0,
    scoring: 'rules-v1',
  });

  it('holds for an uncontaminated blind review and an adversarial review that saw only the candidate', () => {
    expect(independenceSatisfied(run())).toBe(true);
  });

  it('unknown workspace / family / sources are reported, not counted as satisfied, and not gated here', () => {
    const p = run(
      { ...blind, independentWorkspace: false },
      { ...adversarial, separateModelFamily: 'no' },
    );
    expect(independenceSatisfied(p)).toBe(true);
  });

  it.each([
    ['blind saw the solution', { sawExecutionSolution: true }],
    ['blind saw the plan', { sawExecutionPlan: true }],
    ['blind shared a session', { independentSession: false }],
    ['blind contaminated', { contaminationDetected: true }],
  ])('fails when %s', (_n, patch) => {
    expect(independenceSatisfied(run({ ...blind, ...patch }))).toBe(false);
  });

  it.each([
    ['adversarial saw the plan', { sawExecutionPlan: true }],
    ['adversarial shared a session', { independentSession: false }],
    ['adversarial contaminated', { contaminationDetected: true }],
  ])('fails when %s', (_n, patch) => {
    expect(independenceSatisfied(run(blind, { ...adversarial, ...patch }))).toBe(false);
  });

  it('fails closed without a profile of either review', () => {
    expect(independenceSatisfied(null)).toBe(false);
    expect(independenceSatisfied({ ...run(), blind: null })).toBe(false);
    expect(independenceSatisfied({ ...run(), adversarial: null })).toBe(false);
  });
});
