import { describe, expect, it } from 'vitest';
import {
  assertRuntimeEnv,
  ConfigError,
  loadConfig,
  loadEnv,
  parseProfile,
  parseTrustProxy,
} from './index';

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

describe('provisioning-only credentials (WP-05 review round 2, MINOR 5)', () => {
  it('runtime loadEnv never takes the NATS provisioning password from .env; runtime services refuse it in env', async () => {
    const { mkdtemp, rm, writeFile } = await import('node:fs/promises');
    const { tmpdir } = await import('node:os');
    const { join } = await import('node:path');
    const dir = await mkdtemp(join(tmpdir(), 'jinxed-cfg-'));
    try {
      const pw = ['jinxed', 'dev', 'only', 'x'.repeat(12)].join('-'); // assembled at runtime
      await writeFile(
        join(dir, '.env'),
        `JINXED_PROFILE=development\nJINXED_NATS_ADMIN_PASSWORD=${pw}\nJINXED_NATS_ADMIN_USER=jinxed_admin\n`,
      );
      const runtime = await loadEnv(dir);
      expect(runtime.JINXED_NATS_ADMIN_PASSWORD).toBeUndefined();
      expect(runtime.JINXED_NATS_ADMIN_USER).toBe('jinxed_admin');
      expect(() => assertRuntimeEnv(runtime)).not.toThrow();
      const prov = await loadEnv(dir, { provisioning: true });
      expect(prov.JINXED_NATS_ADMIN_PASSWORD).toBe(pw);
      expect(() => assertRuntimeEnv(prov)).toThrow(ConfigError);
      expect(() => assertRuntimeEnv({ JINXED_NATS_ADMIN_PASSWORD: pw })).toThrow(
        /provisioning-only/,
      );
      let msg = '';
      try {
        assertRuntimeEnv({ JINXED_NATS_ADMIN_PASSWORD: pw });
      } catch (e) {
        msg = (e as Error).message;
      }
      expect(msg).toMatch(/JINXED_NATS_ADMIN_PASSWORD/);
      expect(msg).not.toContain(pw); // names only, never the value
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe('JINXED_API_TRUST_PROXY (review round 2)', () => {
  it('defaults to direct connections; accepts a hop count or proxy IPs/CIDRs; refuses anything else', () => {
    expect(loadConfig(base).api.trustProxy).toBe(false);
    expect(parseTrustProxy('')).toBe(false);
    expect(parseTrustProxy('2')).toBe(2);
    expect(parseTrustProxy('10.0.0.0/8, ::1')).toEqual(['10.0.0.0/8', '::1']);
    for (const bad of ['0', '11', 'true', '*', 'proxy.example.test', '10.0.0.1;rm'])
      expect(() => parseTrustProxy(bad), bad).toThrow(ConfigError);
  });
});

describe('M2.5 secretBroker & llmProxy config', () => {
  it('defaults safely in development and rejects dev placeholders in production', () => {
    const devCfg = loadConfig(base);
    expect(devCfg.secretBroker.backend).toBe('fake');
    expect(devCfg.secretBroker.storeDir).toBe('.jinxed-secrets');
    expect(devCfg.llmProxy.allowLocalProviders).toBe(true);
    expect(devCfg.llmProxy.localProviderAllowlist).toContain('127.0.0.1:11434');

    const localEncCfg = loadConfig({
      ...base,
      JINXED_SECRET_BROKER: 'local-encrypted', // secret-scan:allow backend enum literal value
      JINXED_LOCAL_SECRET_KEY: 'custom-dev-key-at-least-16-chars', // secret-scan:allow unit test key fixture
    });
    expect(localEncCfg.secretBroker.backend).toBe('local-encrypted');
    expect(localEncCfg.secretBroker.localKey).toBe('custom-dev-key-at-least-16-chars');

    expect(() =>
      loadConfig({
        ...base,
        JINXED_PROFILE: 'production',
        JINXED_LOCAL_SECRET_KEY: 'jinxed-dev-only-not-a-secret',
      }),
    ).toThrow(/placeholder/);

    const prodCfg = loadConfig({ ...base, JINXED_PROFILE: 'production' });
    expect(prodCfg.secretBroker.backend).toBe('local-encrypted');
    expect(prodCfg.secretBroker.localKey).toBeNull();
    expect(prodCfg.llmProxy.allowLocalProviders).toBe(false);
  });
});
