import { Type, type Static } from '@sinclair/typebox';
import { ArtifactRef, IsoDateTime, Sha256Hex, Uuid } from './common';
import { ARBITRATION_OUTCOMES, CLAIM_STATUSES, EVIDENCE_TYPES } from './evidence';

/**
 * WP-08 (additive v1): verification outputs (spec §9). Every report an agent produces is UNTRUSTED data: it only counts
 * when it comes from the verification task the platform created for that run, is schema-valid and its bindings
 * (run id, snapshot hash, candidate digest, blind lock hash, bundle hash) equal the server-computed values.
 */
const ReasonCode = Type.String({ pattern: '^[A-Z][A-Z0-9_]{1,63}$' });
const CriterionIndex = Type.Integer({ minimum: 0, maximum: 49 });

/** Zone B: written WITHOUT any execution output — independent checks, counterexamples and a test plan. */
export const BlindReviewReport = Type.Object(
  {
    schemaVersion: Type.Literal(1),
    kind: Type.Literal('blind_review'),
    runId: Uuid,
    /** Hash of the frozen input + criteria + baseline snapshot the reviewer was given. */
    snapshotHash: Sha256Hex,
    criteriaChecks: Type.Array(
      Type.Object(
        { criterion: CriterionIndex, check: Type.String({ minLength: 1, maxLength: 2000 }) },
        { additionalProperties: false },
      ),
      { minItems: 1, maxItems: 50 },
    ),
    counterexamples: Type.Array(Type.String({ maxLength: 2000 }), { maxItems: 20 }),
    testPlan: Type.String({ maxLength: 4000 }),
    verdict: Type.Union([Type.Literal('CHECKS_READY'), Type.Literal('CANNOT_VERIFY')]),
    reasonCodes: Type.Array(ReasonCode, { maxItems: 10 }),
  },
  { $id: 'BlindReviewReport', additionalProperties: false },
);
export type BlindReviewReport = Static<typeof BlindReviewReport>;

export const FINDING_VERDICTS = ['supported', 'contradicted', 'insufficient'] as const;
export type FindingVerdict = (typeof FINDING_VERDICTS)[number];

/** Zone C: after the blind lock — tries to refute the candidate against the criteria and the blind checks. */
export const AdversarialReviewReport = Type.Object(
  {
    schemaVersion: Type.Literal(1),
    kind: Type.Literal('adversarial_review'),
    runId: Uuid,
    candidateDigest: Sha256Hex,
    blindLockHash: Type.Union([Sha256Hex, Type.Null()]),
    findings: Type.Array(
      Type.Object(
        {
          criterion: CriterionIndex,
          verdict: Type.Union(FINDING_VERDICTS.map((v) => Type.Literal(v))),
          evidenceRefs: Type.Array(ArtifactRef, { maxItems: 8 }),
          comment: Type.Optional(Type.String({ maxLength: 2000 })),
        },
        { additionalProperties: false },
      ),
      { minItems: 1, maxItems: 50 },
    ),
    overall: Type.Union([Type.Literal('PASS'), Type.Literal('FAIL')]),
    reasonCodes: Type.Array(ReasonCode, { maxItems: 10 }),
  },
  { $id: 'AdversarialReviewReport', additionalProperties: false },
);
export type AdversarialReviewReport = Static<typeof AdversarialReviewReport>;

export const ARBITRATION_DECISIONS = ['ACCEPT', 'CHANGES_REQUESTED', 'REJECT', 'ESCALATE'] as const;
export type ArbitrationDecision = (typeof ARBITRATION_DECISIONS)[number];

