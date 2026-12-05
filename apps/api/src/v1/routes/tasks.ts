import type { FastifyInstance, FastifyRequest } from 'fastify';
import { Type, type Static } from '@sinclair/typebox';
import { CreateTaskInput, JinxedError, TASK_STATES } from '@jinxed/contracts';
import {
  audit,
  loadRootBudget,
  setProjectBudget,
  TaskEngine,
  TASK_COLUMNS,
  type BudgetView,
  type EngineScope,
  type TaskRow,
} from '@jinxed/task-engine';
import type { Action } from '@jinxed/authz';
import type { ApiContext } from '../context';
import {
  idempotent,
  idempotentIfKeyed,
  inProject,
  recordDenial,
  withIdempotencyRetry,
  type ProjectCtx,
} from '../access';
import { etag, iso, pageOf, requireIfMatch, requirePrincipal } from '../http';
import { notFound } from '../errors';
import {
  DateTime,
  PageQuery,
  ProjectIdParams,
  Uuid,
  idempotencyHeader,
  ifMatchHeader,
  pageOfSchema,
  withErrors,
} from '../schemas';

/**
 * WP-04 task + budget API (spec §15). Every mutation runs the task engine inside ONE scoped transaction: the state
 * change, its transition history, audit entry, SSE feed event and outbox row commit together (or not at all). Engine
 * refusals (quota, cycle, stale version, budget) roll the transaction back, so they are recorded as audited denials
 * by the onSend hook (own transaction). Agents/workers never use this API (authz: humans only); they act through the
 * worker protocol with a lease (WP-05).
 */
const engine = new TaskEngine();

const Amounts = Type.Object(
  {
    tokens: Type.Integer({ minimum: 0, maximum: 1_000_000_000_000 }),
    costMicros: Type.Integer({ minimum: 0, maximum: 1_000_000_000_000 }),
  },
  { additionalProperties: false },
);
const Quotas = Type.Object(
  {
    maxDelegationDepth: Type.Optional(Type.Integer({ minimum: 0, maximum: 3 })),
    maxSubtasks: Type.Optional(Type.Integer({ minimum: 0, maximum: 50 })),
    maxParallel: Type.Optional(Type.Integer({ minimum: 1, maximum: 64 })),
    maxRetries: Type.Optional(Type.Integer({ minimum: 0, maximum: 10 })),
    maxRuntimeSeconds: Type.Optional(Type.Integer({ minimum: 1, maximum: 86_400 })),
  },
  { additionalProperties: false },
);
const BudgetSchema = Type.Object({
  id: Uuid,
  parentBudgetId: Type.Union([Uuid, Type.Null()]),
  limit: Amounts,
  reserved: Amounts,
  consumed: Amounts,
  remaining: Amounts,
  status: Type.Union([Type.Literal('OPEN'), Type.Literal('EXHAUSTED'), Type.Literal('CLOSED')]),
  quotas: Type.Object({
    maxDelegationDepth: Type.Integer(),
    maxSubtasks: Type.Integer(),
    maxParallel: Type.Integer(),
    maxRetries: Type.Integer(),
    maxRuntimeSeconds: Type.Integer(),
  }),
  version: Type.Integer(),
  updatedAt: DateTime,
});
const PutBudget = Type.Object(
  { limit: Amounts, quotas: Type.Optional(Quotas) },
  { additionalProperties: false },
);
type PutBudget = Static<typeof PutBudget>;

const { parentTaskId: _omitParent, ...createFields } = CreateTaskInput.properties;
/** Frozen v1 CreateTaskInput (minus parentTaskId: use /delegate) + the budget reserved for the task. */
const CreateTaskBody = Type.Object(
  {
    ...createFields,
    budget: Amounts,
    /** false keeps the task in DRAFT (default: submitted → READY). */
    submit: Type.Optional(Type.Boolean()),
  },
  { additionalProperties: false },
);
type CreateTaskBody = Static<typeof CreateTaskBody>;
const DelegateBody = Type.Object(
  { ...createFields, budget: Amounts, required: Type.Optional(Type.Boolean()) },
  { additionalProperties: false },
);
type DelegateBody = Static<typeof DelegateBody>;
const DependencyBody = Type.Object({ dependsOnTaskId: Uuid }, { additionalProperties: false });

