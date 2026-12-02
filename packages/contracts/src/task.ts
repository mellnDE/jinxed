import { Type, type Static } from '@sinclair/typebox';
import { ArtifactRef, Classification, RiskClass, Sha256Hex, Uuid } from './common';

/** Task contract (spec §7.1). Transitions are defined centrally in @jinxed/domain. */
export const TASK_STATES = [
  'DRAFT',
  'READY',
  'QUEUED',
  'ASSIGNED',
  'RUNNING',
  'WAITING',
  'RECOVERING',
  'VERIFYING',
  'CHANGES_REQUESTED',
  'ACCEPTED',
  'APPROVAL_REQUIRED',
  'COMPLETED',
  'BLOCKED',
  'TIMED_OUT',
  'FAILED',
  'CANCELLED',
] as const;
export type TaskState = (typeof TASK_STATES)[number];

export const TASK_ORIGINS = ['user', 'issue', 'pr', 'security', 'scheduler', 'api'] as const;
export type TaskOrigin = (typeof TASK_ORIGINS)[number];

export const CreateTaskInput = Type.Object(
  {
    title: Type.String({ minLength: 1, maxLength: 300 }),
    kind: Type.Union([Type.Literal('general'), Type.Literal('software')]),
    input: Type.Object(
      {
        goal: Type.String({ minLength: 1, maxLength: 20_000 }),
        details: Type.Optional(Type.String({ maxLength: 100_000 })),
      },
      { additionalProperties: false },
    ),
    acceptanceCriteria: Type.Array(Type.String({ minLength: 1, maxLength: 2000 }), {
      minItems: 1,
      maxItems: 50,
    }),
    parentTaskId: Type.Optional(Uuid),
    dependencyIds: Type.Optional(Type.Array(Uuid, { maxItems: 100 })),
    requestedCapabilities: Type.Optional(
      Type.Array(Type.String({ maxLength: 100 }), { maxItems: 50 }),
    ),
    priority: Type.Optional(Type.Integer({ minimum: 0, maximum: 100 })),
    riskClass: Type.Optional(RiskClass),
    classification: Type.Optional(Classification),
    repositoryId: Type.Optional(Uuid),
    inputArtifactRefs: Type.Optional(Type.Array(ArtifactRef, { maxItems: 64 })),
    verificationProfile: Type.Optional(Type.String({ maxLength: 100 })),
    timeoutSeconds: Type.Optional(Type.Integer({ minimum: 1, maximum: 86_400 })),
  },
  { $id: 'CreateTaskInput', additionalProperties: false },
);
export type CreateTaskInput = Static<typeof CreateTaskInput>;

export const TaskInputSnapshot = Type.Object(
  { version: Type.Integer({ minimum: 1 }), hash: Sha256Hex },
  { $id: 'TaskInputSnapshot', additionalProperties: false },
);
