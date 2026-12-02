import { readFile, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  ActionRequest,
  AgentMessage,
  AgentMessageDraft,
  AgentResult,
  assertPayloadWithinLimit,
  MAX_MESSAGE_PAYLOAD_BYTES,
  CONTRACT_SCHEMAS_V1,
  EventEnvelope,
  EVENT_TYPES,
  isValid,
  parseContract,
  JinxedError,
} from '@jinxed/contracts';

const SCHEMA_DIR = join(import.meta.dirname, '..', '..', 'packages', 'contracts', 'schemas', 'v1');

function message(over: Record<string, unknown> = {}) {
  return {
    schemaVersion: 1,
    messageId: randomUUID(),
    organizationId: randomUUID(),
    projectId: randomUUID(),
    taskId: randomUUID(),
    attemptId: randomUUID(),
    senderId: 'agent:primary',
    recipientId: 'agent:executor-1',
    senderSessionId: randomUUID(),
    recipientSessionId: randomUUID(),
    type: 'task',
    correlationId: randomUUID(),
    idempotencyKey: 'idem-0001',
    createdAt: new Date().toISOString(),
    classification: 'internal',
    payload: { text: 'do the thing' },
    artifactRefs: [`artifact:${randomUUID()}@1`],
    ...over,
  };
}

describe('contract freeze v1', () => {
  it('committed JSON schemas equal the source schemas (changes require explicit export + review)', async () => {
    const files = (await readdir(SCHEMA_DIR)).filter((f) => f.endsWith('.schema.json')).sort();
    expect(files).toEqual(
      Object.keys(CONTRACT_SCHEMAS_V1)
        .map((n) => `${n}.schema.json`)
        .sort(),
    );
    for (const [name, schema] of Object.entries(CONTRACT_SCHEMAS_V1)) {
      const committed = JSON.parse(await readFile(join(SCHEMA_DIR, `${name}.schema.json`), 'utf8'));
      expect(committed, name).toEqual(JSON.parse(JSON.stringify(schema)));
    }
  });
});

describe('AgentMessage v1', () => {
  it('accepts a well-formed message', () => {
    expect(isValid(AgentMessage, message())).toBe(true);
  });
  it('rejects unknown fields (identity fields are excluded from agent input via AgentMessageDraft)', () => {
    expect(isValid(AgentMessage, message({ grantAccess: true }))).toBe(false);
    expect(isValid(AgentMessage, message({ principalOverride: 'admin' }))).toBe(false);
  });
  it('rejects wrong schema version, bad type, bad artifact refs, too many refs', () => {
    expect(isValid(AgentMessage, message({ schemaVersion: 2 }))).toBe(false);
    expect(isValid(AgentMessage, message({ type: 'exec' }))).toBe(false);
    expect(isValid(AgentMessage, message({ artifactRefs: ['s3://bucket/key'] }))).toBe(false);
    expect(
      isValid(
        AgentMessage,
        message({ artifactRefs: Array.from({ length: 65 }, () => `artifact:${randomUUID()}`) }),
      ),
    ).toBe(false);
    expect(isValid(AgentMessage, message({ projectId: 'not-a-uuid' }))).toBe(false);
  });
  it('parseContract throws typed VALIDATION_ERROR without echoing input', () => {
    try {
      parseContract(AgentMessage, message({ senderId: '<script>alert(1)</script>' }));
      expect.unreachable();
    } catch (e) {
      expect(e).toBeInstanceOf(JinxedError);
      expect((e as JinxedError).code).toBe('VALIDATION_ERROR');
      expect((e as Error).message).not.toContain('<script>');
    }
  });
});

