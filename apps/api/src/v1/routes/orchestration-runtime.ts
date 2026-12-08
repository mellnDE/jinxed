import type { FastifyInstance, FastifyRequest } from 'fastify';
import { Type, type Static } from '@sinclair/typebox';
import {
  AUTH_MODES,
  CAPABILITY_STATUSES,
  Classification,
  EXECUTION_MODES,
  JinxedError,
  RiskClass,
  type AuthMode,
  type CapabilityStatus,
  type ExecutionMode,
} from '@jinxed/contracts';
import { OrchestrationService } from '@jinxed/orchestration';
import { audit, TaskEngine, type EngineScope } from '@jinxed/task-engine';
import type { Action } from '@jinxed/authz';
import type { ApiContext } from '../context';
import {
  check,
  idempotent,
  inProject,
  orgScope,
  recordDenial,
  recordOrgMutation,
  withIdempotencyRetry,
  type ProjectCtx,
} from '../access';
import { withScope } from '@jinxed/persistence';
import { etag, iso, requireIfMatch, requirePrincipal } from '../http';
import { notFound } from '../errors';
import {
  DateTime,
  OrgIdParams,
  ProjectIdParams,
  Uuid,
  idempotencyHeader,
  updateHeaders,
  withErrors,
} from '../schemas';

/**
 * WP-07 orchestration runtime API. Humans start planning requests (the Primary instance plans on a worker), read
 * plans/questions/instances, answer questions and decide ESCALATED plans (owner/admin). There is NO endpoint that
 * approves a plan under Co review, overrides a Co veto or creates co-review/plan tasks: those transitions are
 * system/DB-bound (migration 0016). Plans are untrusted agent output (data, never instructions).
 */
const engine = new TaskEngine();
const service = new OrchestrationService({ engine });

const Amounts = Type.Object(
  {
    tokens: Type.Integer({ minimum: 1, maximum: 1_000_000_000_000 }),
    costMicros: Type.Integer({ minimum: 0, maximum: 1_000_000_000_000 }),
  },
  { additionalProperties: false },
);
const CreateRequest = Type.Object(
  {
    title: Type.String({ minLength: 1, maxLength: 300 }),
    goal: Type.String({ minLength: 1, maxLength: 20_000 }),
    details: Type.Optional(Type.String({ maxLength: 100_000 })),
    requestedCapabilities: Type.Optional(
      Type.Array(
        Type.String({ pattern: '^[a-z][a-z0-9_]*(\\.[a-z][a-z0-9_]*)+$', maxLength: 100 }),
        {
          maxItems: 50,
          uniqueItems: true,
        },
      ),
    ),
    budget: Amounts,
    priority: Type.Optional(Type.Integer({ minimum: 0, maximum: 100 })),
    riskClass: Type.Optional(RiskClass),
    classification: Type.Optional(Classification),
    timeoutSeconds: Type.Optional(Type.Integer({ minimum: 1, maximum: 86_400 })),
  },
  { additionalProperties: false },
);
type CreateRequest = Static<typeof CreateRequest>;
const RequestCreated = Type.Object({
  taskId: Uuid,
  state: Type.String(),
  sessionId: Uuid,
  primaryInstanceId: Uuid,
  coInstanceId: Uuid,
  profileRevision: Type.Integer(),
});

