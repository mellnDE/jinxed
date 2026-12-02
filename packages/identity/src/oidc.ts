import { JinxedError } from '@jinxed/contracts';
import type { AuthenticatedPrincipal, Authenticator } from './types';

/**
 * OIDC integration CONTRACT (ADR-0005). No live IdP is integrated in WP-02: the production IdP is an open operator
 * decision (spec §21). This module defines the configuration (validated fail closed) and the verifier port that a
 * real JWT/JWKS implementation must satisfy. It is exercised only with fake verifiers in tests.
 */
export interface OidcConfig {
  issuer: string;
  audience: string;
  jwksUri: string;
  /** Asymmetric algorithms only; `none` and HMAC are refused. */
  allowedAlgorithms: readonly ('RS256' | 'PS256' | 'ES256' | 'EdDSA')[];
  clockSkewSeconds: number;
}

/** Claims after signature, issuer, audience and time validation by a verifier implementation. */
export interface VerifiedIdToken {
  iss: string;
  sub: string;
  aud: string | readonly string[];
  exp: number;
  iat?: number;
}

/** Port for the real token verifier (JWKS fetch + signature + exp/nbf). Implementations must throw on failure. */
export interface OidcTokenVerifier {
  readonly kind: 'jwks' | 'fake';
  verify(token: string, config: OidcConfig): Promise<VerifiedIdToken>;
}

export class OidcConfigError extends Error {
  override name = 'OidcConfigError';
}

const ALGS = new Set(['RS256', 'PS256', 'ES256', 'EdDSA']);

function httpsUrl(raw: string | undefined, key: string): string {
  if (!raw || raw.trim() === '') throw new OidcConfigError(`missing ${key}`);
  let u: URL;
  try {
    u = new URL(raw.trim());
  } catch {
    throw new OidcConfigError(`invalid ${key}`);
  }
  if (u.protocol !== 'https:') throw new OidcConfigError(`${key} must use https`);
  if (u.username || u.password) throw new OidcConfigError(`${key} must not embed credentials`);
  return u.toString().replace(/\/$/, '');
}

/** Parses OIDC configuration from env-style input. Any missing or unsafe value throws (fail closed). */
export function parseOidcConfig(env: Record<string, string | undefined>): OidcConfig {
  const issuer = httpsUrl(env.JINXED_OIDC_ISSUER, 'JINXED_OIDC_ISSUER');
  const jwksUri = httpsUrl(env.JINXED_OIDC_JWKS_URI, 'JINXED_OIDC_JWKS_URI');
  const audience = env.JINXED_OIDC_AUDIENCE?.trim();
  if (!audience || !/^[A-Za-z0-9._:/-]{1,200}$/.test(audience)) {
    throw new OidcConfigError('missing or invalid JINXED_OIDC_AUDIENCE');
  }
  const algs = (env.JINXED_OIDC_ALGORITHMS ?? 'RS256')
    .split(',')
    .map((a) => a.trim())
    .filter(Boolean);
  if (algs.length === 0 || algs.some((a) => !ALGS.has(a))) {
    throw new OidcConfigError('JINXED_OIDC_ALGORITHMS may only contain RS256, PS256, ES256, EdDSA');
  }
  const skewRaw = env.JINXED_OIDC_CLOCK_SKEW_SECONDS ?? '60';
  const skew = Number(skewRaw);
  if (!/^\d+$/.test(skewRaw) || skew > 300) {
    throw new OidcConfigError('JINXED_OIDC_CLOCK_SKEW_SECONDS must be an integer 0..300');
  }
  return {
    issuer,
    audience,
    jwksUri,
    allowedAlgorithms: algs as OidcConfig['allowedAlgorithms'],
    clockSkewSeconds: skew,
  };
}

const BEARER_RE = /^Bearer ([A-Za-z0-9._~+/-]+=*)$/;
const SUBJECT_RE = /^[\x21-\x7e]{1,255}$/;

/**
 * Authenticator over a verifier. Re-checks issuer, audience and expiry even if the verifier claims success
 * (defence in depth); any failure is UNAUTHENTICATED without detail.
 */
export function createOidcAuthenticator(
  config: OidcConfig,
  verifier: OidcTokenVerifier,
  now: () => number = () => Date.now(),
): Authenticator {
  const fail = () => new JinxedError('UNAUTHENTICATED', 'authentication required');
  return {
    mode: 'oidc',
    async authenticate(headers): Promise<AuthenticatedPrincipal> {
      const raw = headers.authorization;
      const value = Array.isArray(raw) ? undefined : raw;
      const m = value ? BEARER_RE.exec(value) : null;
      if (!m?.[1] || m[1].length > 8192) throw fail();
      let claims: VerifiedIdToken;
      try {
        claims = await verifier.verify(m[1], config);
      } catch {
        throw fail();
      }
      const aud = typeof claims.aud === 'string' ? [claims.aud] : [...(claims.aud ?? [])];
      const nowSec = Math.floor(now() / 1000);
      if (
        claims.iss !== config.issuer ||
        !aud.includes(config.audience) ||
        typeof claims.exp !== 'number' ||
        claims.exp + config.clockSkewSeconds < nowSec ||
        typeof claims.sub !== 'string' ||
        !SUBJECT_RE.test(claims.sub)
      ) {
        throw fail();
      }
      return { issuer: claims.iss, subject: claims.sub, kind: 'human' };
    },
  };
}