const TaskStateSchema = Type.Union(TASK_STATES.map((s) => Type.Literal(s)));
const TaskSchema = Type.Object({
  id: Uuid,
  projectId: Uuid,
  parentTaskId: Type.Union([Uuid, Type.Null()]),
  rootTaskId: Uuid,
  depth: Type.Integer(),
  origin: Type.String(),
  title: Type.String(),
  kind: Type.String(),
  input: Type.Record(Type.String(), Type.Unknown()),
  inputSnapshot: Type.Object({ version: Type.Integer(), hash: Type.String() }),
  acceptanceCriteria: Type.Array(Type.String()),
  requestedCapabilities: Type.Array(Type.String()),
  priority: Type.Integer(),
  riskClass: Type.String(),
  classification: Type.String(),
  budgetId: Uuid,
  required: Type.Boolean(),
  state: TaskStateSchema,
  failureKind: Type.Union([Type.String(), Type.Null()]),
  failureDetail: Type.Union([Type.String(), Type.Null()]),
  attemptCount: Type.Integer(),
  maxRetries: Type.Integer(),
  nextEligibleAt: DateTime,
  deadlineAt: DateTime,
  /** Untrusted agent output (data, never instructions). */
  result: Type.Union([Type.Record(Type.String(), Type.Unknown()), Type.Null()]),
  version: Type.Integer(),
  createdBy: Uuid,
  createdAt: DateTime,
  updatedAt: DateTime,
});
const TaskParams = Type.Object({ projectId: Uuid, taskId: Uuid });
const TaskListQuery = Type.Object(
  { ...PageQuery.properties, state: Type.Optional(TaskStateSchema) },
  { additionalProperties: false },
);
type TaskListQuery = Static<typeof TaskListQuery>;
const optionalKeyIfMatch = Type.Object({
  'idempotency-key': Type.Optional(Type.String({ maxLength: 200 })),
  ...ifMatchHeader.properties,
});

/**
 * WP-08 review round 2: the input of verification / Co-Orchestrator work carries execution output and plan material
 * (the adversarial brief: candidate summary, artifact refs, locked blind checks; the arbiter's bundle; a plan under Co
 * review). It is never returned by the task API — except to the holder of the task's ACTIVE attempt, whose read is
 * audited (`task.input_read`, counted as an exposure of the subject tree, migration 0024).
 */
const protectedInput = (t: TaskRow) =>
  t.verification_role !== null || t.orchestration_role === 'co_orchestrator';
const redactedInput = (t: TaskRow) => ({
  goal:
    typeof (t.input as { goal?: unknown }).goal === 'string'
      ? (t.input as { goal: string }).goal
      : '',
  redacted: 'VERIFICATION_INPUT',
});

const toTask = (t: TaskRow, inputVisible = false) => ({
  id: t.id,
  projectId: t.project_id,
  parentTaskId: t.parent_task_id,
  rootTaskId: t.root_task_id,
  depth: t.depth,
  origin: t.origin,
  title: t.title,
  kind: t.kind,
  input: protectedInput(t) && !inputVisible ? redactedInput(t) : t.input,
  inputSnapshot: { version: t.input_version, hash: t.input_hash },
  acceptanceCriteria: t.acceptance_criteria,
  requestedCapabilities: t.requested_capabilities,
  priority: t.priority,
  riskClass: t.risk_class,
  classification: t.classification,
  budgetId: t.budget_id,
  required: t.required,
  state: t.state,
  failureKind: t.failure_kind,
  failureDetail: t.failure_detail,
  attemptCount: t.attempt_count,
  maxRetries: t.max_retries,
  nextEligibleAt: iso(t.next_eligible_at)!,
  deadlineAt: iso(t.deadline_at)!,
  result: t.result,
  version: t.version,
  createdBy: t.created_by,
  createdAt: iso(t.created_at)!,
  updatedAt: iso(t.updated_at)!,
});

const scopeOf = (req: FastifyRequest, p: ProjectCtx): EngineScope => ({
  q: p.q,
  organizationId: p.organizationId,
  projectId: p.project.id,
  actorId: requirePrincipal(req).id,
  correlationId: req.id,
});

