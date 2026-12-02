import { describe, expect, it } from 'vitest';
import { JinxedError } from '@jinxed/contracts';
import { createAuthenticator, createDevAuthenticator, DEV_USER_HEADER } from './index';

describe('dev authentication', () => {
  it('cannot be constructed in production', () => {
    expect(() => createDevAuthenticator('production', true)).toThrow(/forbidden in production/);
    expect(() => createAuthenticator({ profile: 'production', devAuth: true })).toThrow();
    expect(() => createAuthenticator({ profile: 'production', devAuth: false })).toThrow(/OIDC/);
  });
  it('requires a well-formed subject header', async () => {
    const a = createDevAuthenticator('development', true);
    await expect(a.authenticate({})).rejects.toBeInstanceOf(JinxedError);
    await expect(a.authenticate({ [DEV_USER_HEADER]: 'Robert"); DROP' })).rejects.toThrow(
      /authentication/,
    );
    await expect(a.authenticate({ [DEV_USER_HEADER]: 'alice' })).resolves.toMatchObject({
      subject: 'alice',
      issuer: 'jinxed-dev',
    });
  });
});
