import { randomUUID } from 'node:crypto';
import {
  CoReviewVerdict,
  isValid,
  JinxedError,
  type ActionRequest,
  type PlanStep,
  type PlanToolAction,
} from '@jinxed/contracts';
import { requiresIndependentCo, type OrchestrationConfig } from '@jinxed/domain';
import { buildPolicyContext, loadProjectPolicyState } from '@jinxed/action-broker';
import { evaluate } from '@jinxed/policy-engine';
import { payloadDigest } from '@jinxed/audit';
import type { Logger } from '@jinxed/observability';
import {
  audit,
  loadBudget,
  loadRootBudget,
  requireTask,
  TASK_COLUMNS,
  transition,
  type BudgetAmounts,
  type EngineScope,
  type TaskEngine,
  type TaskRow,
} from '@jinxed/task-engine';
import {
  allocateSteps,
  type AgentDefinitionRow,
  type AllocationContext,
  type AssignmentRow,
} from './allocation';
import {
  parseProposal,
  proposalDigest,
  resourceUuids,
  validatePlan,
  type PolicyVerdict,
} from './plan';

/**
 * Project orchestration service (WP-07). Runs in the CALLER's scoped transaction (`EngineScope`):
 *  - `startRequest` (human task writer via the API): ensures the project's Primary/Co instances from the CURRENT valid
 *    profile (definer, nothing from the request), creates the Primary's planning request task and opens its session.
 *  - `tickProject` (system principal, one project scope; idempotent, safe to repeat after a crash): turns a reported
 *    proposal into a plan row (REJECTED / NEEDS_INPUT / UNDER_REVIEW + a blind Co-review task on another worker),
 *    binds the Co verdict (APPROVE → materialise through the task engine, VETO → request BLOCKED, ESCALATE/invalid/
 *    forged → ESCALATED for a human owner/admin), resumes planning after answers and after human decisions.
 * Everything a worker reported is UNTRUSTED data: validated against the v1 contracts and DB-bound before it counts.
 */
export const REQUEST_CRITERION = 'Report a PlanProposal (schema v1) for the goal';
export const CO_REVIEW_CRITERION = 'Report a CoReviewVerdict bound to the plan id and plan hash';
const ORCHESTRATOR_ROLES = ['primary_orchestrator', 'co_orchestrator'] as const;

export interface OrchestrationOptions {
  engine: TaskEngine;
  /** Budget of one Co-review task (reserved from the project root budget). */
  coReviewBudget?: BudgetAmounts;
  /** Rejected proposals before the request fails VERIFICATION_FAILED (default 2). */
  maxRejections?: number;
  /** Planning rounds (proposals) per request, questions included (default 3). */
  maxRounds?: number;
  logger?: Logger;
  /** Consecutive failures of one request's reconciliation before the request fails (default 5). */
  maxItemFailures?: number;
  /** Backoff after the n-th consecutive failure in ms (default min(5 s · 2^(n-1), 5 min)). */
  itemBackoffMs?: (failures: number) => number;
  /** TEST-ONLY fault injection (chaos tests): called at named points inside the transaction. */
  faultHook?: (point: string) => void | Promise<void>;
  now?: () => Date;
}

export interface OrchestrationRequestInput {
  title: string;
  goal: string;
  details?: string | undefined;
  requestedCapabilities?: string[] | undefined;
  budget: BudgetAmounts;
  priority?: number | undefined;
  riskClass?: 'low' | 'medium' | 'high' | 'critical' | undefined;
  classification?: 'public' | 'internal' | 'confidential' | 'restricted' | undefined;
  timeoutSeconds?: number | undefined;
}

export interface OrchestrationTickResult {
  requests: number;
  rejected: number;
  questions: number;
  underReview: number;
  approved: number;
  vetoed: number;
  escalated: number;
  materialized: number;
  resumed: number;
  skipped: number;
  /** Obsolete plans / Co-review tasks settled by the sweep. */
  cancelled: number;
  /** Requests failed after `maxItemFailures` consecutive reconciliation failures. */
  failedItems: number;
}

interface PlanRow {
  id: string;
  request_task_id: string;
  round: number;
  source_attempt_id: string;
  primary_instance_id: string;
  primary_session_id: string;
  profile_revision: number;
  kind: 'plan' | 'questions' | 'invalid';
  status: string;
  plan: Record<string, unknown> | null;
  plan_hash: string | null;
  reason_codes: string[];
  co_task_id: string | null;
  co_instance_id: string | null;
  co_session_id: string | null;
  version: number;
}

const PLAN_COLUMNS = `id, request_task_id, round, source_attempt_id, primary_instance_id, primary_session_id,
  profile_revision, kind, status, plan, plan_hash, reason_codes, co_task_id, co_instance_id, co_session_id, version`;

export const emptyTick = (): OrchestrationTickResult => ({
  requests: 0,
  rejected: 0,
  questions: 0,
  underReview: 0,
  approved: 0,
  vetoed: 0,
  escalated: 0,
  materialized: 0,
  resumed: 0,
  skipped: 0,
  cancelled: 0,
  failedItems: 0,
});

const TERMINAL_TASK_STATES = ['COMPLETED', 'CANCELLED', 'FAILED', 'TIMED_OUT'];
const errCode = (err: unknown): string => {
  const c = (err as { code?: unknown }).code;
  return typeof c === 'string' && /^[A-Za-z0-9_.:-]{1,64}$/.test(c) ? c : 'UNKNOWN';
};

export class OrchestrationService {
  readonly #o: OrchestrationOptions;
  constructor(opts: OrchestrationOptions) {
    this.#o = opts;
  }

  async #fault(point: string): Promise<void> {
    if (this.#o.faultHook) await this.#o.faultHook(point);
  }

  // ------------------------------------------------------------------------------------------------------------
  // Requests (API, human task writer)

