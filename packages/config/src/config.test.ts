import { describe, expect, it } from 'vitest';
import { ConfigError, loadConfig, parseProfile } from './index';

const base = {
  JINXED_PROFILE: 'development',
  JINXED_DB_APP_URL: 'postgres://jinxed_app:x@127.0.0.1:5432/jinxed',
  JINXED_NATS_URL: 'nats://127.0.0.1:4222',
  JINXED_S3_ENDPOINT: 'http://127.0.0.1:8333',
  JINXED_S3_ACCESS_KEY: 'a',
  JINXED_S3_SECRET_KEY: 'b',
};

describe('config', () => {
  it('requires an explicit profile (no fail-open default)', () => {
    const { JINXED_PROFILE: _p, ...noProfile } = base;
    expect(() => loadConfig(noProfile)).toThrow(/JINXED_PROFILE must be set/);
    expect(() => parseProfile(undefined)).toThrow(ConfigError);
  });
  it('refuses dev auth when NODE_ENV=production even in a non-production profile', () => {
    expect(() => loadConfig({ ...base, NODE_ENV: 'production' })).toThrow(/NODE_ENV/);
  });
  it('development profile enables dev auth by default', () => {
    const c = loadConfig(base);
    expect(c.profile).toBe('development');
    expect(c.devAuth).toBe(true);
  });
  it('rejects dev auth in production (fail closed)', () => {
    expect(() =>
      loadConfig({ ...base, JINXED_PROFILE: 'production', JINXED_DEV_AUTH: 'enabled' }),
    ).toThrow(ConfigError);
  });
  it('disables dev auth by default in production', () => {
    expect(loadConfig({ ...base, JINXED_PROFILE: 'production' }).devAuth).toBe(false);
  });
  it('rejects dev placeholder credentials in production', () => {
    expect(() =>
      loadConfig({
        ...base,
        JINXED_PROFILE: 'production',
        JINXED_S3_SECRET_KEY: 'jinxed-dev-only-not-a-secret',
      }),
    ).toThrow(/placeholder/);
  });
  it('rejects missing required values and invalid profiles', () => {
    expect(() => loadConfig({ ...base, JINXED_DB_APP_URL: '' })).toThrow(/JINXED_DB_APP_URL/);
    expect(() => parseProfile('prod')).toThrow(ConfigError);
    expect(() => loadConfig({ ...base, JINXED_API_PORT: '99999' })).toThrow(/PORT/);
  });
});
