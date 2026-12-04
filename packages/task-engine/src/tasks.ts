import { createHash } from 'node:crypto';
import { JinxedError, type TaskState } from '@jinxed/contracts';
import type { FailureKind } from '@jinxed/domain';
import { canonicalJson } from '@jinxed/audit';
import type { Queryable } from '@jinxed/persistence';
import { audit, bindCorrelation, type EngineScope } from './events';

export interface TaskRow {
  id: string;
  organization_id: string;
  project_id: string;
  parent_task_id: string | null;
  root_task_id: string;
  depth: number;
  origin: string;
  title: string;
  kind: 'general' | 'software';
  input: Record<string, unknown>;
  input_version: number;
  input_hash: string;
  acceptance_criteria: string[];
  requested_capabilities: string[];
  priority: number;
  risk_class: string;
  classification: string;
  verification_profile: string | null;
  budget_id: string;
  required: boolean;
  state: TaskState;
  failure_kind: FailureKind | null;
  failure_detail: string | null;
  attempt_count: number;
  max_retries: number;
  lease_epoch: string;
  next_eligible_at: Date;
  timeout_seconds: number;
  deadline_at: Date;
  result: Record<string, unknown> | null;
  result_refs: string[];
  version: number;
  created_by: string;
  created_at: Date;
  updated_at: Date;
  /** WP-05 (0014): verification zone, blind-verification subject and minimum worker sandbox tier (immutable). */
  zone: 'A_EXECUTION' | 'B_BLIND' | 'C_ADVERSARIAL' | 'D_ARBITRATION';
  verification_subject_id: string | null;
  min_sandbox_tier: string;
  /** WP-07 (0016): orchestration routing (immutable; DB-guarded). */
  orchestration_role: string | null;
  agent_instance_id: string | null;
  plan_id: string | null;
  plan_step: string | null;
  profile_revision: number | null;
  /** WP-08 (0021): verification task binding (system-created B/C/D tasks of one run; immutable). */
  verification_run_id: string | null;
  verification_role: 'blind_reviewer' | 'adversarial_reviewer' | 'arbiter' | null;
}

export const TASK_COLUMNS = `id, organization_id, project_id, parent_task_id, root_task_id, depth, origin, title, kind,
  input, input_version, input_hash, acceptance_criteria, requested_capabilities, priority, risk_class, classification,
  verification_profile, budget_id, required, state, failure_kind, failure_detail, attempt_count, max_retries,
  lease_epoch, next_eligible_at, timeout_seconds, deadline_at, result, result_refs, version, created_by, created_at,
  updated_at, zone, verification_subject_id, min_sandbox_tier, orchestration_role, agent_instance_id, plan_id, plan_step,
  profile_revision, verification_run_id, verification_role`;

export async function loadTask(
  q: Queryable,
  organizationId: string,
  projectId: string,
  taskId: string,
  lock: 'none' | 'share' | 'update' = 'none',
): Promise<TaskRow | null> {
  const suffix = lock === 'update' ? 'FOR UPDATE' : lock === 'share' ? 'FOR SHARE' : '';
  const r = await q.query<TaskRow>(
    `SELECT ${TASK_COLUMNS} FROM jinxed.tasks WHERE organization_id = $1 AND project_id = $2 AND id = $3 ${suffix}`,
    [organizationId, projectId, taskId],
  );
  return r.rows[0] ?? null;
}

export async function requireTask(
  s: EngineScope,
  taskId: string,
  lock: 'none' | 'share' | 'update' = 'none',
): Promise<TaskRow> {
  const t = await loadTask(s.q, s.organizationId, s.projectId, taskId, lock);
  if (!t) throw new JinxedError('NOT_FOUND', 'not found');
  return t;
}

export const inputHash = (input: unknown) =>
  createHash('sha256').update(canonicalJson(input)).digest('hex');

export interface TransitionExtra {
  failureKind?: FailureKind | null;
  failureDetail?: string | null;
  attemptCountIncrement?: boolean;
  bumpEpoch?: boolean;
  nextEligibleAt?: Date;
  result?: Record<string, unknown> | null;
  /** Retry only: the fresh budget that replaces a closed one (DB-guarded, migration 0012). */
  budgetId?: string;
}

const SETTLED: readonly TaskState[] = ['COMPLETED', 'CANCELLED', 'FAILED', 'TIMED_OUT'];

/**
 * The ONLY way the engine changes a task's state: compare-and-set on (state, version) — 0 rows → CONFLICT. The
 * reason travels in `transition_reason`; the history row and the `task.state_changed` event (outbox + SSE feed) are
 * written by the DB trigger from the actual change (migration 0012), the audit entry here — all in the same
 * transaction. The DB guard re-checks the edge and WHO may make it (engine/system, valid lease holder, task writer).
 * Entering a settled state settles the subtree (BLOCKER 1): non-terminal descendants are cancelled and fenced, the
 * budgets close bottom-up and the parent's funding reservation is charged with what was actually consumed.
 */
export async function transition(
  s: EngineScope,
  task: TaskRow,
  to: TaskState,
  reason: string,
  extra: TransitionExtra = {},
): Promise<TaskRow> {
  await bindCorrelation(s);
  const sets = ['state = $5', 'version = version + 1', 'transition_reason = $7'];
  const params: unknown[] = [
    s.organizationId,
    s.projectId,
    task.id,
    task.version,
    to,
    task.state,
    reason,
  ];
  const add = (sql: string, v: unknown) => {
    params.push(v);
    sets.push(`${sql} = $${params.length}`);
  };
  if (extra.failureKind !== undefined) add('failure_kind', extra.failureKind);
  if (extra.failureDetail !== undefined)
    add('failure_detail', extra.failureDetail?.slice(0, 500) ?? null);
  if (extra.nextEligibleAt !== undefined) add('next_eligible_at', extra.nextEligibleAt);
  if (extra.result !== undefined)
    add('result', extra.result === null ? null : JSON.stringify(extra.result));
  if (extra.budgetId !== undefined) add('budget_id', extra.budgetId);
  if (extra.attemptCountIncrement) sets.push('attempt_count = attempt_count + 1');
  if (extra.bumpEpoch) sets.push('lease_epoch = lease_epoch + 1');
  const r = await s.q.query<TaskRow>(
    `UPDATE jinxed.tasks SET ${sets.join(', ')}
     WHERE organization_id = $1 AND project_id = $2 AND id = $3 AND version = $4 AND state = $6
     RETURNING ${TASK_COLUMNS}`,
    params,
  );
  const next = r.rows[0];
  if (!next) {
    throw new JinxedError('CONFLICT', 'task changed concurrently', {
      reason: 'STALE_TASK_VERSION',
    });
  }
  await auditTransition(s, next, reason);
  if (SETTLED.includes(to)) await settleTask(s, next.id);
  return next;
}

/** Settles a task in a settled state (idempotent; definer function jinxed.task_settle, migration 0012). */
export async function settleTask(s: EngineScope, taskId: string): Promise<number> {
  const r = await s.q.query<{ n: number }>('SELECT jinxed.task_settle($1, $2, $3) AS n', [
    s.organizationId,
    s.projectId,
    taskId,
  ]);
  return r.rows[0]?.n ?? 0;
}

export async function auditTransition(
  s: EngineScope,
  task: TaskRow,
  reason: string,
): Promise<void> {
  await audit(s, {
    action: 'task.state_changed',
    resourceId: `task:${task.id}`,
    resourceVersion: task.version,
    decision: 'SUCCEEDED',
    reasonCodes: [reason],
  });
}