  async startRequest(
    s: EngineScope,
    input: OrchestrationRequestInput,
  ): Promise<{
    task: TaskRow;
    sessionId: string;
    primaryInstanceId: string;
    coInstanceId: string;
  }> {
    const inst = await this.ensureInstances(s);
    const task = await this.#o.engine.createTask(s, {
      title: input.title,
      kind: 'general',
      input: {
        goal: input.goal,
        ...(input.details !== undefined ? { details: input.details } : {}),
      },
      acceptanceCriteria: [REQUEST_CRITERION],
      requestedCapabilities: input.requestedCapabilities ?? [],
      budget: input.budget,
      ...(input.priority !== undefined ? { priority: input.priority } : {}),
      ...(input.riskClass !== undefined ? { riskClass: input.riskClass } : {}),
      ...(input.classification !== undefined ? { classification: input.classification } : {}),
      ...(input.timeoutSeconds !== undefined ? { timeoutSeconds: input.timeoutSeconds } : {}),
      origin: 'api',
      orchestration: {
        role: 'primary_orchestrator',
        agentInstanceId: inst.primary.instanceId,
        profileRevision: inst.primary.profileRevision,
      },
    });
    const sessionId = await this.openSession(s, task.id);
    await audit(s, {
      action: 'orchestration.request_create',
      resourceId: `task:${task.id}`,
      decision: 'SUCCEEDED',
      payload: {
        primaryInstanceId: inst.primary.instanceId,
        profileRevision: inst.primary.profileRevision,
      },
    });
    return {
      task,
      sessionId,
      primaryInstanceId: inst.primary.instanceId,
      coInstanceId: inst.co.instanceId,
    };
  }

  async ensureInstances(s: EngineScope): Promise<{
    primary: { instanceId: string; principalId: string; profileRevision: number };
    co: { instanceId: string; principalId: string; profileRevision: number };
  }> {
    const rows = (
      await s.q.query<{
        o_role: string;
        o_instance_id: string;
        o_principal_id: string;
        o_profile_revision: number;
      }>(
        'SELECT o_role, o_instance_id, o_principal_id, o_profile_revision FROM jinxed.orchestration_instances_ensure($1, $2)',
        [s.organizationId, s.projectId],
      )
    ).rows;
    const pick = (role: string) => {
      const r = rows.find((x) => x.o_role === role);
      if (!r) throw new JinxedError('CONFLICT', 'orchestration instances unavailable');
      return {
        instanceId: r.o_instance_id,
        principalId: r.o_principal_id,
        profileRevision: r.o_profile_revision,
      };
    };
    return { primary: pick('primary_orchestrator'), co: pick('co_orchestrator') };
  }

  async openSession(s: EngineScope, taskId: string): Promise<string> {
    const r = await s.q.query<{ id: string }>(
      'SELECT jinxed.agent_session_open($1, $2, $3) AS id',
      [s.organizationId, s.projectId, taskId],
    );
    return r.rows[0]!.id;
  }

  // ------------------------------------------------------------------------------------------------------------
  // Reconciliation (system principal)

  /**
   * One reconciliation pass over the project (system principal, one project scope):
   *  1. sweep: open plans of requests that left VERIFYING or whose profile revision is outdated are CANCELLED (the
   *     request fails PROFILE_REVISION_CHANGED), and open Co-review tasks whose plan is no longer under review are
   *     cancelled;
   *  2. actionable requests (VERIFYING, not waiting for a human / the Co, not in backoff), least recently processed
   *     first — waiting requests never occupy the batch (review WP-07 MINOR starvation);
   *  3. each item in its own savepoint; a failing item backs off exponentially and fails the request after
   *     `maxItemFailures` consecutive failures (audited).
   */
  async tickProject(s: EngineScope, limit = 20): Promise<OrchestrationTickResult> {
    const out = emptyTick();
    await s.q.query(
      `INSERT INTO jinxed.orchestration_project_ticks (organization_id, project_id, last_tick_at)
       VALUES ($1, $2, now()) ON CONFLICT (project_id) DO UPDATE SET last_tick_at = now()`,
      [s.organizationId, s.projectId],
    );
    await this.#sweep(s, out);
    const ids = await s.q.query<{ id: string }>(
      `SELECT t.id FROM jinxed.tasks t
         LEFT JOIN jinxed.orchestration_work w ON w.request_task_id = t.id
       WHERE t.organization_id = $1 AND t.project_id = $2 AND t.orchestration_role = 'primary_orchestrator'
         AND t.state = 'VERIFYING' AND (w.next_attempt_at IS NULL OR w.next_attempt_at <= now())
         AND NOT jinxed.orchestration_request_waiting($1, $2, t.id)
       ORDER BY w.last_processed_at ASC NULLS FIRST, t.created_at, t.id
       LIMIT $3`,
      [s.organizationId, s.projectId, limit],
    );
    for (const { id } of ids.rows) {
      const r = (
        await s.q.query<TaskRow>(
          `SELECT ${TASK_COLUMNS} FROM jinxed.tasks WHERE organization_id = $1 AND project_id = $2 AND id = $3
             AND state = 'VERIFYING' FOR UPDATE SKIP LOCKED`,
          [s.organizationId, s.projectId, id],
        )
      ).rows[0];
      if (!r) continue; // another loop holds it, or it moved on
      out.requests++;
      await s.q.query('SAVEPOINT jx_orch');
      try {
        await this.#reconcile(s, r, out);
        await s.q.query('RELEASE SAVEPOINT jx_orch');
        await this.#workDone(s, r.id);
      } catch (err) {
        await s.q.query('ROLLBACK TO SAVEPOINT jx_orch');
        out.skipped++;
        const code = errCode(err);
        this.#o.logger?.warn('orchestration.item_failed', { taskId: r.id, code });
        await this.#workFailed(s, r.id, code, out);
      }
    }
    return out;
  }

  async #workDone(s: EngineScope, requestId: string): Promise<void> {
    await s.q.query(
      `INSERT INTO jinxed.orchestration_work (request_task_id, organization_id, project_id, last_processed_at)
       VALUES ($3, $1, $2, now())
       ON CONFLICT (request_task_id) DO UPDATE SET failures = 0, last_error = NULL, next_attempt_at = NULL,
         last_processed_at = now(), updated_at = now()`,
      [s.organizationId, s.projectId, requestId],
    );
  }

  async #workFailed(
    s: EngineScope,
    requestId: string,
    code: string,
    out: OrchestrationTickResult,
  ): Promise<void> {
    const failures = (
      await s.q.query<{ failures: number }>(
        `INSERT INTO jinxed.orchestration_work (request_task_id, organization_id, project_id, failures, last_error,
           last_processed_at)
         VALUES ($3, $1, $2, 1, $4, now())
         ON CONFLICT (request_task_id) DO UPDATE SET failures = jinxed.orchestration_work.failures + 1,
           last_error = $4, last_processed_at = now(), updated_at = now()
         RETURNING failures`,
        [s.organizationId, s.projectId, requestId, code],
      )
    ).rows[0]!.failures;
    const max = this.#o.maxItemFailures ?? 5;
    if (failures < max) {
      const ms = this.#o.itemBackoffMs?.(failures) ?? Math.min(5000 * 2 ** (failures - 1), 300_000);
      await s.q.query(
        `UPDATE jinxed.orchestration_work SET next_attempt_at = now() + ($2::int * interval '1 millisecond')
         WHERE request_task_id = $1`,
        [requestId, Math.max(0, Math.floor(ms))],
      );
      return;
    }
    // Give up: the request fails (audited); nothing of the failing reconciliation was committed.
    await s.q.query('SAVEPOINT jx_orch_fail');
    try {
      const r = await requireTask(s, requestId, 'update');
      if (r.state === 'VERIFYING') {
        await transition(s, r, 'FAILED', 'ORCHESTRATION_ITEM_FAILED', {
          failureKind: 'INTERNAL',
          failureDetail: `orchestration reconciliation failed ${failures} times (${code})`,
        });
      }
      await audit(s, {
        action: 'orchestration.request_failed',
        resourceId: `task:${requestId}`,
        decision: 'FAILED',
        reasonCodes: ['ORCHESTRATION_ITEM_FAILED'],
        payload: { failures, lastError: code },
      });
      await s.q.query('RELEASE SAVEPOINT jx_orch_fail');
      out.failedItems++;
    } catch (err) {
      await s.q.query('ROLLBACK TO SAVEPOINT jx_orch_fail');
      this.#o.logger?.error('orchestration.item_fail_failed', {
        taskId: requestId,
        code: errCode(err),
      });
    }
  }

  async #currentRevision(s: EngineScope): Promise<number | null> {
    const r = await s.q.query<{ rev: number | null }>(
      'SELECT jinxed.orchestration_current_revision($1, $2) AS rev',
      [s.organizationId, s.projectId],
    );
    return r.rows[0]?.rev ?? null;
  }

  /** Settles obsolete orchestration state (review WP-07 MAJOR 2 / MINOR Co task left VERIFYING). */
  async #sweep(s: EngineScope, out: OrchestrationTickResult): Promise<void> {
    const current = await this.#currentRevision(s);
    const stale = await s.q.query<PlanRow & { req_state: string }>(
      `SELECT ${PLAN_COLUMNS.replace(/(^|,\s*)/g, '$1p.')}, t.state AS req_state
       FROM jinxed.orchestration_plans p JOIN jinxed.tasks t
         ON t.organization_id = p.organization_id AND t.project_id = p.project_id AND t.id = p.request_task_id
       WHERE p.organization_id = $1 AND p.project_id = $2
         AND p.status IN ('UNDER_REVIEW', 'ESCALATED', 'APPROVED', 'NEEDS_INPUT')
         AND (t.state <> 'VERIFYING' OR p.profile_revision IS DISTINCT FROM $3::int)
       ORDER BY p.created_at LIMIT 50 FOR UPDATE OF p SKIP LOCKED`,
      [s.organizationId, s.projectId, current],
    );
    for (const plan of stale.rows) {
      await s.q.query('SAVEPOINT jx_sweep');
      try {
        const outdated = plan.req_state === 'VERIFYING';
        const reason = outdated ? 'PROFILE_REVISION_CHANGED' : 'REQUEST_SETTLED';
        await this.#setPlanStatus(s, plan, 'CANCELLED', [reason]);
        await s.q.query(
          `UPDATE jinxed.orchestration_questions SET status = 'CANCELLED', version = version + 1
           WHERE organization_id = $1 AND project_id = $2 AND plan_id = $3 AND status = 'OPEN'`,
          [s.organizationId, s.projectId, plan.id],
        );
        if (outdated) {
          const r = await requireTask(s, plan.request_task_id, 'update');
          await transition(s, r, 'FAILED', 'PROFILE_REVISION_CHANGED', {
            failureKind: 'VERIFICATION_FAILED',
            failureDetail: `plan ${plan.id} was proposed under profile revision ${plan.profile_revision}`,
          });
        }
        await audit(s, {
          action: 'orchestration.plan_cancelled',
          resourceId: `orchestration_plan:${plan.id}`,
          decision: 'RECORDED',
          reasonCodes: [reason],
          payload: { requestTaskId: plan.request_task_id, profileRevision: plan.profile_revision },
        });
        await s.q.query('RELEASE SAVEPOINT jx_sweep');
        out.cancelled++;
      } catch (err) {
        await s.q.query('ROLLBACK TO SAVEPOINT jx_sweep');
        this.#o.logger?.warn('orchestration.sweep_failed', { planId: plan.id, code: errCode(err) });
      }
    }
    const coTasks = await s.q.query<{ id: string }>(
      `SELECT c.id FROM jinxed.tasks c JOIN jinxed.orchestration_plans p
         ON p.organization_id = c.organization_id AND p.project_id = c.project_id AND p.co_task_id = c.id
       WHERE c.organization_id = $1 AND c.project_id = $2 AND c.orchestration_role = 'co_orchestrator'
         AND p.status <> 'UNDER_REVIEW' AND c.state <> ALL($3::text[])
       ORDER BY c.created_at LIMIT 50`,
      [s.organizationId, s.projectId, TERMINAL_TASK_STATES],
    );
    for (const c of coTasks.rows) {
      await s.q.query('SAVEPOINT jx_sweep');
      try {
        await this.#o.engine.cancel(s, c.id, null, 'PLAN_NO_LONGER_UNDER_REVIEW');
        await s.q.query('RELEASE SAVEPOINT jx_sweep');
        out.cancelled++;
      } catch (err) {
        await s.q.query('ROLLBACK TO SAVEPOINT jx_sweep');
        this.#o.logger?.warn('orchestration.sweep_failed', { taskId: c.id, code: errCode(err) });
      }
    }
  }

  async #reconcile(s: EngineScope, r: TaskRow, out: OrchestrationTickResult): Promise<void> {
    await this.#fault(`reconcile:${r.id}`);
    const att = (
      await s.q.query<{ id: string }>(
        `SELECT id FROM jinxed.task_attempts WHERE organization_id = $1 AND project_id = $2 AND task_id = $3
           AND status = 'SUCCEEDED' ORDER BY attempt_no DESC LIMIT 1`,
        [s.organizationId, s.projectId, r.id],
      )
    ).rows[0];
    if (!att) return; // VERIFYING without a succeeded attempt cannot happen; nothing to do
    const plan = (
      await s.q.query<PlanRow>(
        `SELECT ${PLAN_COLUMNS} FROM jinxed.orchestration_plans WHERE organization_id = $1 AND project_id = $2
           AND source_attempt_id = $3 FOR UPDATE`,
        [s.organizationId, s.projectId, att.id],
      )
    ).rows[0];
    if (!plan) {
      await this.#processProposal(s, r, att.id, out);
      return;
    }
    switch (plan.status) {
      case 'UNDER_REVIEW':
        await this.#processReview(s, r, plan, out);
        return;
      case 'APPROVED':
        // Crash recovery: an approval whose materialisation did not commit is materialised now.
        await this.#materialize(s, r, plan, out);
        return;
      case 'VETOED':
        await this.#block(s, r, plan);
        out.vetoed++;
        return;
      case 'NEEDS_INPUT':
        await this.#resumeAfterAnswers(s, r, plan, out);
        return;
      default:
        return; // ESCALATED waits for a human decision; terminal plan states have already moved the request
    }
  }

  async #rounds(s: EngineScope, requestId: string): Promise<{ total: number; rejected: number }> {
    const r = await s.q.query<{ total: number; rejected: number }>(
      `SELECT count(*)::int AS total, count(*) FILTER (WHERE status = 'REJECTED')::int AS rejected
       FROM jinxed.orchestration_plans WHERE organization_id = $1 AND project_id = $2 AND request_task_id = $3`,
      [s.organizationId, s.projectId, requestId],
    );
    return r.rows[0] ?? { total: 0, rejected: 0 };
  }

  async #primarySession(s: EngineScope, r: TaskRow): Promise<string> {
    return this.openSession(s, r.id); // idempotent: returns the request's existing session
  }

  async #processProposal(
    s: EngineScope,
    r: TaskRow,
    attemptId: string,
    out: OrchestrationTickResult,
  ): Promise<void> {
    const proposal = ((r.result as { output?: { proposal?: unknown } } | null)?.output ?? {})
      .proposal;
    const digest = proposalDigest(proposal);
    const rounds = await this.#rounds(s, r.id);
    const round = rounds.total + 1;
    const primarySession = await this.#primarySession(s, r);
    const base = {
      round,
      attemptId,
      primaryInstance: r.agent_instance_id!,
      primarySession,
      profileRevision: r.profile_revision!,
      digest,
    };
    if (round > (this.#o.maxRounds ?? 3)) {
      await this.#reject(
        s,
        r,
        { ...base, kind: 'invalid', plan: null, hash: null },
        ['PLANNING_ROUNDS_EXHAUSTED'],
        true,
      );
      out.rejected++;
      return;
    }
    const parsed = parseProposal(proposal);
    if (parsed.kind === 'invalid') {
      await this.#reject(
        s,
        r,
        { ...base, kind: 'invalid', plan: null, hash: null },
        parsed.reasons,
        false,
      );
      out.rejected++;
      return;
    }
    if (parsed.kind === 'questions') {
      const planId = randomUUID();
      await this.#insertPlan(s, r, {
        ...base,
        id: planId,
        kind: 'questions',
        status: 'NEEDS_INPUT',
        reasons: [],
      });
      for (const q of parsed.questions) {
        await s.q.query(
          `INSERT INTO jinxed.orchestration_questions (organization_id, project_id, plan_id, request_task_id, key, text)
           VALUES ($1, $2, $3, $4, $5, $6)`,
          [s.organizationId, s.projectId, planId, r.id, q.key, q.text],
        );
      }
      await audit(s, {
        action: 'orchestration.questions_asked',
        resourceId: `orchestration_plan:${planId}`,
        decision: 'RECORDED',
        payload: { requestTaskId: r.id, keys: parsed.questions.map((q) => q.key) },
      });
      out.questions++;
      return;
    }
    // Plan: deterministic rules, policy, allocation.
    const v = await this.validateForRequest(s, r, parsed.plan);
    if (!v.ok) {
      await this.#reject(
        s,
        r,
        { ...base, kind: 'plan', plan: parsed.plan, hash: v.hash },
        v.reasons,
        v.reasons.includes('PROFILE_REVISION_CHANGED'), // re-planning cannot help: the request is bound to it
      );
      out.rejected++;
      return;
    }
    // Co review: a blind (B_BLIND on the request) root task for the project's ACTIVE Co instance of the same profile
    // revision — the DB refuses its lease to any worker principal that ran the planning attempt (0014) and binds the
    // verdict to this plan id + hash (0016).
    const inst = await this.ensureInstances(s);
    if (inst.co.profileRevision !== r.profile_revision) {
      await this.#reject(
        s,
        r,
        { ...base, kind: 'plan', plan: parsed.plan, hash: v.hash },
        ['PROFILE_REVISION_CHANGED'],
        true,
      );
      out.rejected++;
      return;
    }
    const planId = randomUUID();
    const coTask = await this.#o.engine.createTask(s, {
      title: `Co-Orchestrator review of plan ${planId}`,
      kind: 'general',
      input: {
        goal: `Review the plan proposal ${planId} (round ${round}) of request task ${r.id}`,
        details: JSON.stringify({ planId, planHash: v.hash, plan: parsed.plan }),
      },
      acceptanceCriteria: [CO_REVIEW_CRITERION],
      budget: this.#o.coReviewBudget ?? { tokens: 2000, costMicros: 0 },
      origin: 'scheduler',
      classification: r.classification as OrchestrationRequestInput['classification'] & string,
      zone: 'B_BLIND',
      verificationSubjectId: r.id,
      orchestration: {
        role: 'co_orchestrator',
        agentInstanceId: inst.co.instanceId,
        profileRevision: inst.co.profileRevision,
      },
    });
    const coSession = await this.openSession(s, coTask.id);
    await this.#insertPlan(s, r, {
      ...base,
      id: planId,
      kind: 'plan',
      status: 'UNDER_REVIEW',
      reasons: [],
      plan: parsed.plan,
      hash: v.hash,
      co: { taskId: coTask.id, instanceId: inst.co.instanceId, sessionId: coSession },
    });
    await audit(s, {
      action: 'orchestration.plan_submit_review',
      resourceId: `orchestration_plan:${planId}`,
      decision: 'SUCCEEDED',
      payload: {
        requestTaskId: r.id,
        planHash: v.hash,
        coTaskId: coTask.id,
        steps: parsed.plan.steps.length,
      },
    });
    out.underReview++;
  }

  /**
   * Rule + policy + allocation check of a plan against the request task (also used by the API's read model).
   * Reason codes only; nothing from the plan is executed.
   */
  async validateForRequest(
    s: EngineScope,
    r: TaskRow,
    plan: Parameters<typeof validatePlan>[0],
  ): Promise<
    | { ok: true; hash: string; order: PlanStep[] }
    | { ok: false; hash: string | null; reasons: string[] }
  > {
    const root = await loadRootBudget(s.q, s.organizationId, s.projectId);
    const own = await loadBudget(s.q, s.organizationId, s.projectId, r.budget_id);
    if (!root || !own) return { ok: false, hash: null, reasons: ['BUDGET_UNAVAILABLE'] };
    const existing = await s.q.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM jinxed.delegations WHERE organization_id = $1 AND project_id = $2
         AND root_task_id = $3`,
      [s.organizationId, s.projectId, r.root_task_id],
    );
    // Always the CURRENT valid profile revision (review WP-07 MAJOR 2): a plan of an older revision is refused.
    const current = await this.#currentRevision(s);
    if (current === null) return { ok: false, hash: null, reasons: ['PROFILE_UNAVAILABLE'] };
    if (current !== r.profile_revision) {
      return { ok: false, hash: null, reasons: ['PROFILE_REVISION_CHANGED'] };
    }
    const profile = await this.#profile(s, current);
    if (!profile) return { ok: false, hash: null, reasons: ['PROFILE_UNAVAILABLE'] };
    const localIds = await this.#localIds(s, resourceUuids(plan));
    const policyState = await loadProjectPolicyState(s.q, s.organizationId, s.projectId).catch(
      () => null,
    );
    const primaryPrincipal = await this.#instancePrincipal(s, r.agent_instance_id!);
    const now = this.#o.now?.() ?? new Date();
    const check = (step: PlanStep, a: PlanToolAction): PolicyVerdict => {
      if (!primaryPrincipal) return 'DENY';
      const req: ActionRequest = {
        principalId: primaryPrincipal,
        organizationId: s.organizationId,
        projectId: s.projectId,
        taskId: null,
        attemptId: null,
        action: a.action,
        resourceId: a.resourceId,
        payloadHash: payloadDigest({ step: step.key, action: a }),
        // effective values from validatePlan: never below the request's (review WP-07 MAJOR 1)
        riskClass:
          a.riskClass ?? step.riskClass ?? (r.risk_class as PlanToolAction['riskClass'] & string),
        classification:
          a.classification ??
          step.classification ??
          (r.classification as PlanStep['classification'] & string),
        idempotencyKey: `plan-check:${step.key}`,
      };
      const ctx = buildPolicyContext(
        {
          organizationId: s.organizationId,
          projectId: s.projectId,
          principal: { id: primaryPrincipal, kind: 'agent', projectRoles: [] },
        },
        policyState,
        now,
        { budget: 'within', lease: 'missing', capabilities: step.requestedCapabilities ?? [] },
      );
      return evaluate(req, ctx).decision.effect;
    };
    const v = validatePlan(
      plan,
      {
        requestDepth: r.depth,
        maxDelegationDepth: root.quotas.maxDelegationDepth,
        maxSubtasks: root.quotas.maxSubtasks,
        existingDelegations: existing.rows[0]?.n ?? 0,
        maxPlanSteps: profile.config.allocation?.maxPlanSteps,
        remainingBudget: own.remaining,
        requestCapabilities: r.requested_capabilities,
        projectId: s.projectId,
        organizationId: s.organizationId,
        localIds,
        baseClassification: r.classification as PlanStep['classification'] & string,
        baseRiskClass: r.risk_class as PlanStep['riskClass'] & string,
      },
      check,
    );
    if (!v.ok) return { ok: false, hash: v.hash, reasons: v.reasons };
    const alloc = allocateSteps(v.order, await this.#allocationContext(s, profile));
    if (!alloc.ok) return { ok: false, hash: v.hash, reasons: alloc.reasons };
    return { ok: true, hash: v.hash, order: v.order };
  }

  /** UUIDs (from plan resource ids) that name an entity of THIS project (RLS + explicit project filter). */
  async #localIds(s: EngineScope, ids: string[]): Promise<Set<string>> {
    if (ids.length === 0) return new Set();
    const r = await s.q.query<{ id: string }>(
      `SELECT id::text AS id FROM (
         SELECT id FROM jinxed.tasks WHERE organization_id = $1 AND project_id = $2 AND id = ANY($3::uuid[])
         UNION ALL SELECT id FROM jinxed.task_attempts WHERE organization_id = $1 AND project_id = $2 AND id = ANY($3::uuid[])
         UNION ALL SELECT id FROM jinxed.artifacts WHERE organization_id = $1 AND project_id = $2 AND id = ANY($3::uuid[])
         UNION ALL SELECT id FROM jinxed.artifact_versions WHERE organization_id = $1 AND project_id = $2 AND id = ANY($3::uuid[])
         UNION ALL SELECT id FROM jinxed.contexts WHERE organization_id = $1 AND project_id = $2 AND id = ANY($3::uuid[])
         UNION ALL SELECT id FROM jinxed.orchestration_plans WHERE organization_id = $1 AND project_id = $2 AND id = ANY($3::uuid[])
       ) x`,
      [s.organizationId, s.projectId, ids],
    );
    return new Set(r.rows.map((x) => x.id.toLowerCase()));
  }

  async #profile(
    s: EngineScope,
    revision: number,
  ): Promise<{ kind: string; config: OrchestrationConfig } | null> {
    const r = await s.q.query<{ kind: string; config: OrchestrationConfig }>(
      `SELECT kind, config FROM jinxed.orchestration_profiles WHERE organization_id = $1 AND project_id = $2
         AND revision = $3 AND valid`,
      [s.organizationId, s.projectId, revision],
    );
    return r.rows[0] ?? null;
  }

  async #instancePrincipal(s: EngineScope, instanceId: string): Promise<string | null> {
    const r = await s.q.query<{ principal_id: string }>(
      `SELECT principal_id FROM jinxed.agent_instances WHERE organization_id = $1 AND project_id = $2 AND id = $3`,
      [s.organizationId, s.projectId, instanceId],
    );
    return r.rows[0]?.principal_id ?? null;
  }

  async #allocationContext(
    s: EngineScope,
    profile: { kind: string; config: OrchestrationConfig },
  ): Promise<AllocationContext> {
    const assignments = (
      await s.q.query<AssignmentRow>(
        `SELECT DISTINCT ON (role) role, mode, agent_definition_ref FROM jinxed.agent_assignments
         WHERE organization_id = $1 AND project_id = $2 AND status = 'ACTIVE'
         ORDER BY role, created_at DESC, id DESC`,
        [s.organizationId, s.projectId],
      )
    ).rows;
    const definitions = (
      await s.q.query<AgentDefinitionRow>(
        `SELECT id, ref, harness, model_family, capabilities, capability_status, trust_level, regions, max_instances
         FROM jinxed.agent_definitions WHERE organization_id = $1 AND status = 'ACTIVE' ORDER BY ref`,
        [s.organizationId],
      )
    ).rows;
    const usageRows = (
      await s.q.query<{
        o_definition_id: string;
        o_active_instances: number;
        o_bound_elsewhere: boolean;
        o_dedicated_elsewhere: boolean;
      }>('SELECT * FROM jinxed.agent_definition_usage($1, $2)', [s.organizationId, s.projectId])
    ).rows;
    const existingRows = (
      await s.q.query<{ role: string; agent_definition_id: string }>(
        `SELECT role, agent_definition_id FROM jinxed.agent_instances WHERE organization_id = $1 AND project_id = $2
           AND status = 'ACTIVE' AND agent_definition_id IS NOT NULL`,
        [s.organizationId, s.projectId],
      )
    ).rows;
    const existing = new Map<string, Set<string>>();
    for (const e of existingRows) {
      if (!existing.has(e.role)) existing.set(e.role, new Set());
      existing.get(e.role)!.add(e.agent_definition_id);
    }
    const proj = await s.q.query<{ allow_operator_attested: boolean }>(
      `SELECT allow_operator_attested FROM jinxed.projects WHERE organization_id = $1 AND id = $2`,
      [s.organizationId, s.projectId],
    );
    return {
      assignments,
      definitions,
      usage: new Map(
        usageRows.map((u) => [
          u.o_definition_id,
          {
            activeInstances: u.o_active_instances,
            boundElsewhere: u.o_bound_elsewhere,
            dedicatedElsewhere: u.o_dedicated_elsewhere,
          },
        ]),
      ),
      existing,
      policy: profile.config.allocation ?? {},
      independentReviewers: requiresIndependentCo(profile.config, profile.kind),
      primaryModelFamily: profile.config.primary?.modelFamily ?? '',
      allowOperatorAttested: proj.rows[0]?.allow_operator_attested ?? false,
    };
  }

  async #insertPlan(
    s: EngineScope,
    r: TaskRow,
    p: {
      id: string;
      round: number;
      attemptId: string;
      primaryInstance: string;
      primarySession: string;
      profileRevision: number;
      digest: string;
      kind: 'plan' | 'questions' | 'invalid';
      status: 'REJECTED' | 'NEEDS_INPUT' | 'UNDER_REVIEW';
      reasons: string[];
      plan?: unknown;
      hash?: string | null;
      co?: { taskId: string; instanceId: string; sessionId: string };
    },
  ): Promise<void> {
    await s.q.query(
      `INSERT INTO jinxed.orchestration_plans (id, organization_id, project_id, request_task_id, round, source_attempt_id,
         primary_instance_id, primary_session_id, profile_revision, kind, status, plan, plan_hash, proposal_digest,
         reason_codes, co_task_id, co_instance_id, co_session_id, created_by)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19)`,
      [
        p.id,
        s.organizationId,
        s.projectId,
        r.id,
        p.round,
        p.attemptId,
        p.primaryInstance,
        p.primarySession,
        p.profileRevision,
        p.kind,
        p.status,
        p.kind === 'plan' && p.plan ? JSON.stringify(p.plan) : null,
        p.kind === 'plan' ? (p.hash ?? null) : null,
        p.digest,
        p.reasons.slice(0, 50),
        p.co?.taskId ?? null,
        p.co?.instanceId ?? null,
        p.co?.sessionId ?? null,
        s.actorId,
      ],
    );
  }

  /** Rejected proposal: recorded with reason codes; the request goes back for rework or fails after the limit. */
  async #reject(
    s: EngineScope,
    r: TaskRow,
    p: {
      round: number;
      attemptId: string;
      primaryInstance: string;
      primarySession: string;
      profileRevision: number;
      digest: string;
      kind: 'plan' | 'invalid';
      plan: unknown;
      hash: string | null;
    },
    reasons: string[],
    final: boolean,
  ): Promise<void> {
    const id = randomUUID();
    const kind = p.kind === 'plan' && p.plan && p.hash ? 'plan' : 'invalid';
    await this.#insertPlan(s, r, { ...p, id, kind, status: 'REJECTED', reasons });
    await audit(s, {
      action: 'orchestration.plan_rejected',
      resourceId: `orchestration_plan:${id}`,
      decision: 'DENY',
      reasonCodes: reasons,
      payload: { requestTaskId: r.id, round: p.round, proposalDigest: p.digest },
    });
    const { rejected } = await this.#rounds(s, r.id);
    const changes = await transition(s, r, 'CHANGES_REQUESTED', 'PLAN_REJECTED');
    if (final || rejected >= (this.#o.maxRejections ?? 2)) {
      await transition(s, changes, 'FAILED', 'PLAN_REJECTIONS_EXHAUSTED', {
        failureKind: 'VERIFICATION_FAILED',
        failureDetail: reasons.join(',').slice(0, 500),
      });
    } else {
      await transition(s, changes, 'READY', 'PLAN_REWORK_REQUESTED');
    }
  }

  async #processReview(
    s: EngineScope,
    r: TaskRow,
    plan: PlanRow,
    out: OrchestrationTickResult,
  ): Promise<void> {
    const co = await requireTask(s, plan.co_task_id!, 'update');
    if (['FAILED', 'TIMED_OUT', 'CANCELLED'].includes(co.state)) {
      await this.#escalate(s, plan, ['CO_REVIEW_FAILED']);
      out.escalated++;
      return;
    }
    if (co.state !== 'VERIFYING') return; // review still running
    const coAttempt = (
      await s.q.query<{ id: string }>(
        `SELECT id FROM jinxed.task_attempts WHERE organization_id = $1 AND project_id = $2 AND task_id = $3
           AND status = 'SUCCEEDED' ORDER BY attempt_no DESC LIMIT 1`,
        [s.organizationId, s.projectId, co.id],
      )
    ).rows[0];
    const verdict = ((co.result as { output?: { proposal?: unknown } } | null)?.output ?? {})
      .proposal;
    let problem: string | null = null;
    if (!coAttempt) problem = 'CO_VERDICT_MISSING';
    else if (!isValid(CoReviewVerdict, verdict)) problem = 'CO_VERDICT_INVALID';
    else if (verdict.planId !== plan.id) problem = 'CO_VERDICT_PLAN_MISMATCH';
    else if (verdict.planHash !== plan.plan_hash) problem = 'CO_VERDICT_HASH_MISMATCH';
    if (problem || !isValid(CoReviewVerdict, verdict) || !coAttempt) {
      // An unusable or forged verdict never approves anything: the co task fails and a human decides.
      await audit(s, {
        action: 'orchestration.co_verdict_rejected',
        resourceId: `orchestration_plan:${plan.id}`,
        decision: 'DENY',
        reasonCodes: [problem ?? 'CO_VERDICT_INVALID'],
        payload: { coTaskId: co.id, verdictDigest: payloadDigest(verdict ?? null) },
      });
      await transition(s, co, 'FAILED', 'CO_VERDICT_REJECTED', {
        failureKind: 'VERIFICATION_FAILED',
        failureDetail: problem ?? 'CO_VERDICT_INVALID',
      });
      await this.#escalate(s, plan, [problem ?? 'CO_VERDICT_INVALID']);
      out.escalated++;
      return;
    }
    const coSession = plan.co_session_id!;
    // DB-bound verdict (trigger plan_reviews_bind: plan UNDER_REVIEW, hash, co task/instance/session, succeeded
    // attempt of a principal that never held a planning attempt of the request).
    await s.q.query(
      `INSERT INTO jinxed.plan_reviews (organization_id, project_id, plan_id, plan_hash, co_task_id, co_attempt_id,
         reviewer_instance_id, reviewer_session_id, decision, reason_codes, created_by)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)`,
      [
        s.organizationId,
        s.projectId,
        plan.id,
        verdict.planHash,
        co.id,
        coAttempt.id,
        co.agent_instance_id,
        coSession,
        verdict.decision,
        verdict.reasonCodes,
        s.actorId,
      ],
    );
    const accepted = await transition(s, co, 'ACCEPTED', 'CO_VERDICT_RECORDED');
    await transition(s, accepted, 'COMPLETED', 'COMPLETED');
    if (verdict.decision === 'ESCALATE') {
      await this.#escalate(s, plan, ['CO_ESCALATED', ...verdict.reasonCodes]);
      out.escalated++;
      return;
    }
    const status = verdict.decision === 'APPROVE' ? 'APPROVED' : 'VETOED';
    const next = await this.#setPlanStatus(s, plan, status, [
      verdict.decision === 'APPROVE' ? 'CO_APPROVED' : 'CO_VETO',
      ...verdict.reasonCodes,
    ]);
    await audit(s, {
      action:
        verdict.decision === 'APPROVE'
          ? 'orchestration.plan_approved'
          : 'orchestration.plan_vetoed',
      resourceId: `orchestration_plan:${plan.id}`,
      decision: verdict.decision === 'APPROVE' ? 'SUCCEEDED' : 'DENY',
      reasonCodes: verdict.reasonCodes,
      payload: { coTaskId: co.id, planHash: plan.plan_hash },
    });
    if (status === 'APPROVED') {
      out.approved++;
      await this.#materialize(s, r, next, out);
    } else {
      await this.#block(s, r, next);
      out.vetoed++;
    }
  }

  async #setPlanStatus(
    s: EngineScope,
    plan: PlanRow,
    status: string,
    reasons: string[],
  ): Promise<PlanRow> {
    const r = await s.q.query<PlanRow>(
      `UPDATE jinxed.orchestration_plans SET status = $4, version = version + 1,
         reason_codes = (reason_codes || $5::text[])[1:50]
       WHERE organization_id = $1 AND project_id = $2 AND id = $3 AND version = $6
       RETURNING ${PLAN_COLUMNS}`,
      [s.organizationId, s.projectId, plan.id, status, reasons, plan.version],
    );
    if (!r.rows[0]) throw new JinxedError('CONFLICT', 'stale plan version');
    return r.rows[0];
  }

  async #escalate(s: EngineScope, plan: PlanRow, reasons: string[]): Promise<void> {
    await this.#setPlanStatus(s, plan, 'ESCALATED', reasons);
    await audit(s, {
      action: 'orchestration.plan_escalated',
      resourceId: `orchestration_plan:${plan.id}`,
      decision: 'RECORDED',
      reasonCodes: reasons.filter((x) => /^[A-Z][A-Z0-9_]{1,63}$/.test(x)).slice(0, 10),
    });
  }

  /** Co veto (or a human rejection of an escalation): the Primary cannot override it — the request is BLOCKED. */
  async #block(s: EngineScope, r: TaskRow, plan: PlanRow): Promise<void> {
    await transition(
      s,
      r,
      'BLOCKED',
      plan.reason_codes.includes('HUMAN_REJECTED') ? 'PLAN_REJECTED_BY_HUMAN' : 'CO_VETO',
      {
        failureKind: 'POLICY_DENIED',
        failureDetail: `plan ${plan.id} vetoed`,
      },
    );
  }

  /**
   * APPROVED plan → tasks, through the task engine only (delegation quotas, capability inheritance, budget
   * reservation from the request's budget, DB guards). One transaction: either every step exists or none (a crash
   * leaves the plan APPROVED and the next tick materialises it again).
   */
  async #materialize(
    s: EngineScope,
    r: TaskRow,
    plan: PlanRow,
    out: OrchestrationTickResult,
  ): Promise<void> {
    const parsed = parseProposal(plan.plan);
    if (parsed.kind !== 'plan') throw new JinxedError('CONFLICT', 'stored plan is not a plan');
    // Re-check against the CURRENT state (budget/quotas/policy/allocation may have changed since the review).
    const v = await this.validateForRequest(s, r, parsed.plan);
    if (!v.ok || v.hash !== plan.plan_hash) {
      await this.#setPlanStatus(s, plan, 'CANCELLED', [
        'REVALIDATION_FAILED',
        ...(v.ok ? [] : v.reasons),
      ]);
      const changes = await transition(s, r, 'CHANGES_REQUESTED', 'PLAN_REVALIDATION_FAILED');
      await transition(s, changes, 'FAILED', 'PLAN_REVALIDATION_FAILED', {
        failureKind: 'VERIFICATION_FAILED',
        failureDetail: v.ok ? 'PLAN_HASH_MISMATCH' : v.reasons.join(','),
      });
      return;
    }
    const profile = (await this.#profile(s, r.profile_revision!))!;
    const alloc = allocateSteps(v.order, await this.#allocationContext(s, profile));
    if (!alloc.ok) throw new JinxedError('CONFLICT', 'allocation changed');
    const byStep = new Map(alloc.allocations.map((a) => [a.stepKey, a]));
    const taskOf = new Map<string, string>();
    let i = 0;
    for (const step of v.order) {
      const a = byStep.get(step.key)!;
      const instance = (
        await s.q.query<{ id: string }>(
          'SELECT jinxed.agent_instance_allocate($1, $2, $3, $4, $5, $6) AS id',
          [s.organizationId, s.projectId, a.role, a.definitionId, a.mode, r.profile_revision],
        )
      ).rows[0]!.id;
      const parentId = step.parent !== undefined ? taskOf.get(step.parent)! : r.id;
      const child = await this.#o.engine.delegate(s, parentId, {
        title: step.title,
        kind: step.kind,
        input: {
          goal: step.goal,
          ...(step.details !== undefined ? { details: step.details } : {}),
        },
        acceptanceCriteria: step.acceptanceCriteria,
        requestedCapabilities: step.requestedCapabilities ?? [],
        budget: step.budget,
        dependencyIds: (step.dependsOn ?? []).map((d) => taskOf.get(d)!),
        origin: 'scheduler',
        ...(step.required !== undefined ? { required: step.required } : {}),
        ...(step.priority !== undefined ? { priority: step.priority } : {}),
        // effective (floored) values — never below the request's / parent step's
        ...(step.riskClass !== undefined ? { riskClass: step.riskClass } : {}),
        ...(step.classification !== undefined ? { classification: step.classification } : {}),
        ...(step.timeoutSeconds !== undefined ? { timeoutSeconds: step.timeoutSeconds } : {}),
        orchestration: {
          role: step.role,
          agentInstanceId: instance,
          planId: plan.id,
          planStep: step.key,
          profileRevision: r.profile_revision!,
        },
      });
      taskOf.set(step.key, child.id);
      await this.#fault(`materialize:step:${++i}`);
    }
    await this.#setPlanStatus(s, plan, 'MATERIALIZED', []);
    const cur = await requireTask(s, r.id, 'update');
    await transition(s, cur, 'ACCEPTED', 'PLAN_MATERIALIZED');
    await audit(s, {
      action: 'orchestration.plan_materialized',
      resourceId: `orchestration_plan:${plan.id}`,
      decision: 'SUCCEEDED',
      payload: { requestTaskId: r.id, tasks: Object.fromEntries(taskOf) },
    });
    out.materialized++;
  }

  async #resumeAfterAnswers(
    s: EngineScope,
    r: TaskRow,
    plan: PlanRow,
    out: OrchestrationTickResult,
  ): Promise<void> {
    const open = await s.q.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM jinxed.orchestration_questions WHERE organization_id = $1 AND project_id = $2
         AND plan_id = $3 AND status = 'OPEN'`,
      [s.organizationId, s.projectId, plan.id],
    );
    if ((open.rows[0]?.n ?? 0) > 0) return;
    await this.#setPlanStatus(s, plan, 'ANSWERED', []);
    const changes = await transition(s, r, 'CHANGES_REQUESTED', 'QUESTIONS_ANSWERED');
    await transition(s, changes, 'READY', 'PLAN_REWORK_REQUESTED');
    out.resumed++;
  }
}

export { ORCHESTRATOR_ROLES };
