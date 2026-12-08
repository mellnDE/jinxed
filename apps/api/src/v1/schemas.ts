import { Type, type Static, type TSchema } from '@sinclair/typebox';
import {
  ORG_ROLES,
  PROJECT_ROLES,
  type OrgRole as OrgRoleT,
  type ProjectRole as ProjectRoleT,
} from '@jinxed/authz';

/** API (REST /api/v1) schemas. Route-level only; frozen cross-service contracts live in @jinxed/contracts. */
export const Uuid = Type.String({ format: 'uuid' });
export const DateTime = Type.String({ format: 'date-time' });
export const Slug = Type.String({ pattern: '^[a-z0-9][a-z0-9-]{1,62}$' });
export const Name = Type.String({ minLength: 1, maxLength: 200 });
const Ident = Type.String({ pattern: '^[A-Za-z0-9._:/@-]{1,200}$' });

export const OrgRole = Type.Unsafe<OrgRoleT>(Type.Union(ORG_ROLES.map((r) => Type.Literal(r))));
export const ProjectRole = Type.Unsafe<ProjectRoleT>(
  Type.Union(PROJECT_ROLES.map((r) => Type.Literal(r))),
);
export const Lifecycle = Type.Union(
  ['DRAFT', 'CONFIGURED', 'ACTIVE', 'PAUSED', 'ARCHIVED', 'DELETING', 'DELETED'].map((r) =>
    Type.Literal(r),
  ),
);

export const ErrorBody = Type.Object(
  {
    error: Type.Object({
      code: Type.String(),
      message: Type.String(),
      requestId: Type.String(),
      details: Type.Optional(Type.Record(Type.String(), Type.Unknown())),
    }),
  },
  { $id: 'ErrorBody' },
);
/** Shared component reference (registered once with app.addSchema in the v1 plugin). */
export const ErrorRef = Type.Unsafe<Static<typeof ErrorBody>>({ $ref: 'ErrorBody#' });

export const PageQuery = Type.Object(
  {
    limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 200, default: 50 })),
    after: Type.Optional(Uuid),
  },
  { additionalProperties: false },
);
export type PageQuery = Static<typeof PageQuery>;
export const pageOfSchema = <T extends TSchema>(item: T) =>
  Type.Object({ items: Type.Array(item), nextCursor: Type.Union([Uuid, Type.Null()]) });

export const Organization = Type.Object({
  id: Uuid,
  slug: Slug,
  name: Type.String(),
  status: Type.String(),
  version: Type.Integer(),
  createdAt: DateTime,
  myRoles: Type.Array(OrgRole),
});
export const CreateOrganization = Type.Object(
  { slug: Slug, name: Name },
  { additionalProperties: false },
);
export type CreateOrganization = Static<typeof CreateOrganization>;

export const Workspace = Type.Object({
  id: Uuid,
  organizationId: Uuid,
  slug: Slug,
  name: Type.String(),
  version: Type.Integer(),
  createdAt: DateTime,
});
export const CreateWorkspace = Type.Object(
  { slug: Slug, name: Name },
  { additionalProperties: false },
);
export type CreateWorkspace = Static<typeof CreateWorkspace>;

const projectMeta = {
  id: Uuid,
  organizationId: Uuid,
  workspaceId: Uuid,
  slug: Slug,
  name: Type.String(),
  lifecycle: Lifecycle,
  version: Type.Integer(),
  createdAt: DateTime,
  updatedAt: DateTime,
};
/** List entry. `access: metadata` entries come from the org project directory (no content, ADR-0015). */
export const ProjectSummary = Type.Object({
  ...projectMeta,
  access: Type.Union([Type.Literal('member'), Type.Literal('metadata')]),
  myRoles: Type.Array(ProjectRole),
});
export const Project = Type.Object({
  ...projectMeta,
  goal: Type.String(),
  allowOperatorAttested: Type.Boolean(),
  myRoles: Type.Array(ProjectRole),
});
export const CreateProject = Type.Object(
  {
    name: Name,
    goal: Type.String({ maxLength: 4000, default: '' }),
    slug: Type.Optional(Slug),
  },
  { additionalProperties: false },
);
export type CreateProject = Static<typeof CreateProject>;
export const PatchProject = Type.Object(
  {
    name: Type.Optional(Name),
    goal: Type.Optional(Type.String({ maxLength: 4000 })),
    allowOperatorAttested: Type.Optional(Type.Boolean()),
  },
  { additionalProperties: false, minProperties: 1 },
);
export type PatchProject = Static<typeof PatchProject>;

export const Member = Type.Object({
  userId: Uuid,
  displayName: Type.String(),
  roles: Type.Array(ProjectRole),
  version: Type.Integer(),
  createdAt: DateTime,
  updatedAt: DateTime,
});
const RoleList = Type.Array(ProjectRole, { minItems: 1, maxItems: 7, uniqueItems: true });
export const AddMember = Type.Object(
  { userId: Uuid, roles: RoleList },
  { additionalProperties: false },
);
export type AddMember = Static<typeof AddMember>;
export const PatchMember = Type.Object({ roles: RoleList }, { additionalProperties: false });
export type PatchMember = Static<typeof PatchMember>;

