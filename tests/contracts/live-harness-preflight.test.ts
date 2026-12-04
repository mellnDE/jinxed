import { randomBytes, randomUUID } from 'node:crypto';
import { chmod, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { inspect } from 'node:util';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { LiveFileSecretBroker } from '../live/live-broker';
// @ts-expect-error plain ESM script without type declarations
import { preflight } from '../../scripts/live-preflight.mjs';

// WP-06: the live G06 entry is honest — without every operator input it reports BLOCKED with the exact missing names
// and never a value; the live-only broker serves handles bound to one adapter, project and purpose.
let dir: string;
let creds: string;
const value = () => ['live', 'test', randomBytes(12).toString('hex')].join('-');
let material: string;
beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), 'jx-live-'));
  creds = join(dir, 'creds.json');
  material = value();
  await writeFile(creds, JSON.stringify({ pi: material, codex: value() }));
  await chmod(creds, 0o600);
});
afterAll(async () => {
  await rm(dir, { recursive: true, force: true });
});

type Pre = { status: string; missing: string[]; adapters: { id: string; missing: string[] }[] };

describe('live G06 preflight', () => {
  it('no inputs → BLOCKED listing every missing operator input', () => {
    const r = preflight({}) as Pre;
    expect(r.status).toBe('BLOCKED');
    expect(r.missing.join('\n')).toMatch(
      /JINXED_LIVE=1[\s\S]*JINXED_LIVE_ACCOUNT_APPROVAL[\s\S]*CREDENTIALS_FILE/,
    );
    expect(r.adapters.map((a) => a.id)).toEqual(['pi', 'codex', 'claude-code']);
  });
  it('partial inputs stay BLOCKED (all three harnesses required); the report never contains a credential value', () => {
    const r = preflight({
      JINXED_LIVE: '1',
      JINXED_LIVE_ACCOUNT_APPROVAL: 'OPS-TEST',
      JINXED_LIVE_CREDENTIALS_FILE: creds,
      JINXED_LIVE_PI_BIN: process.execPath,
      JINXED_LIVE_CODEX_BIN: process.execPath,
      JINXED_LIVE_CLAUDE_CODE_BIN: process.execPath,
    }) as Pre;
    expect(r.status).toBe('BLOCKED');
    expect(r.adapters.find((a) => a.id === 'claude-code')!.missing).toEqual([
      'credentials file entry "claude-code"',
    ]);
    expect(JSON.stringify(r)).not.toContain(material);
  });
  it('the Pi key variable is configurable (Anthropic default, OpenAI path), anything else is refused (round 1 MINOR 8)', () => {
    expect((preflight({}) as Pre & { piKeyEnv: string }).piKeyEnv).toBe('ANTHROPIC_API_KEY');
    const openai = preflight({ JINXED_LIVE_PI_KEY_ENV: 'OPENAI_API_KEY' }) as Pre & {
      piKeyEnv: string;
    };
    expect(openai.piKeyEnv).toBe('OPENAI_API_KEY');
    expect(openai.missing.join('\n')).not.toMatch(/JINXED_LIVE_PI_KEY_ENV/);
    const bad = preflight({ JINXED_LIVE_PI_KEY_ENV: 'PATH' }) as Pre;
    expect(bad.missing.join('\n')).toMatch(/JINXED_LIVE_PI_KEY_ENV must be one of/);
  });
  it('a group/world-readable credentials file is refused', async () => {
    await chmod(creds, 0o644);
    const r = preflight({ JINXED_LIVE: '1', JINXED_LIVE_CREDENTIALS_FILE: creds }) as Pre;
    expect(r.missing).toContain('JINXED_LIVE_CREDENTIALS_FILE must be mode 0600 (owner only)');
    await chmod(creds, 0o600);
  });
});

describe('LiveFileSecretBroker (live only)', () => {
  it('issues a handle only for the ref’s adapter, project and purpose; redacted; revocable', async () => {
    const b = new LiveFileSecretBroker(creds);
    const project = randomUUID();
    const scope = { organizationId: randomUUID(), projectId: project, principalId: randomUUID() };
    const ref = `vault://live/pi/${project}`;
    const h = await b.resolve(ref, 'harness.provider.pi', scope);
    expect(h.use('harness.provider.pi', (m) => m)).toBe(material);
    expect(JSON.stringify(h)).not.toContain(material);
    expect(inspect(h)).not.toContain(material);
    await expect(b.resolve(ref, 'harness.provider.codex', scope)).rejects.toThrow(/not available/);
    await expect(
      b.resolve(ref, 'harness.provider.pi', { ...scope, projectId: randomUUID() }),
    ).rejects.toThrow(/not available/);
    await b.revoke(h.handleId);
    expect(() => h.use('harness.provider.pi', (m) => m)).toThrow(/unusable/);
  });
});
