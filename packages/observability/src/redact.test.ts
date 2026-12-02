import { describe, expect, it } from 'vitest';
import { createLogger, redact, REDACTED } from './index';

describe('redaction', () => {
  it('redacts sensitive keys and token-like values', () => {
    const out = redact({
      password: 'hunter2',
      nested: { apiKey: 'x', note: 'token ghp_abcdefghijklmnopqrstuvwxyz0123456789 here' },
      url: 'postgres://user:supersecret@host/db',
      canary: 'JINXED_CANARY_abc123',
    }) as Record<string, unknown>;
    const s = JSON.stringify(out);
    expect(s).not.toContain('hunter2');
    expect(s).not.toContain('ghp_abcdefghijklmnopqrstuvwxyz0123456789');
    expect(s).not.toContain('supersecret');
    expect(s).not.toContain('JINXED_CANARY_abc123');
    expect((out.nested as Record<string, unknown>).apiKey).toBe(REDACTED);
  });
  it('logger output is redacted JSON', () => {
    const lines: string[] = [];
    createLogger({ sink: (l) => lines.push(l) }).info('x', { authorization: 'Bearer abc.def' });
    expect(lines[0]).not.toContain('abc.def');
    expect(JSON.parse(lines[0]!).level).toBe('info');
  });
});