/** Zone D: the Co-Orchestrator's verdict on exactly one evidence bundle (run id + server-computed bundle hash). */
export const ArbitrationVerdict = Type.Object(
  {
    schemaVersion: Type.Literal(1),
    kind: Type.Literal('arbitration'),
    runId: Uuid,
    bundleHash: Sha256Hex,
    decision: Type.Union(ARBITRATION_DECISIONS.map((d) => Type.Literal(d))),
    reasonCodes: Type.Array(ReasonCode, { maxItems: 10 }),
    comment: Type.Optional(Type.String({ maxLength: 2000 })),
  },
  { $id: 'ArbitrationVerdict', additionalProperties: false },
);
export type ArbitrationVerdict = Static<typeof ArbitrationVerdict>;

export const RUNNER_CHECK_KINDS = [
  'build',
  'lint',
  'test',
  'security',
  'license',
  'policy',
] as const;
export type RunnerCheckKind = (typeof RUNNER_CHECK_KINDS)[number];

/** Report of the trusted deterministic runner for ONE protected check on the exact candidate (never worker-reported). */
export const RunnerCheckReport = Type.Object(
  {
    schemaVersion: Type.Literal(1),
    runId: Uuid,
    check: Type.Object(
      {
        name: Type.String({ pattern: '^[a-z][a-z0-9-]{0,39}$' }),
        kind: Type.Union(RUNNER_CHECK_KINDS.map((k) => Type.Literal(k))),
      },
      { additionalProperties: false },
    ),
    /** Actual exit code of the sandboxed process (null: killed / did not start). */
    exitCode: Type.Union([Type.Integer({ minimum: 0, maximum: 255 }), Type.Null()]),
    termination: Type.String({ pattern: '^[a-z_]{1,30}$' }),
    candidateDigest: Sha256Hex,
    artifactHashes: Type.Array(
      Type.Object({ ref: ArtifactRef, sha256: Sha256Hex }, { additionalProperties: false }),
      { maxItems: 16 },
    ),
    baselineHash: Sha256Hex,
    runnerImage: Type.String({ maxLength: 300 }),
    durationMs: Type.Integer({ minimum: 0 }),
    outputDigest: Sha256Hex,
  },
  { $id: 'RunnerCheckReport', additionalProperties: false },
);
export type RunnerCheckReport = Static<typeof RunnerCheckReport>;

/** §9.2 Claim (read model). */
export const Claim = Type.Object(
  {
    claimId: Uuid,
    runId: Uuid,
    taskId: Uuid,
    candidateDigest: Sha256Hex,
    statement: Type.String({ maxLength: 2000 }),
    claimType: Type.Union([Type.Literal('acceptance_criterion'), Type.Literal('general')]),
    source: Type.String({ maxLength: 100 }),
    status: Type.Union(CLAIM_STATUSES.map((s) => Type.Literal(s))),
    evidenceRefs: Type.Array(Type.String({ pattern: '^evidence:[0-9a-f-]{36}$' }), {
      maxItems: 32,
    }),
  },
  { $id: 'Claim', additionalProperties: false },
);
export type Claim = Static<typeof Claim>;

/** §9.2 Evidence (read model). */
export const Evidence = Type.Object(
  {
    evidenceId: Uuid,
    runId: Uuid,
    type: Type.Union(EVIDENCE_TYPES.map((t) => Type.Literal(t))),
    uri: Type.String({ maxLength: 300 }),
    artifactVersionId: Type.Union([Uuid, Type.Null()]),
    contentHash: Sha256Hex,
    capturedAt: IsoDateTime,
    sourceCommit: Sha256Hex,
    retrievalMethod: Type.String({ maxLength: 100 }),
    reviewer: Type.Union([Uuid, Type.Null()]),
    trust: Type.Object(
      {
        producer: Type.String({ maxLength: 60 }),
        fake: Type.Boolean(),
        verified: Type.Boolean(),
      },
      { additionalProperties: false },
    ),
  },
  { $id: 'Evidence', additionalProperties: false },
);
export type Evidence = Static<typeof Evidence>;

export const ArbitrationOutcomeSchema = Type.Union(
  ARBITRATION_OUTCOMES.map((o) => Type.Literal(o)),
  { $id: 'ArbitrationOutcome' },
);
