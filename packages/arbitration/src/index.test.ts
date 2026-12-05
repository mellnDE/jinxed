import { describe, expect, it } from 'vitest';
import { combine, failedGates, gatesPassed, type Gates } from './index';

const ok: Gates = {
  blindLocked: true,
  adversarialReviewed: true,
  runnerPassed: true,
  claimsSupported: true,
  familySeparated: true,
  policyCurrent: true,
  independent: true,
};

describe('arbitration rules', () => {
  it('accepts only with every gate passed and a Co ACCEPT', () => {
    expect(combine({ gates: ok, co: 'ACCEPT', requiresHuman: false, human: null }).outcome).toBe(
      'ACCEPTED',
    );
  });

  it.each(Object.keys(ok) as (keyof Gates)[])(
    'a Co ACCEPT cannot override the failed gate %s',
    (k) => {
      const gates = { ...ok, [k]: false };
      expect(gatesPassed(gates)).toBe(false);
      const r = combine({ gates, co: 'ACCEPT', requiresHuman: false, human: null });
      expect(r.outcome).toBe('CHANGES_REQUESTED');
      expect(r.reasonCodes).toEqual(['GATES_FAILED', ...failedGates(gates)]);
    },
  );

  it('a human ACCEPT cannot override a failed gate either', () => {
    const r = combine({
      gates: { ...ok, runnerPassed: false },
      co: 'ESCALATE',
      requiresHuman: true,
      human: 'ACCEPT',
    });
    expect(r.outcome).toBe('CHANGES_REQUESTED');
  });

  it('Co denial / rejection / escalation / missing decision never accept', () => {
    expect(
      combine({ gates: ok, co: 'CHANGES_REQUESTED', requiresHuman: false, human: null }).outcome,
    ).toBe('CHANGES_REQUESTED');
    expect(combine({ gates: ok, co: 'REJECT', requiresHuman: false, human: null }).outcome).toBe(
      'REJECTED',
    );
    expect(combine({ gates: ok, co: 'ESCALATE', requiresHuman: false, human: null }).outcome).toBe(
      'HUMAN_ESCALATION',
    );
    expect(combine({ gates: ok, co: null, requiresHuman: false, human: null }).outcome).toBe(
      'HUMAN_ESCALATION',
    );
  });

  it('critical profiles need the human co-sign', () => {
    expect(combine({ gates: ok, co: 'ACCEPT', requiresHuman: true, human: null }).outcome).toBe(
      'HUMAN_ESCALATION',
    );
    expect(combine({ gates: ok, co: 'ACCEPT', requiresHuman: true, human: 'ACCEPT' }).outcome).toBe(
      'ACCEPTED',
    );
    expect(combine({ gates: ok, co: 'ACCEPT', requiresHuman: true, human: 'REJECT' }).outcome).toBe(
      'REJECTED',
    );
  });
});
