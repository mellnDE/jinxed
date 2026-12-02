import type { Profile } from '@jinxed/config';
import { JinxedError } from '@jinxed/contracts';
import { createOidcAuthenticator, type OidcConfig, type OidcTokenVerifier } from './oidc';
import type { Authenticator, AuthenticatedPrincipal } from './types';

export * from './oidc';
export type * from './types';

export const DEV_ISSUER = 'jinxed-dev';
export const DEV_USER_HEADER = 'x-jinxed-dev-user';
const SUBJECT_RE = /^[a-z][a-z0-9_-]{0,63}$/;

/**
 * Dev-only fake authentication (subject taken from a header). Refuses to construct in production.
 * This is NOT a security boundary and must never be reachable in a production deployment.
 */
export function createDevAuthenticator(profile: Profile, devAuthEnabled: boolean): Authenticator {
  if (profile === 'production') {
    throw new Error('dev authenticator is forbidden in production profile');
  }
  if (!devAuthEnabled) throw new Error('dev authenticator is disabled (JINXED_DEV_AUTH)');
  return {
    mode: 'dev',
    async authenticate(headers) {
      const raw = headers[DEV_USER_HEADER];
      const subject = Array.isArray(raw) ? raw[0] : raw;
      if (!subject || !SUBJECT_RE.test(subject)) {
        throw new JinxedError('UNAUTHENTICATED', 'authentication required');
      }
      return { issuer: DEV_ISSUER, subject, kind: 'human' };
    },
  };
}

/**
 * Selects the authenticator for the profile. Dev auth only outside production. Otherwise an OIDC config AND a real
 * verifier must be supplied; without them startup fails closed (ADR-0005: the IdP is an open operator decision).
 */
export function createAuthenticator(opts: {
  profile: Profile;
  devAuth: boolean;
  oidc?: { config: OidcConfig; verifier: OidcTokenVerifier };
}): Authenticator {
  if (opts.profile !== 'production' && opts.devAuth) {
    return createDevAuthenticator(opts.profile, opts.devAuth);
  }
  if (opts.oidc) {
    if (opts.profile === 'production' && opts.oidc.verifier.kind !== 'jwks') {
      throw new Error('fake OIDC verifier is forbidden in production profile');
    }
    return createOidcAuthenticator(opts.oidc.config, opts.oidc.verifier);
  }
  throw new Error(
    'no production authenticator configured: OIDC integration is an operator decision (docs/adr/0005-identity.md)',
  );
}

/** Internal user record bound to (issuer, subject). */
export interface ResolvedUser {
  id: string;
  kind: 'human' | 'service' | 'agent';
  displayName: string;
}

/** Port: look up the users row for an exact (issuer, subject). Implemented by @jinxed/persistence. */
export interface PrincipalDirectory {
  findByIssuerSubject(issuer: string, subject: string): Promise<ResolvedUser | null>;
}

/**
 * Maps an authenticated principal to its internal user. Unknown subjects and kind mismatches are UNAUTHENTICATED
 * (no auto-provisioning; membership provisioning is an operator decision, ADR-0005).
 */
export async function resolveUser(
  directory: PrincipalDirectory,
  principal: AuthenticatedPrincipal,
): Promise<ResolvedUser> {
  const user = await directory.findByIssuerSubject(principal.issuer, principal.subject);
  if (!user || user.kind !== principal.kind) {
    throw new JinxedError('UNAUTHENTICATED', 'authentication required');
  }
  return user;
}
