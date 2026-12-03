import { describe, expect, it } from 'vitest';
import { loadWorkerConfig } from './config';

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
  it('starts with a clean env', () => {
    expect(loadWorkerConfig({}).workerName).toBe('local-dev-worker');
  });
});

describe('worker config (WP-05)', () => {
  it('accepts only well-formed enrollment tokens and known sandbox kinds', () => {
    const token = `jxe_${'a'.repeat(43)}`;
    expect(loadWorkerConfig({ JINXED_WORKER_ENROLLMENT_TOKEN: token }).enrollmentToken).toBe(token);
    expect(() => loadWorkerConfig({ JINXED_WORKER_ENROLLMENT_TOKEN: 'nope' })).toThrow(/token/);
    expect(() => loadWorkerConfig({ JINXED_WORKER_SANDBOX: 'none' })).toThrow(/SANDBOX/);
    expect(loadWorkerConfig({}).enrollmentToken).toBeNull();
  });
});
