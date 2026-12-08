/**
 * Verification profiles (WP-08, spec §9.1). Resolved from the IMMUTABLE task attributes at run creation and frozen in
 * the run (requirements never change for a run). Unknown profile names fail closed (BLOCKED).
 *
 * - standard (default): blind review (zone B) locked before the candidate is reviewed adversarially (zone C), trusted
 *   runner checks for software tasks, Co arbitration (zone D).
 * - critical (risk high/critical, or `verificationProfile: "critical"`): standard + model-family separation of every
 *   reviewer/arbiter from the executor + a human co-sign of every acceptance.
 *
 * Gap (ADR-0023): a lighter "lean" profile for trivial tasks is not offered — every task gets the full standard path.
 */
export interface ResolvedProfile {
  profile: 'standard' | 'critical' | 'peer_review' | 'council';
  requiresBlind: boolean;
  requiresRunner: boolean;
  requiresFamilySeparation: boolean;
  requiresHuman: boolean;
  councilSize: number;
  maxReviewRounds: number;
}

export type ProfileResolution = ResolvedProfile | { blocked: 'VERIFICATION_PROFILE_UNKNOWN' };

export function resolveProfile(t: {
  kind: 'general' | 'software';
  risk_class: string;
  verification_profile: string | null;
}): ProfileResolution {
  const named = t.verification_profile;
  if (
    named !== null &&
    named !== 'standard' &&
    named !== 'critical' &&
    named !== 'peer_review' &&
    named !== 'council'
  ) {
    return { blocked: 'VERIFICATION_PROFILE_UNKNOWN' };
  }
  const highRisk = t.risk_class === 'high' || t.risk_class === 'critical';
  if (named === 'council') {
    return {
      profile: 'council',
      requiresBlind: true,
      requiresRunner: t.kind === 'software',
      requiresFamilySeparation: highRisk,
      requiresHuman: highRisk,
      councilSize: 3,
      maxReviewRounds: 3,
    };
  }
  if (named === 'peer_review' && !highRisk) {
    return {
      profile: 'peer_review',
      requiresBlind: false,
      requiresRunner: t.kind === 'software',
      requiresFamilySeparation: false,
      requiresHuman: false,
      councilSize: 1,
      maxReviewRounds: 3,
    };
  }
  const critical = named === 'critical' || highRisk;
  return {
    profile: critical ? 'critical' : 'standard',
    requiresBlind: true,
    requiresRunner: t.kind === 'software',
    requiresFamilySeparation: critical,
    requiresHuman: critical,
    councilSize: 1,
    maxReviewRounds: 2,
  };
}

/**
 * Content-marker contamination check of a BLIND report: it must not contain anything only the execution produced
 * (candidate digest, artifact ids / hashes, a distinctive part of the executor's summary). A hit invalidates the
 * review (REVIEWER_CONTAMINATED) — the DB lock trigger separately re-checks attempts and access history.
 */
export function blindReportMarkers(candidate: {
  digest: string;
  summary: string;
  artifacts: readonly { versionId: string; sha256: string }[];
}): string[] {
  const markers = [candidate.digest];
  for (const a of candidate.artifacts) markers.push(a.versionId, a.sha256);
  const summary = candidate.summary.replace(/\s+/g, ' ').trim();
  // distinctive windows of the summary (>= 32 chars); short / generic summaries carry no marker
  if (summary.length >= 32) {
    for (let i = 0; i + 32 <= summary.length && markers.length < 64; i += 16) {
      markers.push(summary.slice(i, i + 32).toLowerCase());
    }
  }
  return markers;
}

export function containsMarker(report: unknown, markers: readonly string[]): string | null {
  const text = JSON.stringify(report).replace(/\s+/g, ' ').toLowerCase();
  for (const m of markers) if (m.length > 0 && text.includes(m.toLowerCase())) return m;
  return null;
}