const PlanView = Type.Object({
  id: Uuid,
  requestTaskId: Uuid,
  round: Type.Integer(),
  kind: Type.String(),
  status: Type.String(),
  /** Untrusted Primary output (validated against the v1 PlanProposal contract; data, never instructions). */
  plan: Type.Union([Type.Record(Type.String(), Type.Unknown()), Type.Null()]),
  planHash: Type.Union([Type.String(), Type.Null()]),
  reasonCodes: Type.Array(Type.String()),
  primaryInstanceId: Uuid,
  primarySessionId: Uuid,
  coTaskId: Type.Union([Uuid, Type.Null()]),
  coInstanceId: Type.Union([Uuid, Type.Null()]),
  coSessionId: Type.Union([Uuid, Type.Null()]),
  review: Type.Union([
    Type.Object({
      decision: Type.String(),
      reasonCodes: Type.Array(Type.String()),
      createdAt: DateTime,
    }),
    Type.Null(),
  ]),
  decidedBy: Type.Union([Uuid, Type.Null()]),
  decidedAt: Type.Union([DateTime, Type.Null()]),
  profileRevision: Type.Integer(),
  version: Type.Integer(),
  createdAt: DateTime,
  updatedAt: DateTime,
});
const PlanParams = Type.Object({ projectId: Uuid, planId: Uuid });
const PlanListQuery = Type.Object(
  { requestTaskId: Type.Optional(Uuid) },
  { additionalProperties: false },
);
const Decision = Type.Object(
  { decision: Type.Union([Type.Literal('APPROVE'), Type.Literal('REJECT')]) },
  { additionalProperties: false },
);
const QuestionView = Type.Object({
  id: Uuid,
  planId: Uuid,
  requestTaskId: Uuid,
  key: Type.String(),
  /** Untrusted Primary output. */
  text: Type.String(),
  status: Type.String(),
  answer: Type.Union([Type.String(), Type.Null()]),
  answeredBy: Type.Union([Uuid, Type.Null()]),
  answeredAt: Type.Union([DateTime, Type.Null()]),
  version: Type.Integer(),
  createdAt: DateTime,
});
const QuestionParams = Type.Object({ projectId: Uuid, questionId: Uuid });
const Answer = Type.Object(
  { answer: Type.String({ minLength: 1, maxLength: 4000 }) },
  { additionalProperties: false },
);
const InstanceView = Type.Object({
  id: Uuid,
  role: Type.String(),
  assignmentMode: Type.String(),
  agentDefinitionId: Type.Union([Uuid, Type.Null()]),
  principalId: Uuid,
  harness: Type.String(),
  modelFamily: Type.String(),
  profileRevision: Type.Integer(),
  status: Type.String(),
  createdAt: DateTime,
  retiredAt: Type.Union([DateTime, Type.Null()]),
  sessions: Type.Integer(),
});
const Ident = Type.String({ pattern: '^[A-Za-z0-9._:/@-]{1,200}$' });
const AgentDefinitionView = Type.Object({
  id: Uuid,
  ref: Type.String(),
  harness: Type.String(),
  modelFamily: Type.String(),
  capabilities: Type.Array(Type.String()),
  /** `fake`, `unverified`, `operator_attested`, or `validated`. */
  capabilityStatus: Type.String(),
  authMode: Type.String(),
  executionMode: Type.String(),
  providerConnectionId: Type.Union([Uuid, Type.Null()]),
  defaultModel: Type.Union([Type.String(), Type.Null()]),
  operatorTermsAck: Type.Boolean(),
  trustLevel: Type.String(),
  regions: Type.Array(Type.String()),
  maxInstances: Type.Integer(),
  status: Type.String(),
  version: Type.Integer(),
  createdAt: DateTime,
  createdBy: Uuid,
});
const CreateAgentDefinition = Type.Object(
  {
    ref: Ident,
    harness: Type.String({ pattern: '^[a-z0-9][a-z0-9._-]{0,62}$' }),
    modelFamily: Type.String({ pattern: '^[A-Za-z0-9][A-Za-z0-9._:/@-]{0,99}$' }),
    capabilities: Type.Optional(
      Type.Array(
        Type.String({ pattern: '^[a-z][a-z0-9_]*(\\.[a-z][a-z0-9_]*)+$', maxLength: 100 }),
        {
          maxItems: 50,
          uniqueItems: true,
        },
      ),
    ),
    trustLevel: Type.Union([Type.Literal('low'), Type.Literal('standard'), Type.Literal('high')]),
    regions: Type.Optional(Type.Array(Ident, { maxItems: 20, uniqueItems: true })),
    maxInstances: Type.Optional(Type.Integer({ minimum: 1, maximum: 1000 })),
    authMode: Type.Optional(Type.Union(AUTH_MODES.map((m) => Type.Literal(m)))),
    executionMode: Type.Optional(Type.Union(EXECUTION_MODES.map((m) => Type.Literal(m)))),
    capabilityStatus: Type.Optional(Type.Union(CAPABILITY_STATUSES.map((c) => Type.Literal(c)))),
    providerConnectionId: Type.Optional(Type.Union([Uuid, Type.Null()])),
    defaultModel: Type.Optional(
      Type.Union([Type.String({ minLength: 1, maxLength: 120 }), Type.Null()]),
    ),
    operatorTermsAck: Type.Optional(Type.Boolean()),
  },
  { additionalProperties: false },
);
type CreateAgentDefinition = Static<typeof CreateAgentDefinition>;