const Binding = Type.Object(
  { harness: Ident, modelFamily: Ident },
  { additionalProperties: false },
);
export const ProfileKind = Type.Union(
  ['development', 'research', 'security', 'release', 'general'].map((k) => Type.Literal(k)),
);
/** WP-07 (additive, optional): allocation policy of a profile revision (§5.1 DYNAMIC, §5.3 independent Co). */
export const AllocationPolicy = Type.Object(
  {
    requireIndependentCoFamily: Type.Optional(Type.Boolean()),
    minTrust: Type.Optional(
      Type.Union([Type.Literal('low'), Type.Literal('standard'), Type.Literal('high')]),
    ),
    residency: Type.Optional(Type.Array(Ident, { maxItems: 20, uniqueItems: true })),
    maxPlanSteps: Type.Optional(Type.Integer({ minimum: 1, maximum: 50 })),
  },
  { additionalProperties: false },
);
export const OrchestrationConfig = Type.Object(
  {
    primary: Type.Union([Binding, Type.Null()]),
    coOrchestrator: Type.Union([Binding, Type.Null()]),
    verificationProfile: Type.Union([Ident, Type.Null()]),
    allocation: Type.Optional(AllocationPolicy),
  },
  { additionalProperties: false },
);
export const OrchestrationProfile = Type.Object({
  projectId: Uuid,
  revision: Type.Integer({ minimum: 0 }),
  kind: ProfileKind,
  config: OrchestrationConfig,
  valid: Type.Boolean(),
  problems: Type.Array(Type.String()),
  /** Harness/model bindings are not verified against a registry before WP-06. */
  capabilityStatus: Type.Literal('unverified'),
  createdAt: Type.Union([DateTime, Type.Null()]),
  createdBy: Type.Union([Uuid, Type.Null()]),
});
export const PutOrchestration = Type.Object(
  {
    kind: ProfileKind,
    primary: Type.Union([Binding, Type.Null()]),
    coOrchestrator: Type.Union([Binding, Type.Null()]),
    verificationProfile: Type.Optional(Type.Union([Ident, Type.Null()])),
    allocation: Type.Optional(AllocationPolicy),
  },
  { additionalProperties: false },
);
export type PutOrchestration = Static<typeof PutOrchestration>;

export const AssignmentRole = Type.Union(
  [
    'primary_orchestrator',
    'co_orchestrator',
    'executor',
    'blind_reviewer',
    'adversarial_reviewer',
    'researcher',
    'qa',
    'security_analyst',
    'release_agent',
  ].map((r) => Type.Literal(r)),
);
export const AssignmentMode = Type.Union(
  ['SHARED_TEMPLATE', 'DEDICATED', 'DYNAMIC'].map((m) => Type.Literal(m)),
);
const Requirements = Type.Record(
  Type.String({ pattern: '^[a-zA-Z][a-zA-Z0-9_]{0,63}$' }),
  Type.Union([Type.String({ maxLength: 200 }), Type.Number(), Type.Boolean()]),
  { maxProperties: 20 },
);
export const AgentAssignment = Type.Object({
  id: Uuid,
  projectId: Uuid,
  role: AssignmentRole,
  mode: AssignmentMode,
  agentDefinitionRef: Type.Union([Type.String(), Type.Null()]),
  requirements: Type.Record(Type.String(), Type.Unknown()),
  status: Type.String(),
  version: Type.Integer(),
  createdAt: DateTime,
  createdBy: Uuid,
});
export const CreateAssignment = Type.Object(
  {
    role: AssignmentRole,
    mode: AssignmentMode,
    agentDefinitionRef: Type.Optional(Type.Union([Ident, Type.Null()])),
    requirements: Type.Optional(Requirements),
  },
  { additionalProperties: false },
);
export type CreateAssignment = Static<typeof CreateAssignment>;

export const ProjectIdParams = Type.Object({ projectId: Uuid });
export const OrgIdParams = Type.Object({ orgId: Uuid });
export const WorkspaceIdParams = Type.Object({ workspaceId: Uuid });
export const MemberParams = Type.Object({ projectId: Uuid, userId: Uuid });

const errors = {
  400: ErrorRef,
  401: ErrorRef,
  403: ErrorRef,
  404: ErrorRef,
  409: ErrorRef,
  429: ErrorRef,
};
export const withErrors = (ok: Record<number, TSchema>) => ({ ...ok, ...errors });

export const idempotencyHeader = Type.Object({
  'idempotency-key': Type.String({ pattern: '^[A-Za-z0-9._:-]{8,200}$' }),
});
export const ifMatchHeader = Type.Object({ 'if-match': Type.String({ maxLength: 20 }) });
/** PATCH/DELETE: If-Match required, Idempotency-Key optional (scoped replay when present). */
export const updateHeaders = Type.Object({
  'if-match': Type.String({ maxLength: 20 }),
  'idempotency-key': Type.Optional(Type.String({ pattern: '^[A-Za-z0-9._:-]{8,200}$' })),
});
