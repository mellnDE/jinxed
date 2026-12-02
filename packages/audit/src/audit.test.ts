import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { AuditEvent, GENESIS_HASH, isValid } from '@jinxed/contracts';
import { canonicalJson, payloadDigest } from './canonical';
import { computeEventHash, prepareBody, type AuditEventRecord } from './chain';
import {
  createEd25519Signer,
  createMemoryCheckpointSink,
  generateEd25519KeyPair,
  checkpointKey,
  signCheckpoint,
  verifyCheckpointSignature,
} from './checkpoint';
import { verifyAudit, verifyChains } from './verify';
import { createPublicKey } from 'node:crypto';

const ORG = '00000000-0000-4000-8000-00000000a001';
const PROJECT = '00000000-0000-4000-8000-00000000a201';
const ACTOR = '00000000-0000-4000-8000-0000000000a1';

function chain(n: number): AuditEventRecord[] {
  const out: AuditEventRecord[] = [];
  let prev = GENESIS_HASH;
  for (let i = 1; i <= n; i++) {
    const pre = prepareBody(
      {
        stream: { kind: 'project', organizationId: ORG, projectId: PROJECT },
        actorId: ACTOR,
        action: 'project.update',
        resourceId: `project:${PROJECT}`,
        resourceVersion: i,
        decision: 'SUCCEEDED',
        reasonCodes: ['OK'],
        payload: { i },
      },
      randomUUID(),
      new Date(1_700_000_000_000 + i),
    );
    const body = { ...pre, sequence: i, prevHash: prev };
    const eventHash = computeEventHash(body);
    out.push({ ...body, eventHash });
    prev = eventHash;
  }
  return out;
}

describe('canonical JSON', () => {
  it('sorts keys recursively and is whitespace free', () => {
    expect(canonicalJson({ b: 1, a: { d: [3, { y: 1, x: 2 }], c: 'é' } })).toBe(
      '{"a":{"c":"é","d":[3,{"x":2,"y":1}]},"b":1}',
    );
    expect(canonicalJson({ a: undefined, b: null })).toBe('{"b":null}');
  });
  it('rejects values that would not survive a round trip', () => {
    expect(() => canonicalJson({ a: Number.NaN })).toThrow();
    expect(() => canonicalJson({ a: 2 ** 60 })).toThrow();
    expect(() => canonicalJson({ a: new Date() })).toThrow();
    expect(() => canonicalJson([undefined])).toThrow();
    expect(() => canonicalJson({ a: 1n })).toThrow();
  });
  it('digest is independent of key order', () => {
    expect(payloadDigest({ a: 1, b: 2 })).toBe(payloadDigest({ b: 2, a: 1 }));
  });
});

describe('event body (redaction before write)', () => {
  it('stores digests only and replaces unsafe identifiers by their digest', () => {
    const fakeToken = ['gh', 'p_', 'A'.repeat(36)].join('');
    const body = prepareBody(
      {
        stream: { kind: 'project', organizationId: ORG, projectId: PROJECT },
        actorId: ACTOR,
        action: 'artifact.read',
        resourceId: `path:/etc/passwd ${fakeToken}`,
        resourceVersion: 'v 1',
        decision: 'DENY',
        payload: { secret: fakeToken },
      },
      randomUUID(),
      new Date(),
    );
    const s = JSON.stringify(body);
    expect(s).not.toContain(fakeToken);
    expect(body.resourceId).toMatch(/^digest:[0-9a-f]{64}$/);
    expect(body.resourceVersion).toMatch(/^digest:/);
    expect(body.payloadDigest).toMatch(/^[0-9a-f]{64}$/);
  });
  it('rejects free-text reason codes and invalid actions', () => {
    const base = {
      stream: { kind: 'principal' as const },
      actorId: ACTOR,
      resourceId: 'x:1',
      decision: 'DENY' as const,
    };
    expect(() =>
      prepareBody({ ...base, action: 'a.b', reasonCodes: ['free text'] }, randomUUID(), new Date()),
    ).toThrow();
    expect(() =>
      prepareBody({ ...base, action: 'DROP TABLE' }, randomUUID(), new Date()),
    ).toThrow();
  });
  it('a project event conforms to the frozen AuditEvent contract', () => {
    const [e] = chain(1);
    expect(isValid(AuditEvent, e)).toBe(true);
  });
});

