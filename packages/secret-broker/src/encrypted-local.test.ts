import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { inspect } from 'node:util';
import { describe, expect, it } from 'vitest';
import { EncryptedLocalSecretBroker, LOCALENC_REF_RE } from './encrypted-local';

const ORG_A = '00000000-0000-4000-8000-00000000a001';
const ORG_B = '00000000-0000-4000-8000-00000000b001';
const PROJ_1 = '00000000-0000-4000-8000-00000000a201';
const USER_1 = '00000000-0000-4000-8000-0000000000a1';
const FAKE_KEY = 'sk-ant-api03-test-secret-not-real-0123456789abcdef'; // secret-scan:allow synthetic test fixture value

describe('EncryptedLocalSecretBroker (AES-256-GCM)', () => {
  it('stores encrypted ciphertext on disk (no plaintext on disk) and resolves org-scoped handles', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'jinxed-sec-'));
    try {
      const b = new EncryptedLocalSecretBroker({
        storeDir: dir,
        masterKey: 'test-master-key-with-sufficient-entropy-1234',
        profile: 'test',
      });
      const stored = await b.store({
        organizationId: ORG_A,
        name: 'anthropic-main',
        purposes: ['llm.proxy'],
        plaintext: FAKE_KEY,
      });
      expect(stored.ref).toMatch(LOCALENC_REF_RE);
      expect(stored.version).toBe(1);

      const disk = await readFile(join(dir, 'secrets.json'), 'utf8');
      expect(disk).not.toContain(FAKE_KEY);
      expect(disk).toContain('ciphertext');

      const handle = await b.resolve(stored.ref, 'llm.proxy', {
        organizationId: ORG_A,
        projectId: PROJ_1,
        principalId: USER_1,
      });
      expect(handle.use('llm.proxy', (v) => v)).toBe(FAKE_KEY);
      expect(JSON.stringify(handle)).not.toContain(FAKE_KEY);
      expect(inspect(handle, { showHidden: true, depth: 5 })).not.toContain(FAKE_KEY);
      expect(String(handle)).not.toContain(FAKE_KEY);

      // Re-instantiating from disk works with the same master key
      const b2 = new EncryptedLocalSecretBroker({
        storeDir: dir,
        masterKey: 'test-master-key-with-sufficient-entropy-1234',
        profile: 'test',
      });
      const h2 = await b2.resolve(stored.ref, 'llm.proxy', {
        organizationId: ORG_A,
        projectId: PROJ_1,
        principalId: USER_1,
      });
      expect(h2.use('llm.proxy', (v) => v)).toBe(FAKE_KEY);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('denies cross-org access, wrong purpose, rotated handles, revoked handles, and production placeholder keys', async () => {
    expect(
      () =>
        new EncryptedLocalSecretBroker({
          storeDir: '/tmp/unused',
          masterKey: 'jinxed-dev-only-not-a-secret',
          profile: 'production',
        }),
    ).toThrow(/placeholder/);

    const dir = await mkdtemp(join(tmpdir(), 'jinxed-sec-'));
    try {
      let nowMs = Date.now();
      const b = new EncryptedLocalSecretBroker({
        storeDir: dir,
        masterKey: 'another-test-master-key-32bytes-minimum',
        profile: 'test',
        now: () => new Date(nowMs),
      });
      const stored = await b.store({
        organizationId: ORG_A,
        name: 'openai-main',
        purposes: ['llm.proxy'],
        plaintext: FAKE_KEY,
      });

      await expect(
        b.resolve(stored.ref, 'llm.proxy', {
          organizationId: ORG_B,
          projectId: null,
          principalId: USER_1,
        }),
      ).rejects.toMatchObject({ details: { reason: 'SCOPE_MISMATCH' } });

      await expect(
        b.resolve(stored.ref, 'git.branch.push', {
          organizationId: ORG_A,
          projectId: PROJ_1,
          principalId: USER_1,
        }),
      ).rejects.toMatchObject({ details: { reason: 'PURPOSE_NOT_ALLOWED' } });

      const h = await b.resolve(stored.ref, 'llm.proxy', {
        organizationId: ORG_A,
        projectId: PROJ_1,
        principalId: USER_1,
      });
      await b.rotate(stored.ref);
      expect(() => h.use('llm.proxy', (v) => v)).toThrow(/revoked/);

      const h2 = await b.resolve(stored.ref, 'llm.proxy', {
        organizationId: ORG_A,
        projectId: PROJ_1,
        principalId: USER_1,
      });
      nowMs += 60_000;
      expect(() => h2.use('llm.proxy', (v) => v)).toThrow(/expired/);

      await expect(b.deleteRef(stored.ref, ORG_B)).rejects.toMatchObject({
        details: { reason: 'SCOPE_MISMATCH' },
      });
      await b.deleteRef(stored.ref, ORG_A);
      expect(await b.hasRef(stored.ref, ORG_A)).toBe(false);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
