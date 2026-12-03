import { randomUUID } from 'node:crypto';
import {
  JinxedError,
  type CreateTaskInput,
  type TaskOrigin,
  type TaskState,
} from '@jinxed/contracts';
import {
  classifyFailure,
  DEFAULT_RETRY_POLICY,
  MANUALLY_RETRYABLE,
  SETTLED_TASK_STATES,
  TASK_TRANSITIONS,
  type FailureKind,
  type RetryPolicy,
} from '@jinxed/domain';
import { payloadDigest } from '@jinxed/audit';
import {
  closeBudget,
  createChildBudget,
  loadBudget,
  loadRootBudget,
  type BudgetAmounts,
  type BudgetQuotas,
} from './budget';
import { audit, emitEvent, type EngineScope } from './events';
import { checkLease, type Lease, type LeaseRef } from './lease';
import { expireMessages } from './messages';
import {
  inputHash,
  loadTask,
  requireTask,
  transition,
  recordTransition,
  TASK_COLUMNS,
  type TaskRow,
} from './tasks';

export interface NewTask extends Omit<CreateTaskInput, 'parentTaskId'> {
  /** Token/cost budget reserved from the project (root) or parent task budget for this task. */
  budget: BudgetAmounts;
  origin?: TaskOrigin;
  /** Children only: whether the parent's completion waits for this child (default true). */
  required?: boolean;
}

export interface EngineOptions {
  retry?: RetryPolicy;
  minLeaseTtlSeconds?: number;
  maxLeaseTtlSeconds?: number;
}

export interface TaskResultReport {
  /** Redacted, bounded output summary (untrusted data, never instructions). */
  output: Record<string, unknown>;
  /** One boolean per acceptance criterion: the deterministic WP-04 acceptance check (see verify()). */
  criteria: boolean[];
}

export type ReportOutcome =
  { status: 'applied'; task: TaskRow } | { status: 'quarantined'; reason: string };

export interface TickResult {
  expiredLeases: number;
  timedOut: number;
  promoted: number;
  blocked: number;
  verified: number;
  completed: number;
  expiredMessages: number;
}

const ACTION_NAME_RE = /^[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*)+$/;
const REASON_RE = /^[A-Z][A-Z0-9_]{1,63}$/;
const MAX_REVIEW_ROUNDS = 2;

/**
 * Durable task engine (spec §7, WP-04). Every method runs inside the CALLER's scoped transaction (`EngineScope`), so
 * the state change, its transition history, the outbox/SSE event and the audit entry commit atomically (ADR-0004).
 * The engine never trusts a payload for identity or scope: those come from the scope (server-derived).
 */
export class TaskEngine {
  readonly #retry: RetryPolicy;
  readonly #minTtl: number;
  readonly #maxTtl: number;

  constructor(opts: EngineOptions = {}) {
    this.#retry = opts.retry ?? DEFAULT_RETRY_POLICY;
    this.#minTtl = opts.minLeaseTtlSeconds ?? 1;
    this.#maxTtl = opts.maxLeaseTtlSeconds ?? 3600;
  }

  // ------------------------------------------------------------------------------------------------------------
  // Commands (control plane: humans via the API, the system scheduler, later the orchestrator)

