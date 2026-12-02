import { describe, expect, it } from 'vitest';
import { createLogger, redact, REDACTED } from './index';

// Credential-shaped values are assembled at runtime so no literal token exists in the source tree.
const FAKE_GH = ['ghp', 'abcdefghijklmnopqrstuvwxyz0123456789'].join('_');
const FAKE_URL = ['postgres://user', 'supersecret@host/db'].join(':');

describe('redaction', () => {
  it('redacts sensitive keys and token-like values', () => {
    const out = redact({
      password: 'hunter2',
      nested: { apiKey: 'x', note: `token ${FAKE_GH} here` },
      url: FAKE_URL,
      canary: 'JINXED_CANARY_abc123',
    }) as Record<string, unknown>;
    const s = JSON.stringify(out);
    expect(s).not.toContain('hunter2');
    expect(s).not.toContain(FAKE_GH);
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
