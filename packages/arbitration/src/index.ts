import type { ArbitrationDecision, ArbitrationOutcome } from '@jinxed/contracts';

/**
 * Deterministic arbitration rules (WP-08, spec §9.3). The Co-Orchestrator (zone D) gives a verdict on ONE evidence
 * bundle; this module combines it with the deterministic gates. Nothing here can turn a failed gate, a policy denial
 * or a missing decision into an acceptance — the database guard of `verification_runs` re-checks the same rule.
 */
export interface Gates {
  /** The blind phase was locked by an uncontaminated blind review of the frozen snapshot. */
  blindLocked: boolean;
  /** An adversarial (zone C) review of the exact candidate was submitted. */
  adversarialReviewed: boolean;
  /** Every protected runner check exited 0 on the exact candidate (true when the profile needs no runner). */
  runnerPassed: boolean;
  /** Every acceptance-criterion claim is `verified` (software) or `supported` (general). */
  claimsSupported: boolean;
  /** Model-family separation holds where the profile requires it (true when not required). */
  familySeparated: boolean;
  /** The current policy revision equals the one the run was frozen with. */
  policyCurrent: boolean;
  /** The server-derived Independence Profile of the blind and adversarial review holds (DB-checked, 0022). */
  independent: boolean;
}

export const GATE_REASONS: Readonly<Record<keyof Gates, string>> = Object.freeze({
  blindLocked: 'GATE_BLIND_NOT_LOCKED',
  adversarialReviewed: 'GATE_ADVERSARIAL_MISSING',
  runnerPassed: 'GATE_RUNNER_FAILED',
  claimsSupported: 'GATE_CLAIMS_UNSUPPORTED',
  familySeparated: 'GATE_FAMILY_NOT_SEPARATED',
  policyCurrent: 'GATE_POLICY_REVISION_CHANGED',
  independent: 'GATE_NOT_INDEPENDENT',
});

export function gatesPassed(g: Gates): boolean {
  return (Object.keys(GATE_REASONS) as (keyof Gates)[]).every((k) => g[k] === true);
}

export function failedGates(g: Gates): string[] {
  return (Object.keys(GATE_REASONS) as (keyof Gates)[])
    .filter((k) => g[k] !== true)
    .map((k) => GATE_REASONS[k]);
}

export interface CombineInput {
  gates: Gates;
  /** The Co's bound decision (null: none / invalid → never an acceptance). */
  co: ArbitrationDecision | null;
  /** Critical profile: a human must co-sign every acceptance. */
  requiresHuman: boolean;
  /** A bound human decision on an escalated run (null while none). */
  human: Exclude<ArbitrationDecision, 'ESCALATE'> | null;
}

export interface Combined {
  outcome: ArbitrationOutcome;
  reasonCodes: string[];
}

/**
 * The outcome of a run. ACCEPTED only when every gate passed AND the deciding party accepted; an accepting Co on a
 * failed gate yields CHANGES_REQUESTED (the Co cannot override a gate). A human decision is final for escalated runs
 * but still cannot accept a failed gate.
 */
export function combine(i: CombineInput): Combined {
  const failed = failedGates(i.gates);
  if (i.human !== null) {
    if (i.human === 'ACCEPT') {
      return failed.length === 0
        ? { outcome: 'ACCEPTED', reasonCodes: ['HUMAN_ACCEPTED'] }
        : { outcome: 'CHANGES_REQUESTED', reasonCodes: ['GATES_FAILED', ...failed] };
    }
    return i.human === 'REJECT'
      ? { outcome: 'REJECTED', reasonCodes: ['HUMAN_REJECTED'] }
      : { outcome: 'CHANGES_REQUESTED', reasonCodes: ['HUMAN_CHANGES_REQUESTED'] };
  }
  if (i.co === null) return { outcome: 'HUMAN_ESCALATION', reasonCodes: ['CO_DECISION_MISSING'] };
  if (i.co === 'REJECT') return { outcome: 'REJECTED', reasonCodes: ['CO_REJECTED', ...failed] };
  if (i.co === 'CHANGES_REQUESTED') {
    return { outcome: 'CHANGES_REQUESTED', reasonCodes: ['CO_CHANGES_REQUESTED', ...failed] };
  }
  if (i.co === 'ESCALATE') return { outcome: 'HUMAN_ESCALATION', reasonCodes: ['CO_ESCALATED'] };
  // co === 'ACCEPT'
  if (failed.length > 0) {
    return { outcome: 'CHANGES_REQUESTED', reasonCodes: ['GATES_FAILED', ...failed] };
  }
  if (i.requiresHuman)
    return { outcome: 'HUMAN_ESCALATION', reasonCodes: ['HUMAN_COSIGN_REQUIRED'] };
  return { outcome: 'ACCEPTED', reasonCodes: ['CO_ACCEPTED'] };
}
