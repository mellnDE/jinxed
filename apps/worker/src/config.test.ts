import { describe, expect, it } from 'vitest';
import { checkGatewayUrl, forbiddenWorkerEnvKeys, loadWorkerConfig } from './config';

describe('worker config', () => {
  it('refuses to start with control-plane credentials in env', () => {
    expect(() => loadWorkerConfig({ JINXED_DB_APP_URL: 'postgres://x' })).toThrow(/refuses/);
    expect(() => loadWorkerConfig({ DATABASE_URL: 'postgres://x' })).toThrow(/refuses/);
    expect(() => loadWorkerConfig({ JINXED_NATS_PASSWORD: 'x' })).toThrow(/refuses/);
    expect(() => loadWorkerConfig({ AWS_SECRET_ACCESS_KEY: 'x' })).toThrow(/refuses/);
    expect(() => loadWorkerConfig({ PGPASSFILE: '/x' })).toThrow(/refuses/);
    const url = ['nats://u', 'p@127.0.0.1:4222'].join(':');
    expect(() => loadWorkerConfig({ JINXED_WORKER_GATEWAY_URL: url })).toThrow(/refuses/);
  });
  it('starts with a clean env (development profile: loopback http default)', () => {
    expect(loadWorkerConfig({ JINXED_PROFILE: 'development' }).workerName).toBe('local-dev-worker');
  });
});

describe('worker config (WP-05)', () => {
  it('accepts only well-formed enrollment tokens and known sandbox kinds', () => {
    const token = `jxe_${'a'.repeat(43)}`;
    expect(
      loadWorkerConfig({ JINXED_PROFILE: 'test', JINXED_WORKER_ENROLLMENT_TOKEN: token })
        .enrollmentToken,
    ).toBe(token);
    expect(() => loadWorkerConfig({ JINXED_WORKER_ENROLLMENT_TOKEN: 'nope' })).toThrow(/token/);
    expect(() => loadWorkerConfig({ JINXED_WORKER_SANDBOX: 'none' })).toThrow(/SANDBOX/);
    expect(loadWorkerConfig({ JINXED_PROFILE: 'test' }).enrollmentToken).toBeNull();
  });
});