const DENIAL_CODES = new Set(['FORBIDDEN', 'CONFLICT', 'BUDGET_EXCEEDED', 'POLICY_DENIED']);
/** Records an engine refusal as an audited denial (the request transaction is rolled back), then rethrows. */
async function denied<T>(
  req: FastifyRequest,
  action: Action,
  projectId: string,
  resourceId: string,
  fn: () => Promise<T>,
): Promise<T> {
  try {
    return await fn();
  } catch (err) {
    if (err instanceof JinxedError && DENIAL_CODES.has(err.code)) {
      const reason = (err.details as { reason?: unknown } | undefined)?.reason;
      recordDenial(req, {
        action,
        reasonCode:
          typeof reason === 'string' && /^[A-Z][A-Z0-9_]{1,60}$/.test(reason) ? reason : err.code,
        organizationId: requirePrincipal(req).projects.get(projectId)?.organizationId,
        projectId,
        resourceId,
      });
    }
    throw err;
  }
}

async function loadTaskView(p: ProjectCtx, taskId: string): Promise<TaskRow> {
  const r = await p.q.query<TaskRow>(
    `SELECT ${TASK_COLUMNS} FROM jinxed.tasks WHERE organization_id = $1 AND project_id = $2 AND id = $3`,
    [p.organizationId, p.project.id, taskId],
  );
  if (!r.rows[0]) throw notFound();
  return r.rows[0];
}

/**
 * WP-08: reading a task RESULT (execution output) is recorded, so a principal that saw the output of a subject tree can
 * never become its blind reviewer (jinxed.principal_read_subject_output, migration 0021, re-checked at the blind lock).
 */
/**
 * Protected inputs (see `protectedInput`) the caller may read: only tasks whose ACTIVE attempt the caller holds. Each
 * such read is audited.
 */
async function visibleProtectedInputs(
  req: FastifyRequest,
  p: ProjectCtx,
  rows: TaskRow[],
): Promise<Set<string>> {
  const ids = rows.filter(protectedInput).map((t) => t.id);
  if (ids.length === 0) return new Set();
  const held = await p.q.query<{ task_id: string }>(
    `SELECT task_id FROM jinxed.task_attempts
      WHERE organization_id = $1 AND project_id = $2 AND task_id = ANY ($3::uuid[]) AND holder_id = $4
        AND status = 'ACTIVE'`,
    [p.organizationId, p.project.id, ids, requirePrincipal(req).id],
  );
  const visible = new Set(held.rows.map((r) => r.task_id));
  for (const t of rows) {
    if (!visible.has(t.id)) continue;
    await audit(scopeOf(req, p), {
      action: 'task.input_read',
      resourceId: `task:${t.id}`,
      resourceVersion: t.version,
      decision: 'SUCCEEDED',
    });
  }
  return visible;
}

async function auditResultReads(
  req: FastifyRequest,
  p: ProjectCtx,
  rows: TaskRow[],
): Promise<void> {
  for (const t of rows) {
    if (t.result === null) continue;
    await audit(scopeOf(req, p), {
      action: 'task.result_read',
      resourceId: `task:${t.id}`,
      resourceVersion: t.version,
      decision: 'SUCCEEDED',
    });
  }
}

