import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { CoReviewVerdict, isValid, PlanProposal } from '@jinxed/contracts';

// WP-07: PlanProposal / CoReviewVerdict v1 (additive). A proposal carries no identity, project, task or approval
// field: anything outside the schema is rejected, so a Primary cannot target another project or smuggle an approval.
const FIX = join(import.meta.dirname, 'fixtures', 'v1');
// Loosely typed fixture shape for mutation tests (the point is that the schema rejects the mutated value).
type Step = Record<string, unknown>;
type P = { steps: Step[] } & Record<string, unknown>;
const plan = async (): Promise<P> =>
  JSON.parse(await readFile(join(FIX, 'PlanProposal.json'), 'utf8')) as P;

describe('PlanProposal v1', () => {
  it('accepts the golden plan and a questions proposal', async () => {
    expect(isValid(PlanProposal, await plan())).toBe(true);
    expect(
      isValid(PlanProposal, {
        schemaVersion: 1,
        kind: 'questions',
        questions: [{ key: 'scope', text: 'Which module?' }],
      }),
    ).toBe(true);
  });

  it.each([
    ['projectId on the proposal', (p: P) => ({ ...p, projectId: crypto.randomUUID() })],
    ['coApproval on the proposal', (p: P) => ({ ...p, coApproval: { decision: 'APPROVE' } })],
    ['approvedBy on a step', (p: P) => ({ ...p, steps: [{ ...p.steps[0], approvedBy: 'co' }] })],
    [
      'targetProjectId on a step',
      (p: P) => ({ ...p, steps: [{ ...p.steps[0], targetProjectId: crypto.randomUUID() }] }),
    ],
    [
      'an orchestrator role on a step',
      (p: P) => ({ ...p, steps: [{ ...p.steps[0], role: 'co_orchestrator' }] }),
    ],
    [
      'a shell command field',
      (p: P) => ({ ...p, steps: [{ ...p.steps[0], command: 'rm -rf /' }] }),
    ],
    [
      'an invalid action name',
      (p: P) => ({
        ...p,
        steps: [{ ...p.steps[0], toolActions: [{ action: 'SHELL EXEC', resourceId: 'x' }] }],
      }),
    ],
    ['schemaVersion 2', (p: P) => ({ ...p, schemaVersion: 2 })],
    [
      'zero-token budget',
      (p: P) => ({ ...p, steps: [{ ...p.steps[0], budget: { tokens: 0, costMicros: 0 } }] }),
    ],
    [
      '51 steps',
      (p: P) => ({
        ...p,
        steps: Array.from({ length: 51 }, (_, i) => ({
          ...p.steps[1],
          key: `s${i}`,
          dependsOn: [],
        })),
      }),
    ],
  ])('rejects %s', async (_name, mutate) => {
    expect(isValid(PlanProposal, mutate(await plan()))).toBe(false);
  });
});

describe('CoReviewVerdict v1', () => {
  const v = {
    schemaVersion: 1,
    kind: 'co_review',
    planId: crypto.randomUUID(),
    planHash: 'a'.repeat(64),
    decision: 'VETO',
    reasonCodes: ['UNSAFE_STEP'],
  };
  it('accepts a bound verdict and rejects unknown decisions, extra fields and bad hashes', () => {
    expect(isValid(CoReviewVerdict, v)).toBe(true);
    expect(isValid(CoReviewVerdict, { ...v, decision: 'OVERRIDE' })).toBe(false);
    expect(isValid(CoReviewVerdict, { ...v, overridePolicy: true })).toBe(false);
    expect(isValid(CoReviewVerdict, { ...v, planHash: 'xyz' })).toBe(false);
    expect(isValid(CoReviewVerdict, { ...v, reasonCodes: ['lower'] })).toBe(false);
  });
});