describe('worker config: review round 1 (MINOR 5 env deny patterns, MINOR 8 workspace, MINOR 11 gateway URL)', () => {
  const dev = { JINXED_PROFILE: 'development' };
  it.each([
    'JINXED_NATS_CONSUMER_USER',
    'JINXED_NATS_CONSUMER_PASSWORD',
    'JINXED_NATS_ADMIN_PASSWORD',
    'JINXED_NATS_URL',
    'NATS_TOKEN',
    'JINXED_S3_SECRET_KEY',
    'AWS_ACCESS_KEY_ID',
    'SOME_VENDOR_SECRET',
    'ANY_PASSWORD',
    'GITHUB_TOKEN',
    'OPENAI_API_KEY',
    'TLS_PRIVATE_KEY',
    'CLOUD_CREDENTIALS',
    'DB_PASSWORD_FILE',
  ])('refuses %s (prefix / credential-shaped name)', (k) => {
    expect(forbiddenWorkerEnvKeys({ [k]: 'x' })).toEqual([k]);
    expect(() => loadWorkerConfig({ ...dev, [k]: 'x' })).toThrow(/refuses/);
  });
  it("allowlists only the worker's own enrollment token variables", () => {
    expect(
      forbiddenWorkerEnvKeys({
        JINXED_WORKER_ENROLLMENT_TOKEN: 'x',
        JINXED_WORKER_ENROLLMENT_TOKEN_FILE: '/x',
      }),
    ).toEqual([]);
    expect(forbiddenWorkerEnvKeys({ JINXED_WORKER_SESSION_TOKEN: 'x' })).toEqual([
      'JINXED_WORKER_SESSION_TOKEN',
    ]);
  });
  it('gateway URL: https always; plain http only to loopback in development/test; never userinfo', () => {
    expect(checkGatewayUrl('https://gw.example.test', 'production')).toBe(
      'https://gw.example.test',
    );
    expect(checkGatewayUrl('https://gw.example.test', undefined)).toBe('https://gw.example.test');
    expect(checkGatewayUrl('http://127.0.0.1:4000', 'development')).toBe('http://127.0.0.1:4000');
    expect(checkGatewayUrl('http://[::1]:4000', 'test')).toBe('http://[::1]:4000');
    expect(checkGatewayUrl('http://localhost:4000', 'test')).toBe('http://localhost:4000');
    expect(() => checkGatewayUrl('http://127.0.0.1:4000', 'production')).toThrow(/https/);
    expect(() => checkGatewayUrl('http://127.0.0.1:4000', undefined)).toThrow(/https/);
    expect(() => checkGatewayUrl('http://gw.example.test', 'development')).toThrow(/https/);
    expect(() => checkGatewayUrl('http://10.0.0.5:4000', 'test')).toThrow(/https/);
    expect(() => checkGatewayUrl('http://127.0.0.1.example.test', 'test')).toThrow(/https/);
    expect(() => checkGatewayUrl('ftp://127.0.0.1', 'test')).toThrow(/https/);
    expect(() =>
      checkGatewayUrl(['https://u', 'p@gw.example.test'].join(':'), 'production'),
    ).toThrow();
    expect(() => checkGatewayUrl('not a url', 'test')).toThrow(/invalid/);
    expect(() => loadWorkerConfig({})).toThrow(/https/); // no profile = production: the http default is refused
  });
  it('workspace root: dedicated default, absolute, never a shared temp dir outside tests; quota default 256 MiB', () => {
    const c = loadWorkerConfig(dev);
    expect(c.workspaceRoot).toBe('/var/lib/jinxed-worker/workspaces');
    expect(c.workspaceQuotaBytes).toBe(256 * 1024 * 1024);
    expect(
      loadWorkerConfig({ ...dev, JINXED_WORKER_WORKSPACE_QUOTA_MB: '64' }).workspaceQuotaBytes,
    ).toBe(64 * 1024 * 1024);
    expect(() => loadWorkerConfig({ ...dev, JINXED_WORKER_WORKSPACE_QUOTA_MB: '-1' })).toThrow();
    expect(() =>
      loadWorkerConfig({
        JINXED_WORKER_GATEWAY_URL: 'https://gw.example.test',
        JINXED_WORKER_WORKSPACE_QUOTA_MB: '0',
      }),
    ).toThrow(/development or test/);
    expect(
      loadWorkerConfig({ ...dev, JINXED_WORKER_WORKSPACE_QUOTA_MB: '0' }).workspaceQuotaBytes,
    ).toBeUndefined();
    expect(
      loadWorkerConfig({ JINXED_PROFILE: 'test', JINXED_WORKER_WORKSPACE_QUOTA_MB: '0' })
        .workspaceQuotaBytes,
    ).toBeUndefined();
    for (const root of ['/tmp/ws', '/var/tmp/x', '/dev/shm/x', '/tmp'])
      expect(() => loadWorkerConfig({ ...dev, JINXED_WORKER_WORKSPACE_ROOT: root })).toThrow(
        /shared temp/,
      );
    expect(() => loadWorkerConfig({ ...dev, JINXED_WORKER_WORKSPACE_ROOT: 'rel/ws' })).toThrow(
      /absolute/,
    );
    expect(() => loadWorkerConfig({ ...dev, JINXED_WORKER_WORKSPACE_ROOT: '/srv/../tmp' })).toThrow(
      /absolute/,
    );
    expect(
      loadWorkerConfig({ JINXED_PROFILE: 'test', JINXED_WORKER_WORKSPACE_ROOT: '/tmp/ws' })
        .workspaceRoot,
    ).toBe('/tmp/ws');
  });
});

describe('worker config: harness selection (WP-06, fail closed)', () => {
  it('defaults to the fake harness; unknown kinds are refused', () => {
    expect(loadWorkerConfig({ JINXED_PROFILE: 'development' }).harness).toBe('fake');
    expect(() =>
      loadWorkerConfig({ JINXED_PROFILE: 'development', JINXED_WORKER_HARNESS: 'gpt' }),
    ).toThrow(/UNKNOWN_HARNESS/);
  });
  it('a real adapter cannot start: the worker has no secret broker channel (all reasons listed)', () => {
    for (const kind of ['pi', 'codex', 'claude-code']) {
      expect(() =>
        loadWorkerConfig({
          JINXED_PROFILE: 'development',
          JINXED_WORKER_HARNESS: kind,
          JINXED_WORKER_NATIVE_MODE: 'dedicated-host',
          JINXED_WORKER_HARNESS_BIN: '/usr/local/bin/x',
          JINXED_WORKER_HARNESS_CREDENTIAL_REF: 'vault://jinxed/harness',
        }),
      ).toThrow(/NO_WORKER_SECRET_BROKER/);
      expect(() => loadWorkerConfig({ JINXED_WORKER_HARNESS: kind })).toThrow(
        /UNVERIFIED_ADAPTER_IN_PRODUCTION.*NATIVE_MODE_NOT_ACKNOWLEDGED/,
      );
    }
  });
  it('the credential reference variable is not credential-shaped (no material, a broker ref)', () => {
    expect(forbiddenWorkerEnvKeys({ JINXED_WORKER_HARNESS_CREDENTIAL_REF: 'vault://x' })).toEqual(
      [],
    );
    // a provider key in the worker env is still refused outright
    expect(forbiddenWorkerEnvKeys({ ANTHROPIC_API_KEY: 'x', CODEX_API_KEY: 'x' })).toHaveLength(2);
  });
});