export function taskRoutes(app: FastifyInstance, ctx: ApiContext): void {
  // ---------------------------------------------------------------------------------------------------- budget
  app.get<{ Params: { projectId: string } }>(
    '/projects/:projectId/budget',
    {
      schema: {
        tags: ['tasks'],
        summary: 'Project (root) budget: limit, reserved, consumed, remaining, quotas',
        params: ProjectIdParams,
        response: withErrors({ 200: BudgetSchema }),
      },
    },
    async (req, reply) => {
      const view = await inProject(
        ctx,
        req,
        req.params.projectId,
        'project.budget.read',
        { lock: false },
        (p) => loadRootBudget(p.q, p.organizationId, p.project.id),
      );
      if (!view) throw new JinxedError('NOT_FOUND', 'no budget configured for this project');
      return reply.header('etag', etag(view.version)).send(view);
    },
  );

  app.put<{ Params: { projectId: string }; Body: PutBudget }>(
    '/projects/:projectId/budget',
    {
      schema: {
        tags: ['tasks'],
        summary:
          'Set the project budget (owner/admin). If-Match: "0" creates it; otherwise the current version. Hard limit: reservations beyond it are refused (BUDGET_EXCEEDED); lowering below reserved+consumed is refused.',
        params: ProjectIdParams,
        headers: optionalKeyIfMatch,
        body: PutBudget,
        response: withErrors({ 200: BudgetSchema }),
      },
    },
    async (req, reply) => {
      const projectId = req.params.projectId;
      const expected = requireIfMatch(req);
      return denied(req, 'project.budget.manage', projectId, `budget:${projectId}`, () =>
        withIdempotencyRetry(reply, () =>
          inProject(ctx, req, projectId, 'project.budget.manage', { lock: true }, (p) =>
            idempotentIfKeyed(
              req,
              p.q,
              { organizationId: p.organizationId, projectId },
              async () => {
                const view: BudgetView = await setProjectBudget(
                  scopeOf(req, p),
                  { limit: req.body.limit, quotas: req.body.quotas ?? {} },
                  expected === 0 ? null : expected,
                );
                return { status: 200, body: view, headers: { etag: etag(view.version) } };
              },
            ),
          ),
        ),
      );
    },
  );

  // ----------------------------------------------------------------------------------------------------- tasks
  app.get<{ Params: { projectId: string }; Querystring: TaskListQuery }>(
    '/projects/:projectId/tasks',
    {
      schema: {
        tags: ['tasks'],
        params: ProjectIdParams,
        querystring: TaskListQuery,
        response: withErrors({ 200: pageOfSchema(TaskSchema) }),
      },
    },
    async (req) => {
      const limit = req.query.limit ?? 50;
      return inProject(
        ctx,
        req,
        req.params.projectId,
        'project.tasks.read',
        { lock: false },
        async (p) => {
          const rows = (
            await p.q.query<TaskRow>(
              `SELECT ${TASK_COLUMNS} FROM jinxed.tasks
             WHERE organization_id = $1 AND project_id = $2 AND ($3::uuid IS NULL OR id > $3)
               AND ($4::text IS NULL OR state = $4) ORDER BY id LIMIT $5`,
              [
                p.organizationId,
                p.project.id,
                req.query.after ?? null,
                req.query.state ?? null,
                limit + 1,
              ],
            )
          ).rows;
          const page = pageOf(rows, limit);
          await auditResultReads(req, p, page.items);
          const visible = await visibleProtectedInputs(req, p, page.items);
          return {
            nextCursor: page.nextCursor,
            items: page.items.map((t) => toTask(t, visible.has(t.id))),
          };
        },
      );
    },
  );

  app.get<{ Params: { projectId: string; taskId: string } }>(
    '/projects/:projectId/tasks/:taskId',
    {
      schema: { tags: ['tasks'], params: TaskParams, response: withErrors({ 200: TaskSchema }) },
    },
    async (req, reply) => {
      const t = await inProject(
        ctx,
        req,
        req.params.projectId,
        'project.tasks.read',
        { lock: false },
        async (p) => {
          const row = await loadTaskView(p, req.params.taskId);
          await auditResultReads(req, p, [row]);
          const visible = await visibleProtectedInputs(req, p, [row]);
          return { row, visible: visible.has(row.id) };
        },
      );
      return reply.header('etag', etag(t.row.version)).send(toTask(t.row, t.visible));
    },
  );

  app.post<{ Params: { projectId: string }; Body: CreateTaskBody }>(
    '/projects/:projectId/tasks',
    {
      schema: {
        tags: ['tasks'],
        summary:
          'Create a task (writers). Its budget is reserved from the project budget (BUDGET_EXCEEDED when it does not fit); dependencies must not form a cycle.',
        params: ProjectIdParams,
        headers: idempotencyHeader,
        body: CreateTaskBody,
        response: withErrors({ 201: TaskSchema }),
      },
    },
    async (req, reply) => {
      const projectId = req.params.projectId;
      const { submit, ...input } = req.body;
      return denied(req, 'project.tasks.write', projectId, `project:${projectId}`, () =>
        withIdempotencyRetry(reply, () =>
          inProject(ctx, req, projectId, 'project.tasks.write', { lock: false }, (p) =>
            idempotent(req, p.q, { organizationId: p.organizationId, projectId }, async () => {
              const t = await engine.createTask(
                scopeOf(req, p),
                { ...input, origin: 'api' },
                {
                  submit: submit !== false,
                },
              );
              return { status: 201, body: toTask(t), headers: { etag: etag(t.version) } };
            }),
          ),
        ),
      );
    },
  );

  app.post<{ Params: { projectId: string; taskId: string }; Body: DelegateBody }>(
    '/projects/:projectId/tasks/:taskId/delegate',
    {
      schema: {
        tags: ['tasks'],
        summary:
          'Delegate a subtask (depth ≤ 3, ≤ 5 subtasks per root, capabilities ⊆ parent, budget ≤ what the parent can still reserve)',
        params: TaskParams,
        headers: idempotencyHeader,
        body: DelegateBody,
        response: withErrors({ 201: TaskSchema }),
      },
    },
    async (req, reply) => {
      const { projectId, taskId } = req.params;
      return denied(req, 'project.tasks.write', projectId, `task:${taskId}`, () =>
        withIdempotencyRetry(reply, () =>
          inProject(ctx, req, projectId, 'project.tasks.write', { lock: false }, (p) =>
            idempotent(req, p.q, { organizationId: p.organizationId, projectId }, async () => {
              const t = await engine.delegate(scopeOf(req, p), taskId, {
                ...req.body,
                origin: 'api',
              });
              return { status: 201, body: toTask(t), headers: { etag: etag(t.version) } };
            }),
          ),
        ),
      );
    },
  );

  app.post<{ Params: { projectId: string; taskId: string }; Body: { dependsOnTaskId: string } }>(
    '/projects/:projectId/tasks/:taskId/dependencies',
    {
      schema: {
        tags: ['tasks'],
        summary:
          'Add a same-project dependency (refused with CONFLICT DAG_CYCLE when it would close a cycle)',
        params: TaskParams,
        headers: idempotencyHeader,
        body: DependencyBody,
        response: withErrors({ 200: TaskSchema }),
      },
    },
    async (req, reply) => {
      const { projectId, taskId } = req.params;
      return denied(req, 'project.tasks.write', projectId, `task:${taskId}`, () =>
        withIdempotencyRetry(reply, () =>
          inProject(ctx, req, projectId, 'project.tasks.write', { lock: false }, (p) =>
            idempotent(req, p.q, { organizationId: p.organizationId, projectId }, async () => {
              await engine.addDependency(scopeOf(req, p), taskId, req.body.dependsOnTaskId);
              const t = await loadTaskView(p, taskId);
              return { status: 200, body: toTask(t), headers: { etag: etag(t.version) } };
            }),
          ),
        ),
      );
    },
  );

  for (const op of ['cancel', 'retry'] as const) {
    const action: Action = op === 'cancel' ? 'project.tasks.cancel' : 'project.tasks.write';
    app.post<{ Params: { projectId: string; taskId: string } }>(
      `/projects/:projectId/tasks/:taskId/${op}`,
      {
        schema: {
          tags: ['tasks'],
          summary:
            op === 'cancel'
              ? 'Cancel a task (If-Match): revokes its lease (fencing epoch bump), cascades to subtasks, releases its budget'
              : 'Retry a FAILED/TIMED_OUT/BLOCKED task (If-Match) — only retryable failure kinds, within the retry limit',
          params: TaskParams,
          headers: optionalKeyIfMatch,
          response: withErrors({ 200: TaskSchema }),
        },
      },
      async (req, reply) => {
        const { projectId, taskId } = req.params;
        const expected = requireIfMatch(req);
        return denied(req, action, projectId, `task:${taskId}`, () =>
          withIdempotencyRetry(reply, () =>
            inProject(ctx, req, projectId, action, { lock: false }, (p) =>
              idempotentIfKeyed(
                req,
                p.q,
                { organizationId: p.organizationId, projectId },
                async () => {
                  const s = scopeOf(req, p);
                  await loadTaskView(p, taskId); // NOT_FOUND before any state change
                  const t =
                    op === 'cancel'
                      ? await engine.cancel(s, taskId, expected)
                      : await engine.retry(s, taskId, expected);
                  return { status: 200, body: toTask(t), headers: { etag: etag(t.version) } };
                },
              ),
            ),
          ),
        );
      },
    );
  }
}