interface PlanRowView {
  id: string;
  request_task_id: string;
  round: number;
  kind: string;
  status: string;
  plan: Record<string, unknown> | null;
  plan_hash: string | null;
  reason_codes: string[];
  primary_instance_id: string;
  primary_session_id: string;
  co_task_id: string | null;
  co_instance_id: string | null;
  co_session_id: string | null;
  decided_by: string | null;
  decided_at: Date | null;
  profile_revision: number;
  version: number;
  created_at: Date;
  updated_at: Date;
  r_decision: string | null;
  r_reason_codes: string[] | null;
  r_created_at: Date | null;
}
const PLAN_SELECT = `SELECT p.id, p.request_task_id, p.round, p.kind, p.status, p.plan, p.plan_hash, p.reason_codes,
  p.primary_instance_id, p.primary_session_id, p.co_task_id, p.co_instance_id, p.co_session_id, p.decided_by,
  p.decided_at, p.profile_revision, p.version, p.created_at, p.updated_at, r.decision AS r_decision,
  r.reason_codes AS r_reason_codes, r.created_at AS r_created_at
  FROM jinxed.orchestration_plans p LEFT JOIN jinxed.plan_reviews r
    ON r.organization_id = p.organization_id AND r.project_id = p.project_id AND r.plan_id = p.id`;
const toPlan = (p: PlanRowView) => ({
  id: p.id,
  requestTaskId: p.request_task_id,
  round: p.round,
  kind: p.kind,
  status: p.status,
  plan: p.plan,
  planHash: p.plan_hash,
  reasonCodes: p.reason_codes,
  primaryInstanceId: p.primary_instance_id,
  primarySessionId: p.primary_session_id,
  coTaskId: p.co_task_id,
  coInstanceId: p.co_instance_id,
  coSessionId: p.co_session_id,
  review: p.r_decision
    ? {
        decision: p.r_decision,
        reasonCodes: p.r_reason_codes ?? [],
        createdAt: iso(p.r_created_at!)!,
      }
    : null,
  decidedBy: p.decided_by,
  decidedAt: p.decided_at ? iso(p.decided_at)! : null,
  profileRevision: p.profile_revision,
  version: p.version,
  createdAt: iso(p.created_at)!,
  updatedAt: iso(p.updated_at)!,
});

interface QuestionRow {
  id: string;
  plan_id: string;
  request_task_id: string;
  key: string;
  text: string;
  status: string;
  answer: string | null;
  answered_by: string | null;
  answered_at: Date | null;
  version: number;
  created_at: Date;
}
const QUESTION_COLS =
  'id, plan_id, request_task_id, key, text, status, answer, answered_by, answered_at, version, created_at';
const toQuestion = (x: QuestionRow) => ({
  id: x.id,
  planId: x.plan_id,
  requestTaskId: x.request_task_id,
  key: x.key,
  text: x.text,
  status: x.status,
  answer: x.answer,
  answeredBy: x.answered_by,
  answeredAt: x.answered_at ? iso(x.answered_at)! : null,
  version: x.version,
  createdAt: iso(x.created_at)!,
});

interface DefinitionRow {
  id: string;
  ref: string;
  harness: string;
  model_family: string;
  capabilities: string[];
  capability_status: string;
  auth_mode: string;
  execution_mode: string;
  provider_connection_id: string | null;
  default_model: string | null;
  operator_terms_ack: boolean;
  trust_level: string;
  regions: string[];
  max_instances: number;
  status: string;
  version: number;
  created_at: Date;
  created_by: string;
}
const DEF_COLS = `id, ref, harness, model_family, capabilities, capability_status,
  auth_mode, execution_mode, provider_connection_id, default_model, operator_terms_ack,
  trust_level, regions, max_instances, status, version, created_at, created_by`;
const toDefinition = (d: DefinitionRow) => ({
  id: d.id,
  ref: d.ref,
  harness: d.harness,
  modelFamily: d.model_family,
  capabilities: d.capabilities,
  capabilityStatus: d.capability_status,
  authMode: d.auth_mode,
  executionMode: d.execution_mode,
  providerConnectionId: d.provider_connection_id,
  defaultModel: d.default_model,
  operatorTermsAck: d.operator_terms_ack,
  trustLevel: d.trust_level,
  regions: d.regions,
  maxInstances: d.max_instances,
  status: d.status,
  version: d.version,
  createdAt: iso(d.created_at)!,
  createdBy: d.created_by,
});

