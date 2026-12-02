import { Type, type Static } from '@sinclair/typebox';

/** Claims, evidence and independence profile (spec §9.2). */
export const CLAIM_STATUSES = [
  'proposed',
  'supported',
  'contradicted',
  'insufficient',
  'verified',
  'superseded',
] as const;
export const EVIDENCE_TYPES = [
  'source',
  'code_reference',
  'test_result',
  'build_artifact',
  'scan_result',
  'runtime_observation',
  'human_confirmation',
] as const;
export const ARBITRATION_OUTCOMES = [
  'ACCEPTED',
  'CHANGES_REQUESTED',
  'REJECTED',
  'BLOCKED',
  'HUMAN_ESCALATION',
] as const;
export type ArbitrationOutcome = (typeof ARBITRATION_OUTCOMES)[number];

export type Tri = 'yes' | 'no' | 'unknown';
export const IndependenceProfile = Type.Object(
  {
    sawExecutionSolution: Type.Boolean(),
    sawExecutionPlan: Type.Boolean(),
    independentSession: Type.Boolean(),
    independentWorkspace: Type.Boolean(),
    separateModelFamily: Type.Union([
      Type.Literal('yes'),
      Type.Literal('no'),
      Type.Literal('unknown'),
    ]),
    independentSources: Type.Union([
      Type.Literal('yes'),
      Type.Literal('no'),
      Type.Literal('unknown'),
    ]),
    contaminationDetected: Type.Boolean(),
  },
  { $id: 'IndependenceProfile', additionalProperties: false },
);
export type IndependenceProfile = Static<typeof IndependenceProfile>;
