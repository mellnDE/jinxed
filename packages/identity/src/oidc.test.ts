import { describe, expect, it } from 'vitest';
import { JinxedError } from '@jinxed/contracts';
import {
  createAuthenticator,
  createOidcAuthenticator,
  parseOidcConfig,
  resolveUser,
  type OidcTokenVerifier,
  type PrincipalDirectory,
  type VerifiedIdToken,
} from './index';

const env = {
  JINXED_OIDC_ISSUER: 'https://idp.example.invalid/realm',
  JINXED_OIDC_AUDIENCE: 'jinxed-api',
  JINXED_OIDC_JWKS_URI: 'https://idp.example.invalid/realm/jwks',
};

describe('OIDC config validation (fail closed)', () => {
  it('accepts a complete https configuration with safe defaults', () => {
    expect(parseOidcConfig(env)).toEqual({
      issuer: 'https://idp.example.invalid/realm',
      audience: 'jinxed-api',
      jwksUri: 'https://idp.example.invalid/realm/jwks',
      allowedAlgorithms: ['RS256'],
      clockSkewSeconds: 60,
    });
  });
  it.each([
    [{ JINXED_OIDC_ISSUER: undefined }, /missing JINXED_OIDC_ISSUER/],
    [{ JINXED_OIDC_ISSUER: 'http://idp.example.invalid' }, /https/],
    [{ JINXED_OIDC_JWKS_URI: 'not a url' }, /invalid/],
    [{ JINXED_OIDC_JWKS_URI: 'https://u:p@idp.example.invalid/jwks' }, /credentials/],
    [{ JINXED_OIDC_AUDIENCE: '' }, /AUDIENCE/],
    [{ JINXED_OIDC_ALGORITHMS: 'none' }, /ALGORITHMS/],
    [{ JINXED_OIDC_ALGORITHMS: 'HS256' }, /ALGORITHMS/],
    [{ JINXED_OIDC_ALGORITHMS: 'RS256,none' }, /ALGORITHMS/],
    [{ JINXED_OIDC_CLOCK_SKEW_SECONDS: '3600' }, /SKEW/],
    [{ JINXED_OIDC_CLOCK_SKEW_SECONDS: '-1' }, /SKEW/],
  ])('rejects %j', (override, msg) => {
    expect(() => parseOidcConfig({ ...env, ...override })).toThrow(msg);
  });
});

/** FAKE verifier for contract tests only (kind: 'fake'); never a security boundary. */
function fakeVerifier(claims: Partial<VerifiedIdToken> | Error): OidcTokenVerifier {
  return {
    kind: 'fake',
    async verify() {
      if (claims instanceof Error) throw claims;
      return {
        iss: env.JINXED_OIDC_ISSUER,
        sub: 'user-1',
        aud: 'jinxed-api',
        exp: 2_000_000_000,
        ...claims,
      };
    },
  };
}

describe('OIDC authenticator contract (fake verifier)', () => {
  const cfg = parseOidcConfig(env);
  const now = () => 1_900_000_000_000;
  const auth = (c: Partial<VerifiedIdToken> | Error) =>
    createOidcAuthenticator(cfg, fakeVerifier(c), now);

  it('maps a verified token to issuer + subject', async () => {
    await expect(auth({}).authenticate({ authorization: 'Bearer abc.def.ghi' })).resolves.toEqual({
      issuer: env.JINXED_OIDC_ISSUER,
      subject: 'user-1',
      kind: 'human',
    });
  });
  it.each([
    ['no header', {}, {}],
    ['basic auth', {}, { authorization: 'Basic Zm9vOmJhcg==' }],
    ['array header', {}, { authorization: ['Bearer a', 'Bearer b'] }],
    ['verifier throws', new Error('bad signature'), { authorization: 'Bearer x' }],
    ['wrong issuer', { iss: 'https://evil.example.invalid' }, { authorization: 'Bearer x' }],
    ['wrong audience', { aud: ['other'] }, { authorization: 'Bearer x' }],
    ['expired', { exp: 1_000 }, { authorization: 'Bearer x' }],
    ['empty subject', { sub: '' }, { authorization: 'Bearer x' }],
  ] as const)('%s → UNAUTHENTICATED', async (_n, claims, headers) => {
    const err = await auth(claims as Partial<VerifiedIdToken> | Error)
      .authenticate(headers as Record<string, string>)
      .catch((e) => e);
    expect(err).toBeInstanceOf(JinxedError);
    expect(err.code).toBe('UNAUTHENTICATED');
  });
  it('production refuses a fake verifier and starts only with OIDC config', () => {
    expect(() =>
      createAuthenticator({
        profile: 'production',
        devAuth: false,
        oidc: { config: cfg, verifier: fakeVerifier({}) },
      }),
    ).toThrow(/fake OIDC verifier/);
    const jwks = { ...fakeVerifier({}), kind: 'jwks' as const };
    expect(
      createAuthenticator({
        profile: 'production',
        devAuth: false,
        oidc: { config: cfg, verifier: jwks },
      }).mode,
    ).toBe('oidc');
  });
});

describe('user resolution (issuer + subject → users row)', () => {
  const dir: PrincipalDirectory = {
    async findByIssuerSubject(issuer, subject) {
      return issuer === 'jinxed-dev' && subject === 'alice'
        ? { id: '00000000-0000-4000-8000-0000000000a1', kind: 'human', displayName: 'Alice' }
        : null;
    },
  };
  it('resolves a known subject', async () => {
    await expect(
      resolveUser(dir, { issuer: 'jinxed-dev', subject: 'alice', kind: 'human' }),
    ).resolves.toMatchObject({ id: '00000000-0000-4000-8000-0000000000a1' });
  });
  it.each([
    { issuer: 'jinxed-dev', subject: 'mallory', kind: 'human' as const },
    { issuer: 'https://other-idp.example.invalid', subject: 'alice', kind: 'human' as const },
    { issuer: 'jinxed-dev', subject: 'alice', kind: 'agent' as const },
  ])('unknown subject, foreign issuer or kind mismatch → UNAUTHENTICATED (%j)', async (p) => {
    await expect(resolveUser(dir, p)).rejects.toMatchObject({ code: 'UNAUTHENTICATED' });
  });
});
