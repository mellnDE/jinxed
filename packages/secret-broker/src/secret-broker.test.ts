import { inspect } from 'node:util';
import { describe, expect, it } from 'vitest';
import { FakeSecretBroker, HANDLE_TTL_MS, createSecretBroker, resolveRegistered } from './index';

const scope = {
  organizationId: '00000000-0000-4000-8000-00000000a001',
  projectId: '00000000-0000-4000-8000-00000000a201',
  principalId: '00000000-0000-4000-8000-0000000000a1',
};
const REF = 'fake://acme/deploy-token';

function broker(now = () => new Date()) {
  const b = new FakeSecretBroker(now);
  b.register(REF, {
    organizationId: scope.organizationId,
    projectId: scope.projectId,
    purposes: ['fake.external_write'],
  });
  return b;
}

describe('secret broker port (fake)', () => {
  it('issues a scoped, purpose-bound handle; material carries a runtime canary', async () => {
    const b = broker();
    const h = await b.resolve(REF, 'fake.external_write', scope);
    const m = h.use('fake.external_write', (v) => v);
    expect(m).toMatch(/^JINXED_CANARY_[0-9a-f]{24}-fake-dev-only$/);
    expect(b.canariesForLeakTests()).toHaveLength(1);
  });
  it('never serializes material (JSON, inspect, String)', async () => {
    const b = broker();
    const h = await b.resolve(REF, 'fake.external_write', scope);
    const canary = b.canariesForLeakTests()[0]!;
    for (const s of [
      JSON.stringify(h),
      inspect(h, { showHidden: true, depth: 5 }),
      String(h),
      JSON.stringify({ h }),
    ]) {
      expect(s).not.toContain(canary);
    }
    expect(Object.values(h)).not.toContain(expect.stringContaining('CANARY'));
  });
  it('denies other scopes, purposes and unknown refs', async () => {
    const b = broker();
    await expect(b.resolve(REF, 'git.branch.push', scope)).rejects.toMatchObject({
      details: { reason: 'PURPOSE_NOT_ALLOWED' },
    });
    await expect(
      b.resolve(REF, 'fake.external_write', {
        ...scope,
        projectId: '00000000-0000-4000-8000-00000000b201',
      }),
    ).rejects.toMatchObject({ details: { reason: 'SCOPE_MISMATCH' } });
    await expect(b.resolve('fake://other', 'fake.external_write', scope)).rejects.toMatchObject({
      details: { reason: 'UNKNOWN_REF' },
    });
    await expect(b.resolve('https://x', 'fake.external_write', scope)).rejects.toMatchObject({
      details: { reason: 'INVALID_REF' },
    });
  });
  it('handles are short-lived, revocable, purpose-checked and invalidated by rotation', async () => {
    let t = Date.now();
    const b = broker(() => new Date(t));
    const h1 = await b.resolve(REF, 'fake.external_write', scope);
    expect(() => h1.use('other', (v) => v)).toThrow(/not available/);
    t += HANDLE_TTL_MS;
    expect(() => h1.use('fake.external_write', (v) => v)).toThrow(
      expect.objectContaining({ details: { reason: 'HANDLE_EXPIRED' } }),
    );
    const h2 = await b.resolve(REF, 'fake.external_write', scope);
    await b.revoke(h2.handleId);
    expect(() => h2.use('fake.external_write', (v) => v)).toThrow(
      expect.objectContaining({ details: { reason: 'HANDLE_REVOKED' } }),
    );
    const h3 = await b.resolve(REF, 'fake.external_write', scope);
    const before = h3.use('fake.external_write', (v) => v);
    await b.rotate(REF);
    expect(() => h3.use('fake.external_write', (v) => v)).toThrow(
      expect.objectContaining({ details: { reason: 'SECRET_ROTATED' } }),
    );
    const h4 = await b.resolve(REF, 'fake.external_write', scope);
    expect(h4.use('fake.external_write', (v) => v)).not.toBe(before);
  });
  it('production profile without a real backend fails closed', () => {
    expect(() => createSecretBroker({ profile: 'production' })).toThrow(/operator decision/);
    expect(createSecretBroker({ profile: 'test' }).kind).toBe('fake');
  });
});

describe('registered binding enforced at the port (review WP-03 #9)', () => {
  const registered = (purposes: string[], projectId = scope.projectId) => ({
    ref: REF,
    organizationId: scope.organizationId,
    projectId,
    purposes,
  });
  it('refuses a purpose that is not registered for the ref, even when the backend would allow it', async () => {
    const b = broker();
    await expect(
      resolveRegistered(b, registered(['report.read']), 'fake.external_write', scope),
    ).rejects.toMatchObject({ details: { reason: 'PURPOSE_NOT_REGISTERED' } });
    expect(b.canariesForLeakTests()).toHaveLength(1);
  });
  it('refuses a registered ref of another project', async () => {
    await expect(
      resolveRegistered(
        broker(),
        registered(['fake.external_write'], '00000000-0000-4000-8000-00000000a202'),
        'fake.external_write',
        scope,
      ),
    ).rejects.toMatchObject({ details: { reason: 'SCOPE_MISMATCH' } });
  });
  it('resolves when purpose and scope match the registration', async () => {
    const h = await resolveRegistered(
      broker(),
      registered(['fake.external_write']),
      'fake.external_write',
      scope,
    );
    expect(h.purpose).toBe('fake.external_write');
  });
});
