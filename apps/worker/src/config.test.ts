import { describe, expect, it } from 'vitest';
import { loadWorkerConfig } from './config';

describe('worker config', () => {
  it('refuses to start with control-plane credentials in env', () => {
    expect(() => loadWorkerConfig({ JINXED_DB_APP_URL: 'postgres://x' })).toThrow(/refuses/);
    expect(() => loadWorkerConfig({ DATABASE_URL: 'postgres://x' })).toThrow(/refuses/);
    expect(() => loadWorkerConfig({ JINXED_NATS_PASSWORD: 'x' })).toThrow(/refuses/);
  });
  it('starts with a clean env', () => {
    expect(loadWorkerConfig({}).workerName).toBe('local-dev-worker');
  });
});
