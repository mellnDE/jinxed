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
  it('redacts userinfo in any URL scheme and key=value secrets inside strings', () => {
    const nats = ['nats://u', 'natspw@h:4222'].join(':');
    const http = ['https://u', 'httppw@example.test/x'].join(':');
    const kv = ['connect password', 'kvsecret1 host=x'].join('=');
    const s = JSON.stringify(redact({ a: nats, b: http, c: kv }));
    expect(s).not.toMatch(/natspw|httppw|kvsecret1/);
    expect(s).toContain('host=x');
  });
  it('logger output is redacted JSON', () => {
    const lines: string[] = [];
    createLogger({ sink: (l) => lines.push(l) }).info('x', { authorization: 'Bearer abc.def' });
    expect(lines[0]).not.toContain('abc.def');
    expect(JSON.parse(lines[0]!).level).toBe('info');
  });
});

describe('jinxed worker tokens (WP-05 review round 1, MINOR 11)', () => {
  // Assembled at runtime: no token-shaped literal in the source tree.
  const enroll = ['jxe', 'A'.repeat(20) + 'b_c-d' + '9'.repeat(18)].join('_');
  const session = ['jxw', 'Z'.repeat(43)].join('_');
  it('redacts jxe_/jxw_ tokens anywhere in values (free text, headers, errors) and through the logger', () => {
    const out = JSON.stringify(
      redact({
        note: `enroll with ${enroll} now`,
        header: `Bearer-less ${session}`,
        list: [session],
        err: new Error(`bad token ${enroll}`),
      }),
    );
    expect(out).not.toContain(enroll);
    expect(out).not.toContain(session);
    expect(out).not.toMatch(/jx[ew]_[A-Za-z0-9_-]{16,}/);
    const lines: string[] = [];
    const log = createLogger({ level: 'info', sink: (l) => lines.push(l) });
    log.info(`token ${session}`, { detail: `x=${enroll}` });
    expect(lines.join('\n')).not.toMatch(/jx[ew]_[A-Za-z0-9_-]{16,}/);
  });
  it('leaves unrelated words alone', () => {
    expect(redact('jxe_short and myjxw_notatoken_because_prefixed')).toBe(
      'jxe_short and myjxw_notatoken_because_prefixed',
    );
  });
});
