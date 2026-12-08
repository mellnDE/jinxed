import type {
  AdversarialReviewReport,
  IndependenceProfile,
  RunnerCheckKind,
} from '@jinxed/contracts';

/**
 * Evidence / claim derivation (WP-08, spec §9.2). Pure and deterministic: the verification service feeds it ONLY
 * server-side facts — the frozen candidate artifacts (hash-checked), the trusted runner's reports and a schema-valid
 * adversarial review bound to the candidate. A worker's own "criteria: true" never appears here.
 *
 * Rules:
 * - software tasks: a criterion is `verified` only when EVERY protected runner check of the baseline exited 0 on the
 *   exact candidate AND the adversarial review explicitly supports THAT criterion (exit-0 checks alone never verify a
 *   criterion — WP-08 review round 1; the DB `claims_guard`, migration 0023, enforces the same); `contradicted` when a
 *   check failed or the review contradicts it; otherwise (finding `insufficient` or missing) `insufficient`.
 * - general tasks: `supported` only when the adversarial review supports it with at least one evidence ref that is a
 *   hash-checked artifact of the candidate; `contradicted` when the review contradicts it; else `insufficient`.
 */
export interface CandidateArtifact {
  ref: string;
  versionId: string;
  sha256: string;
  name: string;
}

export interface RunnerFact {
  reportId: string;
  reportHash: string;
  checkName: string;
  checkKind: RunnerCheckKind;
  exitCode: number | null;
}

export type EvidenceType = 'test_result' | 'build_artifact' | 'scan_result' | 'source';

export interface EvidencePlan {
  key: string;
  type: EvidenceType;
  runnerReportId: string | null;
  artifactVersionId: string | null;
  contentHash: string;
  retrievalMethod: string;
  producer: string;
}

export interface ClaimPlan {
  criterion: number;
  statement: string;
  status: 'verified' | 'supported' | 'contradicted' | 'insufficient';
  evidenceKeys: string[];
}

export const runnerEvidenceType = (kind: RunnerCheckKind): EvidenceType =>
  kind === 'test' ? 'test_result' : kind === 'build' ? 'build_artifact' : 'scan_result';

export function deriveClaims(i: {
  kind: 'general' | 'software';
  criteria: readonly string[];
  artifacts: readonly CandidateArtifact[];
  runner: readonly RunnerFact[];
  /** Number of checks in the frozen baseline (software); a missing report is never a pass. */
  expectedChecks: number;
  adversarial: AdversarialReviewReport | null;
}): { evidence: EvidencePlan[]; claims: ClaimPlan[] } {
  const evidence: EvidencePlan[] = [];
  const runnerKeys: string[] = [];
  for (const r of i.runner) {
    const key = `runner:${r.reportId}`;
    evidence.push({
      key,
      type: runnerEvidenceType(r.checkKind),
      runnerReportId: r.reportId,
      artifactVersionId: null,
      contentHash: r.reportHash,
      retrievalMethod: `trusted-runner:${r.checkName}`,
      producer: 'trusted-runner',
    });
    runnerKeys.push(key);
  }
  const byRef = new Map(i.artifacts.map((a) => [a.ref, a]));
  const artifactKey = (a: CandidateArtifact) => `artifact:${a.versionId}`;
  const added = new Set<string>();
  const runnerAllPassed =
    i.runner.length > 0 &&
    i.runner.length === i.expectedChecks &&
    i.runner.every((r) => r.exitCode === 0);
  const findings = new Map((i.adversarial?.findings ?? []).map((f) => [f.criterion, f]));
  const claims: ClaimPlan[] = i.criteria.map((statement, criterion) => {
    const f = findings.get(criterion);
    if (i.kind === 'software') {
      if (!runnerAllPassed || f?.verdict === 'contradicted') {
        return { criterion, statement, status: 'contradicted', evidenceKeys: runnerKeys };
      }
      if (f?.verdict !== 'supported') {
        return { criterion, statement, status: 'insufficient', evidenceKeys: [] };
      }
      return { criterion, statement, status: 'verified', evidenceKeys: runnerKeys };
    }
    if (f?.verdict === 'contradicted') {
      return { criterion, statement, status: 'contradicted', evidenceKeys: [] };
    }
    const keys: string[] = [];
    if (f?.verdict === 'supported') {
      for (const ref of f.evidenceRefs) {
        const a = byRef.get(ref); // only artifacts of the frozen, hash-checked candidate count
        if (!a) continue;
        const key = artifactKey(a);
        if (!added.has(key)) {
          added.add(key);
          evidence.push({
            key,
            type: 'source',
            runnerReportId: null,
            artifactVersionId: a.versionId,
            contentHash: a.sha256,
            retrievalMethod: 'candidate-artifact',
            producer: 'adversarial-review',
          });
        }
        keys.push(key);
      }
    }
    return {
      criterion,
      statement,
      status: keys.length > 0 ? 'supported' : 'insufficient',
      evidenceKeys: keys,
    };
  });
  return { evidence, claims };
}

export function claimsSupported(
  kind: 'general' | 'software',
  claims: readonly ClaimPlan[],
): boolean {
  const want = kind === 'software' ? 'verified' : 'supported';
  return claims.length > 0 && claims.every((c) => c.status === want);
}

/**
 * Independence of the deciding reviews (spec §9.2), DERIVED by the database from server-known identities and access
 * history (migration 0022 `jinxed.verification_independence`) — never from a reviewer's own statement. There is no
 * score; `unknown` never counts as satisfied.
 */
export interface RunIndependence {
  profile?: string;
  blind: IndependenceProfile | null;
  adversarial: IndependenceProfile | null;
  contaminatedReviews: number;
  scoring: string;
  councilSize?: number;
  councilReviews?: number;
  councilAllIndependent?: boolean;
}

/**
 * The `independent` gate (mirrors `jinxed.verification_independent`, which the DB re-checks on the bundle): the blind
 * reviewer saw neither the execution solution nor its plan, worked in its own session and is uncontaminated; the
 * adversarial reviewer (who sees the candidate by design) saw no plan, worked in its own session and is
 * uncontaminated. In `peer_review` profile only the adversarial reviewer is required to be independent. In `council`
 * profile all submitted council reviewers must meet the same independence checks and reach `councilSize`.
 */
export function independenceSatisfied(i: RunIndependence | null): boolean {
  const a = i?.adversarial;
  if (!a) return false;
  const advOk = !a.sawExecutionPlan && a.independentSession && !a.contaminationDetected;
  if (i?.profile === 'peer_review') {
    return advOk;
  }
  const b = i?.blind;
  if (!b) return false;
  const baseOk =
    !b.sawExecutionSolution &&
    !b.sawExecutionPlan &&
    b.independentSession &&
    !b.contaminationDetected &&
    advOk;
  if (i?.profile === 'council') {
    return (
      baseOk &&
      typeof i.councilSize === 'number' &&
      typeof i.councilReviews === 'number' &&
      i.councilReviews >= i.councilSize &&
      i.councilAllIndependent === true
    );
  }
  return baseOk;
}