describe('chain verification (pure)', () => {
  it('an intact chain verifies', () => {
    expect(verifyChains(chain(5)).issues).toEqual([]);
  });
  it('detects a modified field', () => {
    const c = chain(4);
    c[1] = { ...c[1]!, decision: 'ALLOW' };
    expect(verifyChains(c).issues.map((i) => i.code)).toContain('HASH_MISMATCH');
  });
  it('detects a deleted middle event', () => {
    const c = chain(4);
    c.splice(1, 1);
    const codes = verifyChains(c).issues.map((i) => i.code);
    expect(codes).toContain('SEQUENCE_GAP');
    expect(codes).toContain('PREV_HASH_MISMATCH');
  });
  it('detects reordered sequence numbers', () => {
    const c = chain(3);
    const a = c[0]!.sequence;
    c[0] = { ...c[0]!, sequence: c[1]!.sequence };
    c[1] = { ...c[1]!, sequence: a };
    expect(verifyChains(c).issues.length).toBeGreaterThan(0);
  });
  it('detects a full rewrite with recomputed hashes only through a signed checkpoint', async () => {
    const original = chain(3);
    const kp = generateEd25519KeyPair();
    const signer = createEd25519Signer(kp.privatePem);
    const sink = createMemoryCheckpointSink();
    const head = original[2]!;
    const signed = signCheckpoint(
      {
        kind: 'jinxed.audit.checkpoint',
        version: 1,
        scope: 'db1',
        stream: head.stream,
        sequence: 3,
        headHash: head.eventHash,
        createdAt: new Date().toISOString(),
        keyId: signer.keyId,
      },
      signer,
    );
    const key = checkpointKey('db1', head.stream, 3);
    await sink.putNew(key, JSON.stringify(signed));
    await expect(sink.putNew(key, '{}')).rejects.toThrow(/already exists/); // write-once
    const keys = new Map([[kp.keyId, createPublicKey(kp.publicPem)]]);
    const index = [{ stream: head.stream, sequence: 3, objectKey: key }];
    const ok = await verifyAudit({
      records: original,
      checkpointIndex: index,
      sink,
      keys,
      scope: 'db1',
    });
    expect(ok.ok).toBe(true);
    expect(ok.checkpointsVerified).toBe(1);

    const rewritten = chain(3); // internally consistent, but a different history
    expect(verifyChains(rewritten).issues).toEqual([]);
    const bad = await verifyAudit({
      records: rewritten,
      checkpointIndex: index,
      sink,
      keys,
      scope: 'db1',
    });
    expect(bad.issues.map((i) => i.code)).toContain('CHECKPOINT_HEAD_MISMATCH');

    const truncated = await verifyAudit({
      records: original.slice(0, 2),
      checkpointIndex: index,
      sink,
      keys,
      scope: 'db1',
    });
    expect(truncated.issues.map((i) => i.code)).toContain('CHECKPOINT_BEYOND_CHAIN');
  });
  it('rejects forged or unknown-key checkpoints', () => {
    const kp = generateEd25519KeyPair();
    const other = generateEd25519KeyPair();
    const signer = createEd25519Signer(kp.privatePem);
    const doc = {
      kind: 'jinxed.audit.checkpoint' as const,
      version: 1 as const,
      scope: 's',
      stream: `project:${PROJECT}`,
      sequence: 1,
      headHash: 'a'.repeat(64),
      createdAt: new Date().toISOString(),
      keyId: signer.keyId,
    };
    const signed = signCheckpoint(doc, signer);
    const keys = new Map([[kp.keyId, createPublicKey(kp.publicPem)]]);
    expect(verifyCheckpointSignature(signed, keys).ok).toBe(true);
    expect(verifyCheckpointSignature({ ...signed, headHash: 'b'.repeat(64) }, keys)).toEqual({
      ok: false,
      code: 'CHECKPOINT_SIGNATURE_INVALID',
    });
    expect(
      verifyCheckpointSignature(signed, new Map([[kp.keyId, createPublicKey(other.publicPem)]])),
    ).toEqual({ ok: false, code: 'CHECKPOINT_SIGNATURE_INVALID' });
    expect(verifyCheckpointSignature(signed, new Map())).toEqual({
      ok: false,
      code: 'CHECKPOINT_UNKNOWN_KEY',
    });
    expect(verifyCheckpointSignature({ nope: 1 }, keys)).toEqual({
      ok: false,
      code: 'CHECKPOINT_MALFORMED',
    });
  });
});
