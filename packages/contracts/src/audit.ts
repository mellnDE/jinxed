import { Type, type Static } from '@sinclair/typebox';
import { IsoDateTime, Sha256Hex, Uuid } from './common';

/** Audit event (spec §8.4). Hash chain per stream; content kept out of audit (digests only). */
export const AuditEvent = Type.Object(
  {
    eventId: Uuid,
    organizationId: Uuid,
    projectId: Type.Union([Uuid, Type.Null()]),
    stream: Type.String({ maxLength: 200 }),
    sequence: Type.Integer({ minimum: 1 }),
    occurredAt: IsoDateTime,
    actor: Type.String({ maxLength: 200 }),
    action: Type.String({ maxLength: 100 }),
    resourceId: Type.String({ maxLength: 300 }),
    resourceVersion: Type.Union([Type.String({ maxLength: 200 }), Type.Null()]),
    decision: Type.String({ maxLength: 40 }),
    reason: Type.Array(Type.String({ maxLength: 100 })),
    correlationId: Type.Union([Uuid, Type.Null()]),
    causationId: Type.Union([Uuid, Type.Null()]),
    policyRevision: Type.Union([Type.String(), Type.Null()]),
    payloadDigest: Type.Union([Sha256Hex, Type.Null()]),
    prevHash: Sha256Hex,
    eventHash: Sha256Hex,
    keyId: Type.Union([Type.String(), Type.Null()]),
  },
  { $id: 'AuditEvent', additionalProperties: false },
);
export type AuditEvent = Static<typeof AuditEvent>;
export const GENESIS_HASH = '0'.repeat(64);
