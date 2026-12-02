import type { Profile } from '@jinxed/config';
import { JinxedError } from '@jinxed/contracts';

/** Authenticated identity (AuthN only; AuthZ is separate). Spec ref: §8.1. */
export interface AuthenticatedPrincipal {
  issuer: string;
  subject: string;
  kind: 'human' | 'service' | 'agent' | 'worker';
}

export interface Authenticator {
  readonly mode: 'dev' | 'oidc';
  authenticate(
    headers: Record<string, string | string[] | undefined>,
  ): Promise<AuthenticatedPrincipal>;
}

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

/** Selects the authenticator for the profile. Production without OIDC configuration fails closed. */
export function createAuthenticator(opts: { profile: Profile; devAuth: boolean }): Authenticator {
  if (opts.profile !== 'production' && opts.devAuth) {
    return createDevAuthenticator(opts.profile, opts.devAuth);
  }
  throw new Error(
    'no production authenticator configured: OIDC integration is an operator decision (docs/adr/0005-identity.md)',
  );
}