const scopeOf = (req: FastifyRequest, p: ProjectCtx): EngineScope => ({
  q: p.q,
  organizationId: p.organizationId,
  projectId: p.project.id,
  actorId: requirePrincipal(req).id,
  correlationId: req.id,
});

/**
 * WP-08 review round 1 (MAJOR 4): reading a plan or a clarification question exposes the execution PLAN of the
 * request's tree, so it is recorded (one event per distinct request, resource `task:<request id>`): a principal that
 * read it can never become a blind reviewer of a task of that tree and is reported `sawExecutionPlan`
 * (jinxed.principals_read_tree_plan_before, migration 0023).
 */
async function auditPlanReads(
  req: FastifyRequest,
  p: ProjectCtx,
  action: 'orchestration.plan_read' | 'orchestration.question_read',
  rows: readonly { request_task_id: string }[],
): Promise<void> {
  for (const requestTaskId of new Set(rows.map((r) => r.request_task_id))) {
    await audit(scopeOf(req, p), {
      action,
      resourceId: `task:${requestTaskId}`,
      decision: 'SUCCEEDED',
    });
  }
}

const DB_REFUSALS: Record<
  string,
  { code: 'CONFLICT' | 'FORBIDDEN' | 'NOT_FOUND'; reason: string }
> = {
  JX409: { code: 'CONFLICT', reason: 'ORCHESTRATION_CONFLICT' },
  JX404: { code: 'NOT_FOUND', reason: 'NOT_FOUND' },
  JX403: { code: 'FORBIDDEN', reason: 'FORBIDDEN' },
  '42501': { code: 'FORBIDDEN', reason: 'FORBIDDEN' },
  // exclusion constraint agent_instances_dedicated_one_project (0017)
  '23P01': { code: 'CONFLICT', reason: 'ORCHESTRATION_CONFLICT' },
};
const DENIAL_CODES = new Set(['FORBIDDEN', 'CONFLICT', 'BUDGET_EXCEEDED', 'POLICY_DENIED']);

/** Maps DB refusals to typed errors and records engine/DB refusals as audited denials (own transaction). */
async function denied<T>(
  req: FastifyRequest,
  action: Action,
  organizationId: string | undefined,
  projectId: string | undefined,
  resourceId: string,
  fn: () => Promise<T>,
): Promise<T> {
  try {
    return await fn();
  } catch (err) {
    let e = err;
    const pgCode = (err as { code?: unknown }).code;
    if (!(err instanceof JinxedError) && typeof pgCode === 'string' && DB_REFUSALS[pgCode]) {
      const m = DB_REFUSALS[pgCode]!;
      e =
        m.code === 'NOT_FOUND'
          ? notFound()
          : new JinxedError(m.code, 'refused', { reason: m.reason });
    }
    if (e instanceof JinxedError && DENIAL_CODES.has(e.code)) {
      const reason = (e.details as { reason?: unknown } | undefined)?.reason;
      recordDenial(req, {
        action,
        reasonCode:
          typeof reason === 'string' && /^[A-Z][A-Z0-9_]{1,60}$/.test(reason) ? reason : e.code,
        organizationId,
        projectId,
        resourceId,
      });
    }
    throw e;
  }
}