  async createTask(
    s: EngineScope,
    input: NewTask,
    opts: { submit?: boolean } = {},
  ): Promise<TaskRow> {
    const root = await loadRootBudget(s.q, s.organizationId, s.projectId);
    if (!root) {
      throw new JinxedError('CONFLICT', 'project budget is not configured', {
        reason: 'BUDGET_NOT_CONFIGURED',
      });
    }
    const task = await this.#insertTask(s, input, {
      parent: null,
      fundingBudgetId: root.id,
      quotas: root.quotas,
      deadlineCap: null,
    });
    for (const dep of input.dependencyIds ?? []) await this.addDependency(s, task.id, dep);
    return opts.submit === false ? task : transition(s, task, 'READY', 'SUBMITTED');
  }

  async #insertTask(
    s: EngineScope,
    input: NewTask,
    ctx: {
      parent: TaskRow | null;
      fundingBudgetId: string;
      quotas: BudgetQuotas;
      deadlineCap: Date | null;
    },
  ): Promise<TaskRow> {
    for (const c of input.requestedCapabilities ?? []) {
      if (!ACTION_NAME_RE.test(c)) throw new JinxedError('VALIDATION_ERROR', 'invalid capability');
    }
    const timeout = input.timeoutSeconds ?? ctx.quotas.maxRuntimeSeconds;
    if (timeout > ctx.quotas.maxRuntimeSeconds) {
      throw new JinxedError('VALIDATION_ERROR', 'timeoutSeconds exceeds the project quota');
    }
    const id = randomUUID();
    const budgetId = await createChildBudget(s, ctx.fundingBudgetId, input.budget, ctx.quotas, id);
    const taskInput: Record<string, unknown> = { goal: input.input.goal };
    if (input.input.details !== undefined) taskInput.details = input.input.details;
    if (input.repositoryId !== undefined) taskInput.repositoryId = input.repositoryId;
    if (input.inputArtifactRefs !== undefined)
      taskInput.inputArtifactRefs = input.inputArtifactRefs;
    let deadline = new Date(Date.now() + timeout * 1000);
    if (ctx.deadlineCap && ctx.deadlineCap < deadline) deadline = ctx.deadlineCap; // deadline includes children
    const r = await s.q.query<TaskRow>(
      `INSERT INTO jinxed.tasks (id, organization_id, project_id, parent_task_id, root_task_id, depth, origin, title,
         kind, input, input_hash, acceptance_criteria, requested_capabilities, priority, risk_class, classification,
         verification_profile, budget_id, required, max_retries, timeout_seconds, deadline_at, created_by)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19, $20, $21, $22, $23)
       RETURNING ${TASK_COLUMNS}`,
      [
        id,
        s.organizationId,
        s.projectId,
        ctx.parent?.id ?? null,
        ctx.parent?.root_task_id ?? id,
        ctx.parent ? ctx.parent.depth + 1 : 0,
        input.origin ?? 'api',
        input.title,
        input.kind,
        JSON.stringify(taskInput),
        inputHash(taskInput),
        JSON.stringify(input.acceptanceCriteria),
        input.requestedCapabilities ?? [],
        input.priority ?? 50,
        input.riskClass ?? 'low',
        input.classification ?? 'internal',
        input.verificationProfile ?? null,
        budgetId,
        ctx.parent ? (input.required ?? true) : true,
        ctx.quotas.maxRetries,
        timeout,
        deadline,
        s.actorId,
      ],
    );
    const task = r.rows[0]!;
    await recordTransition(s, task, null, 'CREATED');
    return task;
  }

  /** Adds `taskId → dependsOn` to the project DAG; cycles are rejected (engine check + DB trigger). */
  async addDependency(s: EngineScope, taskId: string, dependsOnTaskId: string): Promise<void> {
    const task = await requireTask(s, taskId, 'update');
    if (!['DRAFT', 'READY', 'BLOCKED'].includes(task.state)) {
      throw new JinxedError(
        'CONFLICT',
        'dependencies can only be added before the task is queued',
        {
          reason: 'TASK_ALREADY_SCHEDULED',
        },
      );
    }
    // Existence/visibility in THIS project (another project's id is simply not found).
    await requireTask(s, dependsOnTaskId);
    try {
      await s.q.query('SAVEPOINT jx_dep');
      await s.q.query(
        `INSERT INTO jinxed.task_dependencies (organization_id, project_id, task_id, depends_on_task_id, created_by)
         VALUES ($1, $2, $3, $4, $5)`,
        [s.organizationId, s.projectId, taskId, dependsOnTaskId, s.actorId],
      );
      await s.q.query('RELEASE SAVEPOINT jx_dep');
    } catch (err) {
      await s.q.query('ROLLBACK TO SAVEPOINT jx_dep');
      const e = err as { code?: string; message?: string };
      if (e.code === 'JX409' || e.code === '23514') {
        throw new JinxedError('CONFLICT', 'dependency would create a cycle', {
          reason: 'DAG_CYCLE',
        });
      }
      if (e.code === '23505') throw new JinxedError('CONFLICT', 'dependency already exists');
      throw err;
    }
    await audit(s, {
      action: 'task.dependency_add',
      resourceId: `task:${taskId}`,
      decision: 'SUCCEEDED',
      payload: { dependsOnTaskId },
    });
  }

  /**
   * Delegates a child task: depth and subtask quotas (§7.2), the child inherits AT MOST the parent's scope
   * (capabilities ⊆ parent, classification ≥ parent, deadline ≤ parent) and reserves its budget from the parent's.
   */
  async delegate(s: EngineScope, parentTaskId: string, input: NewTask): Promise<TaskRow> {
    const parent = await requireTask(s, parentTaskId, 'update');
    if (SETTLED_TASK_STATES.includes(parent.state) || parent.state === 'DRAFT') {
      throw new JinxedError('CONFLICT', 'parent task cannot delegate in its current state', {
        reason: 'PARENT_NOT_ACTIVE',
      });
    }
    const root = await loadRootBudget(s.q, s.organizationId, s.projectId);
    if (!root) throw new JinxedError('CONFLICT', 'project budget is not configured');
    if (parent.depth + 1 > root.quotas.maxDelegationDepth) {
      throw new JinxedError('CONFLICT', 'max delegation depth exceeded', {
        reason: 'MAX_DELEGATION_DEPTH',
      });
    }
    const count = await s.q.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM jinxed.delegations WHERE organization_id = $1 AND project_id = $2
       AND root_task_id = $3`,
      [s.organizationId, s.projectId, parent.root_task_id],
    );
    if ((count.rows[0]?.n ?? 0) + 1 > root.quotas.maxSubtasks) {
      throw new JinxedError('CONFLICT', 'max subtasks exceeded', { reason: 'MAX_SUBTASKS' });
    }
    const caps = input.requestedCapabilities ?? [];
    if (caps.some((c) => !parent.requested_capabilities.includes(c))) {
      throw new JinxedError(
        'FORBIDDEN',
        'child may not request capabilities the parent does not hold',
        {
          reason: 'CAPABILITY_NOT_INHERITED',
        },
      );
    }
    const rank = ['public', 'internal', 'confidential', 'restricted'];
    const cls =
      rank.indexOf(input.classification ?? parent.classification) <
      rank.indexOf(parent.classification)
        ? parent.classification
        : (input.classification ?? parent.classification);
    const child = await this.#insertTask(
      s,
      { ...input, classification: cls as NewTask['classification'], requestedCapabilities: caps },
      {
        parent,
        fundingBudgetId: parent.budget_id,
        quotas: root.quotas,
        deadlineCap: parent.deadline_at,
      },
    );
    const d = await s.q.query<{ id: string }>(
      `INSERT INTO jinxed.delegations (organization_id, project_id, parent_task_id, child_task_id, root_task_id, depth,
         delegated_by)
       VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING id`,
      [
        s.organizationId,
        s.projectId,
        parent.id,
        child.id,
        parent.root_task_id,
        child.depth,
        s.actorId,
      ],
    );
    await emitEvent(s, {
      stream: 'delegation',
      type: 'delegation.created',
      aggregateId: d.rows[0]!.id,
      aggregateVersion: 1,
      payload: { parentTaskId: parent.id, childTaskId: child.id, depth: child.depth },
    });
    for (const dep of input.dependencyIds ?? []) await this.addDependency(s, child.id, dep);
    return transition(s, child, 'READY', 'SUBMITTED');
  }

  /**
   * Cancels a task and (first) its non-settled descendants: the active lease is revoked by bumping the fencing epoch
   * (any later write with the old token fails), open reservations are released and the task budget is closed.
   */
  async cancel(
    s: EngineScope,
    taskId: string,
    expectedVersion: number | null,
    reason = 'CANCELLED_BY_REQUEST',
  ) {
    if (!REASON_RE.test(reason)) throw new JinxedError('VALIDATION_ERROR', 'invalid reason');
    const task = await requireTask(s, taskId, 'update');
    if (expectedVersion !== null && task.version !== expectedVersion) {
      throw new JinxedError('CONFLICT', 'stale task version', { reason: 'STALE_TASK_VERSION' });
    }
    if (task.state === 'COMPLETED' || task.state === 'CANCELLED') {
      throw new JinxedError('CONFLICT', 'task is already settled', { reason: 'TASK_TERMINAL' });
    }
    const children = await s.q.query<{ id: string }>(
      `SELECT id FROM jinxed.tasks WHERE organization_id = $1 AND project_id = $2 AND parent_task_id = $3
         AND state NOT IN ('COMPLETED', 'CANCELLED') ORDER BY created_at`,
      [s.organizationId, s.projectId, task.id],
    );
    for (const c of children.rows) await this.cancel(s, c.id, null, 'PARENT_CANCELLED');
    const fresh = await requireTask(s, taskId, 'update');
    const leased = await this.#activeAttempt(s, fresh.id);
    const next = await transition(s, fresh, 'CANCELLED', reason, {
      bumpEpoch: true,
      failureKind: null,
    });
    if (leased) await this.#finishAttempt(s, leased.id, 'CANCELLED', null);
    await closeBudget(s, next.budget_id);
    return next;
  }

  /** Explicit retry of a FAILED/TIMED_OUT/BLOCKED task — only for retryable failure kinds and within the limit. */
  async retry(s: EngineScope, taskId: string, expectedVersion: number): Promise<TaskRow> {
    const task = await requireTask(s, taskId, 'update');
    if (task.version !== expectedVersion) {
      throw new JinxedError('CONFLICT', 'stale task version', { reason: 'STALE_TASK_VERSION' });
    }
    if (!['FAILED', 'TIMED_OUT', 'BLOCKED'].includes(task.state)) {
      throw new JinxedError('CONFLICT', 'task is not retryable in its current state', {
        reason: 'NOT_RETRYABLE',
      });
    }
    if (task.failure_kind === 'RETRY_LIMIT_EXCEEDED' || task.attempt_count > task.max_retries) {
      throw new JinxedError('CONFLICT', 'retry limit reached', { reason: 'RETRY_LIMIT_REACHED' });
    }
    if (task.failure_kind && !MANUALLY_RETRYABLE.includes(task.failure_kind)) {
      throw new JinxedError('CONFLICT', 'this failure kind is not retryable', {
        reason: 'NOT_RETRYABLE',
      });
    }
    if (task.deadline_at.getTime() <= Date.now()) {
      throw new JinxedError('CONFLICT', 'task deadline has passed', { reason: 'DEADLINE_PASSED' });
    }
    return transition(s, task, 'READY', 'RETRY_REQUESTED', {
      failureKind: null,
      failureDetail: null,
    });
  }

  // ------------------------------------------------------------------------------------------------------------
  // Lease holder (worker/agent session; WP-05 puts the authenticated worker gateway in front of this)

  /**
   * Claims the highest-priority eligible QUEUED task of the project (or `taskId`) for the holder `s.actorId`.
   * Honors the project's max parallelism (backpressure: returns null). The fencing token is the bumped epoch.
   */
  async acquire(
    s: EngineScope,
    opts: { ttlSeconds: number; taskId?: string },
  ): Promise<Lease | null> {
    const ttl = this.#ttl(opts.ttlSeconds);
    await s.q.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [
      `leases:${s.projectId}`,
    ]);
    const root = await loadRootBudget(s.q, s.organizationId, s.projectId);
    if (!root) return null;
    // No new work unless the project is ACTIVE and its kill switch is released (§5.2, §12; fail closed).
    const gate = await s.q.query<{ lifecycle: string; engaged: boolean | null }>(
      `SELECT p.lifecycle,
              (SELECT k.engaged FROM jinxed.project_kill_switch k
               WHERE k.organization_id = p.organization_id AND k.project_id = p.id
               ORDER BY k.revision DESC LIMIT 1) AS engaged
       FROM jinxed.projects p WHERE p.organization_id = $1 AND p.id = $2`,
      [s.organizationId, s.projectId],
    );
    const g = gate.rows[0];
    if (!g || g.lifecycle !== 'ACTIVE' || g.engaged === true) return null;
    const active = await s.q.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM jinxed.task_attempts WHERE organization_id = $1 AND project_id = $2
       AND status = 'ACTIVE'`,
      [s.organizationId, s.projectId],
    );
    if ((active.rows[0]?.n ?? 0) >= root.quotas.maxParallel) return null;
    const cand = await s.q.query<TaskRow>(
      `SELECT ${TASK_COLUMNS} FROM jinxed.tasks
       WHERE organization_id = $1 AND project_id = $2 AND state = 'QUEUED' AND next_eligible_at <= now()
         AND deadline_at > now() AND ($3::uuid IS NULL OR id = $3)
       ORDER BY priority DESC, created_at, id LIMIT 1 FOR UPDATE SKIP LOCKED`,
      [s.organizationId, s.projectId, opts.taskId ?? null],
    );
    const task = cand.rows[0];
    if (!task) return null;
    const budget = await loadBudget(s.q, s.organizationId, s.projectId, task.budget_id);
    if (!budget || budget.status !== 'OPEN' || budget.remaining.tokens <= 0) {
      await transition(s, task, 'FAILED', 'BUDGET_EXHAUSTED', { failureKind: 'BUDGET_EXCEEDED' });
      return null;
    }
    const next = await transition(s, task, 'ASSIGNED', 'LEASE_ACQUIRED', {
      bumpEpoch: true,
      attemptCountIncrement: true,
    });
    const a = await s.q.query<{ id: string; lease_expires_at: Date }>(
      `INSERT INTO jinxed.task_attempts (organization_id, project_id, task_id, attempt_no, holder_id, fencing_token,
         granted_actions, lease_expires_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, now() + make_interval(secs => $8)) RETURNING id, lease_expires_at`,
      [
        s.organizationId,
        s.projectId,
        next.id,
        next.attempt_count,
        s.actorId,
        next.lease_epoch,
        next.requested_capabilities,
        ttl,
      ],
    );
    const att = a.rows[0]!;
    await audit(s, {
      action: 'task.lease_acquire',
      resourceId: `task_attempt:${att.id}`,
      resourceVersion: Number(next.lease_epoch),
      decision: 'SUCCEEDED',
    });
    return {
      taskId: next.id,
      attemptId: att.id,
      attemptNo: next.attempt_count,
      fencingToken: next.lease_epoch,
      expiresAt: att.lease_expires_at.toISOString(),
      grantedActions: [...next.requested_capabilities],
    };
  }

  /** Extends a valid lease (CAS on the fencing token); a stale lease gets CONFLICT LEASE_STALE. */
  async heartbeat(
    s: EngineScope,
    lease: LeaseRef,
    ttlSeconds: number,
  ): Promise<{ expiresAt: string }> {
    const ttl = this.#ttl(ttlSeconds);
    await this.#requireLease(s, lease, 'task.lease_heartbeat');
    const r = await s.q.query<{ lease_expires_at: Date }>(
      `UPDATE jinxed.task_attempts SET lease_expires_at = now() + make_interval(secs => $5), heartbeat_at = now(),
         version = version + 1
       WHERE organization_id = $1 AND project_id = $2 AND id = $3 AND fencing_token = $4 AND status = 'ACTIVE'
       RETURNING lease_expires_at`,
      [s.organizationId, s.projectId, lease.attemptId, lease.fencingToken, ttl],
    );
    if (!r.rows[0]) throw new JinxedError('CONFLICT', 'lease is stale', { reason: 'LEASE_STALE' });
    return { expiresAt: r.rows[0].lease_expires_at.toISOString() };
  }

  async start(s: EngineScope, lease: LeaseRef): Promise<TaskRow> {
    await this.#requireLease(s, lease, 'task.start');
    const task = await requireTask(s, lease.taskId, 'update');
    if (task.state !== 'ASSIGNED') throw new JinxedError('CONFLICT', 'task is not assigned');
    await s.q.query(
      `UPDATE jinxed.task_attempts SET started_at = now(), version = version + 1
       WHERE organization_id = $1 AND project_id = $2 AND id = $3`,
      [s.organizationId, s.projectId, lease.attemptId],
    );
    return transition(s, task, 'RUNNING', 'ATTEMPT_STARTED');
  }

  /**
   * Success report. A result presented with a stale/invalid lease is QUARANTINED (stored with its digest, audited,
   * never applied) and the caller gets `quarantined` — the old holder can never move the task (§7.2, §13).
   */
  async reportSuccess(
    s: EngineScope,
    lease: LeaseRef,
    report: TaskResultReport,
  ): Promise<ReportOutcome> {
    const check = await checkLease(s.q, s.organizationId, s.projectId, s.actorId, lease, {
      lock: true,
    });
    if (check.status !== 'valid') return this.#quarantine(s, lease, check, report);
    const task = await requireTask(s, lease.taskId, 'update');
    if (task.state !== 'RUNNING') throw new JinxedError('CONFLICT', 'task is not running');
    const result = { output: report.output, criteria: report.criteria };
    await s.q.query(
      `UPDATE jinxed.task_attempts SET status = 'SUCCEEDED', finished_at = now(), result = $4, version = version + 1
       WHERE organization_id = $1 AND project_id = $2 AND id = $3`,
      [s.organizationId, s.projectId, lease.attemptId, JSON.stringify(result)],
    );
    return {
      status: 'applied',
      task: await transition(s, task, 'VERIFYING', 'RESULT_REPORTED', { result }),
    };
  }

  /** Failure report: retried (backoff) only for transient kinds and within the retry limit (§7.1, §7.2). */
  async reportFailure(
    s: EngineScope,
    lease: LeaseRef,
    kind: FailureKind,
    detail: string | null = null,
  ): Promise<ReportOutcome> {
    const check = await checkLease(s.q, s.organizationId, s.projectId, s.actorId, lease, {
      lock: true,
    });
    if (check.status !== 'valid') return this.#quarantine(s, lease, check, { failure: kind });
    const task = await requireTask(s, lease.taskId, 'update');
    await this.#finishAttempt(s, lease.attemptId, 'FAILED', kind);
    return { status: 'applied', task: await this.#afterFailure(s, task, kind, detail) };
  }

  async #afterFailure(
    s: EngineScope,
    task: TaskRow,
    kind: FailureKind,
    detail: string | null,
  ): Promise<TaskRow> {
    const outcome = classifyFailure(kind, task.attempt_count, task.max_retries, this.#retry);
    if (outcome.next === 'RETRY') {
      const recovering = await transition(s, task, 'RECOVERING', `ATTEMPT_${kind}`, {
        failureKind: kind,
        failureDetail: detail,
      });
      return transition(s, recovering, 'QUEUED', 'RETRY_SCHEDULED', {
        nextEligibleAt: new Date(Date.now() + outcome.delayMs),
      });
    }
    const target: TaskState = outcome.next;
    if (!TASK_TRANSITIONS[task.state].includes(target)) {
      // e.g. ASSIGNED → BLOCKED is not an edge: go through FAILED with the original kind.
      return transition(s, task, 'FAILED', `ATTEMPT_${kind}`, {
        failureKind: outcome.kind,
        failureDetail: detail,
      });
    }
    return transition(s, task, target, `ATTEMPT_${kind}`, {
      failureKind: outcome.kind,
      failureDetail: detail,
    });
  }

  async #quarantine(
    s: EngineScope,
    lease: LeaseRef,
    check: { reason: string | null; currentToken: string | null },
    result: unknown,
  ): Promise<ReportOutcome> {
    const reason = check.reason ?? 'LEASE_INVALID';
    const task = await loadTask(s.q, s.organizationId, s.projectId, lease.taskId);
    if (!task) throw new JinxedError('NOT_FOUND', 'not found');
    const token = /^[0-9]{1,18}$/.test(lease.fencingToken) ? lease.fencingToken : null;
    const attempt = /^[0-9a-f-]{36}$/i.test(lease.attemptId) ? lease.attemptId : null;
    await s.q.query(
      `INSERT INTO jinxed.quarantined_results (organization_id, project_id, task_id, attempt_id, holder_id,
         presented_token, current_token, reason, result_digest, result)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
      [
        s.organizationId,
        s.projectId,
        task.id,
        attempt,
        s.actorId,
        token,
        task.lease_epoch,
        reason,
        payloadDigest(result ?? null),
        JSON.stringify(result ?? null),
      ],
    );
    await audit(s, {
      action: 'task.result_quarantined',
      resourceId: `task:${task.id}`,
      decision: 'DENY',
      reasonCodes: ['LEASE_STALE', reason],
    });
    return { status: 'quarantined', reason };
  }

  /** Throws CONFLICT LEASE_STALE (with the reason code) — the caller's transaction rolls back; the calling gateway
   *  records the denial in its own transaction (see apps/api access.ts recordDenial). */
  async #requireLease(s: EngineScope, lease: LeaseRef, _action: string): Promise<void> {
    const check = await checkLease(s.q, s.organizationId, s.projectId, s.actorId, lease, {
      lock: true,
    });
    if (check.status === 'valid') return;
    throw new JinxedError('CONFLICT', 'lease is stale', {
      reason: 'LEASE_STALE',
      leaseReason: check.reason ?? 'LEASE_INVALID',
    });
  }

  // ------------------------------------------------------------------------------------------------------------
  // Verification + completion (deterministic WP-04 acceptance check; WP-08 replaces it with the blind verifier)

  /**
   * Deterministic acceptance check WITHOUT an LLM: the reported `criteria` must have one `true` per acceptance
   * criterion. NOTE: this is a self-reported checklist, not independent verification (ADR-0019) — WP-08 replaces it.
   */
  async verify(s: EngineScope, taskId: string): Promise<TaskRow> {
    const task = await requireTask(s, taskId, 'update');
    if (task.state !== 'VERIFYING') throw new JinxedError('CONFLICT', 'task is not verifying');
    const criteria = (task.result as { criteria?: unknown } | null)?.criteria;
    const pass =
      Array.isArray(criteria) &&
      criteria.length === task.acceptance_criteria.length &&
      criteria.every((c) => c === true);
    if (pass) {
      if (!(await this.#childrenDone(s, task, ['ACCEPTED', 'COMPLETED']))) {
        return task; // waits for mandatory children (§7.1)
      }
      return transition(s, task, 'ACCEPTED', 'ACCEPTANCE_CHECK_PASSED');
    }
    const rounds = await s.q.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM jinxed.task_transitions WHERE organization_id = $1 AND project_id = $2
       AND task_id = $3 AND to_state = 'CHANGES_REQUESTED'`,
      [s.organizationId, s.projectId, task.id],
    );
    const changes = await transition(s, task, 'CHANGES_REQUESTED', 'ACCEPTANCE_CHECK_FAILED');
    if ((rounds.rows[0]?.n ?? 0) + 1 >= MAX_REVIEW_ROUNDS) {
      return transition(s, changes, 'FAILED', 'REVIEW_ROUNDS_EXHAUSTED', {
        failureKind: 'VERIFICATION_FAILED',
      });
    }
    return transition(s, changes, 'READY', 'REWORK_REQUESTED');
  }

  /** ACCEPTED → COMPLETED once all mandatory children are COMPLETED; closes the task budget. */
  async complete(s: EngineScope, taskId: string): Promise<TaskRow> {
    const task = await requireTask(s, taskId, 'update');
    if (task.state !== 'ACCEPTED' && task.state !== 'APPROVAL_REQUIRED') {
      throw new JinxedError('CONFLICT', 'task is not accepted');
    }
    if (!(await this.#childrenDone(s, task, ['COMPLETED']))) {
      throw new JinxedError('CONFLICT', 'mandatory child tasks are not completed', {
        reason: 'CHILDREN_INCOMPLETE',
      });
    }
    const done = await transition(s, task, 'COMPLETED', 'COMPLETED');
    await closeBudget(s, done.budget_id);
    return done;
  }

  async #childrenDone(s: EngineScope, task: TaskRow, ok: TaskState[]): Promise<boolean> {
    const r = await s.q.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM jinxed.tasks WHERE organization_id = $1 AND project_id = $2
       AND parent_task_id = $3 AND required AND NOT (state = ANY($4::text[]))`,
      [s.organizationId, s.projectId, task.id, ok],
    );
    return (r.rows[0]?.n ?? 0) === 0;
  }

  // ------------------------------------------------------------------------------------------------------------
  // Scheduler reconciliation (system principal, one project scope per call; idempotent, safe to repeat after crash)

  async tick(s: EngineScope, limit = 100): Promise<TickResult> {
    const out: TickResult = {
      expiredLeases: 0,
      timedOut: 0,
      promoted: 0,
      blocked: 0,
      verified: 0,
      completed: 0,
      expiredMessages: 0,
    };
    // 1. Expired leases → attempt LOST, epoch bumped (old holder fenced), retry with backoff or FAILED.
    const expired = await s.q.query<{ id: string; task_id: string }>(
      `SELECT a.id, a.task_id FROM jinxed.task_attempts a
       WHERE a.organization_id = $1 AND a.project_id = $2 AND a.status = 'ACTIVE' AND a.lease_expires_at <= now()
       ORDER BY a.lease_expires_at LIMIT $3 FOR UPDATE SKIP LOCKED`,
      [s.organizationId, s.projectId, limit],
    );
    for (const a of expired.rows) {
      const task = await requireTask(s, a.task_id, 'update');
      if (task.state !== 'ASSIGNED' && task.state !== 'RUNNING') {
        await this.#finishAttempt(s, a.id, 'LOST', 'LEASE_LOST');
        continue;
      }
      const fenced = await s.q.query<TaskRow>(
        `UPDATE jinxed.tasks SET lease_epoch = lease_epoch + 1, version = version + 1
         WHERE organization_id = $1 AND project_id = $2 AND id = $3 AND version = $4 RETURNING ${TASK_COLUMNS}`,
        [s.organizationId, s.projectId, task.id, task.version],
      );
      await this.#finishAttempt(s, a.id, 'LOST', 'LEASE_LOST');
      await this.#afterFailure(s, fenced.rows[0]!, 'LEASE_LOST', 'lease expired without heartbeat');
      out.expiredLeases++;
    }
    // 2. Deadlines (include children and recovery, §7.2).
    const late = await s.q.query<TaskRow>(
      `SELECT ${TASK_COLUMNS} FROM jinxed.tasks WHERE organization_id = $1 AND project_id = $2
         AND deadline_at <= now() AND state IN ('READY', 'QUEUED', 'ASSIGNED', 'RUNNING', 'WAITING', 'RECOVERING',
         'VERIFYING') ORDER BY deadline_at LIMIT $3 FOR UPDATE SKIP LOCKED`,
      [s.organizationId, s.projectId, limit],
    );
    for (const t of late.rows) {
      const leased = await this.#activeAttempt(s, t.id);
      await transition(s, t, 'TIMED_OUT', 'DEADLINE_EXCEEDED', {
        bumpEpoch: true,
        failureKind: 'TIMEOUT',
      });
      if (leased) await this.#finishAttempt(s, leased.id, 'TIMED_OUT', 'TIMEOUT');
      out.timedOut++;
    }
    // 3. READY → QUEUED when all dependencies are COMPLETED; a failed dependency blocks the task.
    const ready = await s.q.query<TaskRow & { deps_open: number; deps_failed: number }>(
      `SELECT ${TASK_COLUMNS.split(',')
        .map((c) => `t.${c.trim()}`)
        .join(', ')},
         (SELECT count(*)::int FROM jinxed.task_dependencies d JOIN jinxed.tasks x
            ON x.organization_id = d.organization_id AND x.project_id = d.project_id AND x.id = d.depends_on_task_id
          WHERE d.organization_id = t.organization_id AND d.project_id = t.project_id AND d.task_id = t.id
            AND x.state <> 'COMPLETED') AS deps_open,
         (SELECT count(*)::int FROM jinxed.task_dependencies d JOIN jinxed.tasks x
            ON x.organization_id = d.organization_id AND x.project_id = d.project_id AND x.id = d.depends_on_task_id
          WHERE d.organization_id = t.organization_id AND d.project_id = t.project_id AND d.task_id = t.id
            AND x.state IN ('FAILED', 'CANCELLED', 'TIMED_OUT')) AS deps_failed
       FROM jinxed.tasks t WHERE t.organization_id = $1 AND t.project_id = $2 AND t.state IN ('READY', 'RECOVERING')
       ORDER BY t.priority DESC, t.created_at LIMIT $3 FOR UPDATE OF t SKIP LOCKED`,
      [s.organizationId, s.projectId, limit],
    );
    for (const t of ready.rows) {
      if (t.state === 'RECOVERING') {
        await transition(s, t, 'QUEUED', 'RECOVERED');
        out.promoted++;
      } else if (t.deps_failed > 0) {
        await transition(s, t, 'BLOCKED', 'DEPENDENCY_FAILED', {
          failureKind: 'DEPENDENCY_FAILED',
        });
        out.blocked++;
      } else if (t.deps_open === 0) {
        await transition(s, t, 'QUEUED', 'DEPENDENCIES_SATISFIED');
        out.promoted++;
      }
    }
    // 4. Deterministic acceptance check and completion (no final external actions exist before WP-10).
    const verifying = await s.q.query<{ id: string; state: TaskState }>(
      `SELECT id, state FROM jinxed.tasks WHERE organization_id = $1 AND project_id = $2
         AND state IN ('VERIFYING', 'ACCEPTED') ORDER BY depth DESC, created_at LIMIT $3`,
      [s.organizationId, s.projectId, limit],
    );
    for (const t of verifying.rows) {
      if (t.state === 'VERIFYING') {
        const after = await this.verify(s, t.id);
        if (after.state !== 'VERIFYING') out.verified++;
        if (after.state !== 'ACCEPTED') continue;
      }
      const cur = await requireTask(s, t.id);
      if (cur.state === 'ACCEPTED' && (await this.#childrenDone(s, cur, ['COMPLETED']))) {
        await this.complete(s, t.id);
        out.completed++;
      }
    }
    // 5. Message TTL.
    out.expiredMessages = await expireMessages(s, limit);
    return out;
  }

  // ------------------------------------------------------------------------------------------------------------

  async #activeAttempt(s: EngineScope, taskId: string): Promise<{ id: string } | null> {
    const r = await s.q.query<{ id: string }>(
      `SELECT id FROM jinxed.task_attempts WHERE organization_id = $1 AND project_id = $2 AND task_id = $3
         AND status = 'ACTIVE' FOR UPDATE`,
      [s.organizationId, s.projectId, taskId],
    );
    return r.rows[0] ?? null;
  }

  async #finishAttempt(
    s: EngineScope,
    attemptId: string,
    status: 'FAILED' | 'LOST' | 'CANCELLED' | 'TIMED_OUT',
    kind: FailureKind | null,
  ): Promise<void> {
    await s.q.query(
      `UPDATE jinxed.task_attempts SET status = $4, failure_kind = $5, finished_at = now(), version = version + 1
       WHERE organization_id = $1 AND project_id = $2 AND id = $3 AND status = 'ACTIVE'`,
      [s.organizationId, s.projectId, attemptId, status, kind],
    );
  }

  #ttl(ttlSeconds: number): number {
    if (!Number.isInteger(ttlSeconds) || ttlSeconds < this.#minTtl || ttlSeconds > this.#maxTtl) {
      throw new JinxedError('VALIDATION_ERROR', 'lease ttl out of range');
    }
    return ttlSeconds;
  }
}