describe('ActionRequest / AgentResult / EventEnvelope', () => {
  const ar = {
    principalId: 'agent:executor-1',
    organizationId: randomUUID(),
    projectId: randomUUID(),
    taskId: randomUUID(),
    attemptId: randomUUID(),
    action: 'git.pr.merge',
    resourceId: 'repo:1/pr:2',
    payloadHash: 'a'.repeat(64),
    riskClass: 'high',
    classification: 'internal',
    idempotencyKey: 'idem-merge-1',
  };
  it('validates action names and payload hashes', () => {
    expect(isValid(ActionRequest, ar)).toBe(true);
    expect(isValid(ActionRequest, { ...ar, action: 'MERGE' })).toBe(false);
    expect(isValid(ActionRequest, { ...ar, payloadHash: 'xyz' })).toBe(false);
    expect(isValid(ActionRequest, { ...ar, riskClass: 'none' })).toBe(false);
  });
  it('AgentResult requires provenance incl. fake flag and nullable usage', () => {
    const r = {
      status: 'succeeded',
      attemptId: randomUUID(),
      sessionId: randomUUID(),
      providerSessionId: null,
      outputArtifactRefs: [],
      claimRefs: [],
      errorClass: null,
      usage: null,
      provenance: {
        harness: 'fake',
        harnessVersion: '1',
        modelFamily: null,
        model: null,
        fake: true,
        completedAt: new Date().toISOString(),
      },
    };
    expect(isValid(AgentResult, r)).toBe(true);
    const { fake: _f, ...noFake } = r.provenance;
    expect(isValid(AgentResult, { ...r, provenance: noFake })).toBe(false);
    expect(isValid(AgentResult, { ...r, errorClass: 'oops' })).toBe(false);
  });
  it('event envelope only accepts catalogued event types', () => {
    const e = {
      eventId: randomUUID(),
      type: EVENT_TYPES[0],
      schemaVersion: 1,
      organizationId: randomUUID(),
      projectId: null,
      actor: 'user:alice',
      correlationId: randomUUID(),
      causationId: null,
      occurredAt: new Date().toISOString(),
      aggregateId: 'project:1',
      aggregateVersion: 1,
      payload: {},
    };
    expect(isValid(EventEnvelope, e)).toBe(true);
    expect(isValid(EventEnvelope, { ...e, type: 'project.hacked' })).toBe(false);
  });
});

describe('contract freeze v1 — manifest and golden fixtures (protected, ADR-0010)', () => {
  it('committed schemas match the protected MANIFEST.sha256 (any v1 change needs an explicit manifest update)', async () => {
    const { createHash } = await import('node:crypto');
    const manifest = (await readFile(join(SCHEMA_DIR, 'MANIFEST.sha256'), 'utf8'))
      .trim()
      .split('\n');
    const files = (await readdir(SCHEMA_DIR)).filter((f) => f.endsWith('.schema.json')).sort();
    expect(manifest.map((l) => l.split('  ')[1])).toEqual(files);
    for (const line of manifest) {
      const [hash, file] = line.split('  ');
      const actual = createHash('sha256')
        .update(await readFile(join(SCHEMA_DIR, file!)))
        .digest('hex');
      expect(actual, file).toBe(hash);
    }
  });
  it('golden v1 fixtures keep validating (backward compatibility)', async () => {
    const dir = join(import.meta.dirname, 'fixtures', 'v1');
    const fixtures = (await readdir(dir)).filter((f) => f.endsWith('.json'));
    expect(fixtures.length).toBeGreaterThanOrEqual(7);
    for (const f of fixtures) {
      const name = f.replace('.json', '') as keyof typeof CONTRACT_SCHEMAS_V1;
      const schema = CONTRACT_SCHEMAS_V1[name];
      expect(schema, f).toBeDefined();
      expect(isValid(schema, JSON.parse(await readFile(join(dir, f), 'utf8'))), f).toBe(true);
    }
  });
});

describe('AgentMessageDraft — agents cannot supply identity (review finding N2)', () => {
  const draft = {
    recipientId: 'agent:x',
    type: 'question',
    idempotencyKey: 'idem-0001',
    classification: 'internal',
    payload: {},
    artifactRefs: [],
  };
  it('accepts a minimal draft', () => {
    expect(isValid(AgentMessageDraft, draft)).toBe(true);
  });
  it.each([
    'senderId',
    'senderSessionId',
    'organizationId',
    'projectId',
    'taskId',
    'attemptId',
    'messageId',
    'schemaVersion',
  ])('rejects agent-supplied %s', (field) => {
    expect(
      isValid(AgentMessageDraft, { ...draft, [field]: field.endsWith('Id') ? randomUUID() : 1 }),
    ).toBe(false);
  });
  it('bounded payload is enforced', () => {
    expect(() => assertPayloadWithinLimit({ x: 'a'.repeat(MAX_MESSAGE_PAYLOAD_BYTES) })).toThrow(
      /exceeds/,
    );
    expect(() => assertPayloadWithinLimit({ x: 'ok' })).not.toThrow();
  });
  it('uuid pattern rejects dash-only strings even without format checking', () => {
    const pattern = new RegExp(
      (CONTRACT_SCHEMAS_V1.AgentMessage.properties.messageId as { pattern: string }).pattern,
    );
    expect(pattern.test('-'.repeat(36))).toBe(false);
  });
});