export function orchestrationRuntimeRoutes(app: FastifyInstance, ctx: ApiContext): void {
  const orgOf = (req: FastifyRequest, projectId: string) =>
    requirePrincipal(req).projects.get(projectId)?.organizationId;

  app.post<{ Params: { projectId: string }; Body: CreateRequest }>(
    '/projects/:projectId/orchestration/requests',
    {
      schema: {
        tags: ['orchestration'],
        summary:
          "Start a planning request (writers). The project's Primary instance (current valid profile) plans it on a worker; the plan is validated, reviewed by the Co instance and only then turned into tasks.",
        params: ProjectIdParams,
        headers: idempotencyHeader,
        body: CreateRequest,
        response: withErrors({ 201: RequestCreated }),
      },
    },
    async (req, reply) => {
      const projectId = req.params.projectId;
      return denied(
        req,
        'project.orchestration.request',
        orgOf(req, projectId),
        projectId,
        `project:${projectId}`,
        () =>
          withIdempotencyRetry(reply, () =>
            inProject(ctx, req, projectId, 'project.orchestration.request', { lock: false }, (p) =>
              idempotent(req, p.q, { organizationId: p.organizationId, projectId }, async () => {
                const r = await service.startRequest(scopeOf(req, p), req.body);
                const body = {
                  taskId: r.task.id,
                  state: r.task.state,
                  sessionId: r.sessionId,
                  primaryInstanceId: r.primaryInstanceId,
                  coInstanceId: r.coInstanceId,
                  profileRevision: r.task.profile_revision!,
                };
                return { status: 201, body, headers: { etag: etag(r.task.version) } };
              }),
            ),
          ),
      );
    },
  );

  app.get<{ Params: { projectId: string }; Querystring: Static<typeof PlanListQuery> }>(
    '/projects/:projectId/orchestration/plans',
    {
      schema: {
        tags: ['orchestration'],
        summary: 'Plans of the project (newest first, at most 200), optionally of one request task',
        params: ProjectIdParams,
        querystring: PlanListQuery,
        response: withErrors({ 200: Type.Object({ items: Type.Array(PlanView) }) }),
      },
    },
    async (req) =>
      inProject(
        ctx,
        req,
        req.params.projectId,
        'project.orchestration.read',
        { lock: false },
        async (p) => {
          const rows = await p.q.query<PlanRowView>(
            `${PLAN_SELECT} WHERE p.organization_id = $1 AND p.project_id = $2
             AND ($3::uuid IS NULL OR p.request_task_id = $3) ORDER BY p.created_at DESC, p.id LIMIT 200`,
            [p.organizationId, p.project.id, req.query.requestTaskId ?? null],
          );
          await auditPlanReads(req, p, 'orchestration.plan_read', rows.rows);
          return { items: rows.rows.map(toPlan) };
        },
      ),
  );

  app.get<{ Params: { projectId: string; planId: string } }>(
    '/projects/:projectId/orchestration/plans/:planId',
    {
      schema: {
        tags: ['orchestration'],
        params: PlanParams,
        response: withErrors({ 200: PlanView }),
      },
    },
    async (req, reply) => {
      const plan = await inProject(
        ctx,
        req,
        req.params.projectId,
        'project.orchestration.read',
        { lock: false },
        async (p) => {
          const r = await p.q.query<PlanRowView>(
            `${PLAN_SELECT} WHERE p.organization_id = $1 AND p.project_id = $2 AND p.id = $3`,
            [p.organizationId, p.project.id, req.params.planId],
          );
          if (!r.rows[0]) throw notFound();
          await auditPlanReads(req, p, 'orchestration.plan_read', r.rows);
          return toPlan(r.rows[0]);
        },
      );
      return reply.header('etag', etag(plan.version)).send(plan);
    },
  );

  app.post<{ Params: { projectId: string; planId: string }; Body: Static<typeof Decision> }>(
    '/projects/:projectId/orchestration/plans/:planId/decision',
    {
      schema: {
        tags: ['orchestration'],
        summary:
          'Decide an ESCALATED plan (human project owner/admin, If-Match: plan version). Plans under Co review or vetoed by the Co cannot be decided here.',
        params: PlanParams,
        headers: updateHeaders,
        body: Decision,
        response: withErrors({ 200: PlanView }),
      },
    },
    async (req, reply) => {
      const { projectId, planId } = req.params;
      const expected = requireIfMatch(req);
      const plan = await denied(
        req,
        'project.orchestration.decide',
        orgOf(req, projectId),
        projectId,
        `orchestration_plan:${planId}`,
        () =>
          inProject(
            ctx,
            req,
            projectId,
            'project.orchestration.decide',
            { lock: true },
            async (p) => {
              const v = await p.q.query<{ v: number }>(
                'SELECT jinxed.orchestration_plan_decide($1, $2, $3, $4, $5) AS v',
                [p.organizationId, p.project.id, planId, req.body.decision === 'APPROVE', expected],
              );
              await audit(scopeOf(req, p), {
                action: 'orchestration.plan_decide',
                resourceId: `orchestration_plan:${planId}`,
                resourceVersion: v.rows[0]!.v,
                decision: 'SUCCEEDED',
                reasonCodes: [
                  req.body.decision === 'APPROVE' ? 'HUMAN_APPROVED' : 'HUMAN_REJECTED',
                ],
              });
              const r = await p.q.query<PlanRowView>(
                `${PLAN_SELECT} WHERE p.organization_id = $1 AND p.project_id = $2 AND p.id = $3`,
                [p.organizationId, p.project.id, planId],
              );
              return toPlan(r.rows[0]!);
            },
          ),
      );
      return reply.header('etag', etag(plan.version)).send(plan);
    },
  );

  app.get<{ Params: { projectId: string } }>(
    '/projects/:projectId/orchestration/questions',
    {
      schema: {
        tags: ['orchestration'],
        summary: 'Clarification questions of the Primary (newest first, at most 200)',
        params: ProjectIdParams,
        response: withErrors({ 200: Type.Object({ items: Type.Array(QuestionView) }) }),
      },
    },
    async (req) =>
      inProject(
        ctx,
        req,
        req.params.projectId,
        'project.orchestration.read',
        { lock: false },
        async (p) => {
          const rows = await p.q.query<QuestionRow>(
            `SELECT ${QUESTION_COLS} FROM jinxed.orchestration_questions WHERE organization_id = $1 AND project_id = $2
           ORDER BY created_at DESC, id LIMIT 200`,
            [p.organizationId, p.project.id],
          );
          await auditPlanReads(req, p, 'orchestration.question_read', rows.rows);
          return { items: rows.rows.map(toQuestion) };
        },
      ),
  );

  app.post<{ Params: { projectId: string; questionId: string }; Body: Static<typeof Answer> }>(
    '/projects/:projectId/orchestration/questions/:questionId/answer',
    {
      schema: {
        tags: ['orchestration'],
        summary:
          'Answer an open question (writers, If-Match: question version). Planning resumes once all are answered.',
        params: QuestionParams,
        headers: updateHeaders,
        body: Answer,
        response: withErrors({ 200: QuestionView }),
      },
    },
    async (req, reply) => {
      const { projectId, questionId } = req.params;
      const expected = requireIfMatch(req);
      const q = await denied(
        req,
        'project.orchestration.answer',
        orgOf(req, projectId),
        projectId,
        `orchestration_question:${questionId}`,
        () =>
          inProject(
            ctx,
            req,
            projectId,
            'project.orchestration.answer',
            { lock: true },
            async (p) => {
              const r = await p.q.query<QuestionRow>(
                `UPDATE jinxed.orchestration_questions SET status = 'ANSWERED', answer = $4, answered_by = $5,
                 answered_at = now(), version = version + 1
               WHERE organization_id = $1 AND project_id = $2 AND id = $3 AND version = $6 AND status = 'OPEN'
               RETURNING ${QUESTION_COLS}`,
                [
                  p.organizationId,
                  p.project.id,
                  questionId,
                  req.body.answer,
                  requirePrincipal(req).id,
                  expected,
                ],
              );
              const row = r.rows[0];
              if (!row) {
                const exists = await p.q.query(
                  'SELECT 1 FROM jinxed.orchestration_questions WHERE organization_id = $1 AND project_id = $2 AND id = $3',
                  [p.organizationId, p.project.id, questionId],
                );
                if (!exists.rows[0]) throw notFound();
                throw new JinxedError('CONFLICT', 'question is closed or stale', {
                  reason: 'QUESTION_NOT_OPEN',
                });
              }
              await audit(scopeOf(req, p), {
                action: 'orchestration.question_answer',
                resourceId: `orchestration_question:${questionId}`,
                resourceVersion: row.version,
                decision: 'SUCCEEDED',
              });
              return toQuestion(row);
            },
          ),
      );
      return reply.header('etag', etag(q.version)).send(q);
    },
  );

  app.get<{ Params: { projectId: string } }>(
    '/projects/:projectId/orchestration/instances',
    {
      schema: {
        tags: ['orchestration'],
        summary:
          'Agent instances of the project (each with its own principal) and their session counts',
        params: ProjectIdParams,
        response: withErrors({ 200: Type.Object({ items: Type.Array(InstanceView) }) }),
      },
    },
    async (req) =>
      inProject(
        ctx,
        req,
        req.params.projectId,
        'project.orchestration.read',
        { lock: false },
        async (p) => {
          const rows = await p.q.query<{
            id: string;
            role: string;
            assignment_mode: string;
            agent_definition_id: string | null;
            principal_id: string;
            harness: string;
            model_family: string;
            profile_revision: number;
            status: string;
            created_at: Date;
            retired_at: Date | null;
            sessions: number;
          }>(
            `SELECT i.id, i.role, i.assignment_mode, i.agent_definition_id, i.principal_id, i.harness, i.model_family,
             i.profile_revision, i.status, i.created_at, i.retired_at,
             (SELECT count(*)::int FROM jinxed.agent_sessions s WHERE s.organization_id = i.organization_id
                AND s.project_id = i.project_id AND s.instance_id = i.id) AS sessions
           FROM jinxed.agent_instances i WHERE i.organization_id = $1 AND i.project_id = $2
           ORDER BY i.created_at, i.id LIMIT 500`,
            [p.organizationId, p.project.id],
          );
          return {
            items: rows.rows.map((i) => ({
              id: i.id,
              role: i.role,
              assignmentMode: i.assignment_mode,
              agentDefinitionId: i.agent_definition_id,
              principalId: i.principal_id,
              harness: i.harness,
              modelFamily: i.model_family,
              profileRevision: i.profile_revision,
              status: i.status,
              createdAt: iso(i.created_at)!,
              retiredAt: i.retired_at ? iso(i.retired_at)! : null,
              sessions: i.sessions,
            })),
          };
        },
      ),
  );

  // ------------------------------------------------------------------------------------------- agent registry
  app.get<{ Params: { orgId: string } }>(
    '/orgs/:orgId/agent-definitions',
    {
      schema: {
        tags: ['agent-registry'],
        summary: 'Agent definitions (templates) of the organization (members)',
        params: OrgIdParams,
        response: withErrors({ 200: Type.Object({ items: Type.Array(AgentDefinitionView) }) }),
      },
    },
    async (req) => {
      const { orgId } = req.params;
      check(ctx, req, 'organization.agents.read', { organizationId: orgId });
      return withScope(ctx.pool, orgScope(req, orgId), async (q) => {
        const r = await q.query<DefinitionRow>(
          `SELECT ${DEF_COLS} FROM jinxed.agent_definitions WHERE organization_id = $1 ORDER BY ref LIMIT 500`,
          [orgId],
        );
        return { items: r.rows.map(toDefinition) };
      });
    },
  );

  app.post<{ Params: { orgId: string }; Body: CreateAgentDefinition }>(
    '/orgs/:orgId/agent-definitions',
    {
      schema: {
        tags: ['agent-registry'],
        summary:
          'Register an agent definition (org owner/admin). Capability status defaults to `fake` for the fake harness or `unverified` (accepts `operator_attested` under explicit opt-in; `validated` requires recorded live evidence).',
        params: OrgIdParams,
        headers: idempotencyHeader,
        body: CreateAgentDefinition,
        response: withErrors({ 201: AgentDefinitionView }),
      },
    },
    async (req, reply) => {
      const { orgId } = req.params;
      check(ctx, req, 'organization.agents.manage', { organizationId: orgId });
      const b = req.body;
      const authMode: AuthMode =
        b.authMode ??
        (b.harness === 'fake'
          ? 'fake'
          : b.harness === 'ollama' || b.harness === 'vllm'
            ? 'local_no_auth'
            : b.harness === 'mcp-bridge'
              ? 'mcp_bridge'
              : 'api_key');
      const executionMode: ExecutionMode =
        b.executionMode ??
        (b.harness === 'fake'
          ? 'in_process'
          : b.harness === 'anthropic-api' ||
              b.harness === 'openai-api' ||
              b.harness === 'gemini-api' ||
              b.harness === 'ollama' ||
              b.harness === 'vllm' ||
              b.harness === 'openai-compat'
            ? 'proxy_api'
            : b.harness === 'mcp-bridge'
              ? 'interactive_bridge'
              : 'headless_cli');
      const capabilityStatus: CapabilityStatus =
        b.harness === 'fake' ? 'fake' : (b.capabilityStatus ?? 'unverified');
      const operatorTermsAck = b.operatorTermsAck ?? false;
      if (authMode === 'operator_cli_session' && ctx.profile === 'production') {
        throw new JinxedError(
          'POLICY_DENIED',
          'operator_cli_session is disabled in production profile',
          { reason: 'OPERATOR_CLI_FORBIDDEN_IN_PRODUCTION' },
        );
      }
      if (authMode === 'operator_cli_session' && !operatorTermsAck) {
        throw new JinxedError(
          'VALIDATION_ERROR',
          'operator_cli_session requires explicit operatorTermsAck = true',
        );
      }
      return denied(req, 'organization.agents.manage', orgId, undefined, `org:${orgId}`, () =>
        withIdempotencyRetry(reply, () =>
          withScope(ctx.pool, orgScope(req, orgId), (q) =>
            idempotent(req, q, { organizationId: orgId, projectId: null }, async () => {
              let row: DefinitionRow;
              try {
                row = (
                  await q.query<DefinitionRow>(
                    `INSERT INTO jinxed.agent_definitions (organization_id, ref, harness, model_family, capabilities,
                       capability_status, auth_mode, execution_mode, provider_connection_id, default_model,
                       operator_terms_ack, trust_level, regions, max_instances, created_by)
                     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15) RETURNING ${DEF_COLS}`,
                    [
                      orgId,
                      b.ref,
                      b.harness,
                      b.modelFamily,
                      b.capabilities ?? [],
                      capabilityStatus,
                      authMode,
                      executionMode,
                      b.providerConnectionId ?? null,
                      b.defaultModel ?? null,
                      operatorTermsAck,
                      b.trustLevel,
                      b.regions ?? [],
                      b.maxInstances ?? 10,
                      requirePrincipal(req).id,
                    ],
                  )
                ).rows[0]!;
              } catch (err) {
                if ((err as { code?: string }).code === '23505') {
                  throw new JinxedError('CONFLICT', 'agent definition ref already exists', {
                    reason: 'DUPLICATE_REF',
                  });
                }
                throw err;
              }
              await recordOrgMutation(q, req, {
                organizationId: orgId,
                action: 'organization.agents.create',
                resourceType: 'agent_definition',
                resourceId: row.id,
                resourceVersion: row.version,
                details: { ref: row.ref, harness: row.harness, modelFamily: row.model_family },
              });
              return { status: 201, body: toDefinition(row), headers: { etag: etag(row.version) } };
            }),
          ),
        ),
      );
    },
  );

  app.post<{ Params: { orgId: string; definitionId: string } }>(
    '/orgs/:orgId/agent-definitions/:definitionId/retire',
    {
      schema: {
        tags: ['agent-registry'],
        summary:
          'Retire an agent definition (org owner/admin, If-Match: definition version). Running instances keep their tasks; no new instance is created from it and orchestrator instances bound to it are replaced on the next request (or fail when the assignment still names it).',
        params: Type.Object({ orgId: Uuid, definitionId: Uuid }),
        headers: updateHeaders,
        response: withErrors({ 200: AgentDefinitionView }),
      },
    },
    async (req, reply) => {
      const { orgId, definitionId } = req.params;
      check(ctx, req, 'organization.agents.manage', { organizationId: orgId });
      const expected = requireIfMatch(req);
      const row = await denied(
        req,
        'organization.agents.manage',
        orgId,
        undefined,
        `agent_definition:${definitionId}`,
        () =>
          withScope(ctx.pool, orgScope(req, orgId), async (q) => {
            const v = (
              await q.query<{ v: number }>(
                'SELECT jinxed.agent_definition_retire($1, $2, $3) AS v',
                [orgId, definitionId, expected],
              )
            ).rows[0]!.v;
            const d = (
              await q.query<DefinitionRow>(
                `SELECT ${DEF_COLS} FROM jinxed.agent_definitions WHERE organization_id = $1 AND id = $2`,
                [orgId, definitionId],
              )
            ).rows[0]!;
            await recordOrgMutation(q, req, {
              organizationId: orgId,
              action: 'organization.agents.retire',
              resourceType: 'agent_definition',
              resourceId: definitionId,
              resourceVersion: v,
              details: { ref: d.ref },
            });
            return d;
          }),
      );
      return reply.header('etag', etag(row.version)).send(toDefinition(row));
    },
  );
}
