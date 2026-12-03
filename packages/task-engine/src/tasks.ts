import { createHash } from 'node:crypto';
import { JinxedError, type TaskState } from '@jinxed/contracts';
import type { FailureKind } from '@jinxed/domain';
import { canonicalJson } from '@jinxed/audit';
import type { Queryable } from '@jinxed/persistence';
import { audit, emitEvent, type EngineScope } from './events';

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
}

export const TASK_COLUMNS = `id, organization_id, project_id, parent_task_id, root_task_id, depth, origin, title, kind,
  input, input_version, input_hash, acceptance_criteria, requested_capabilities, priority, risk_class, classification,
  verification_profile, budget_id, required, state, failure_kind, failure_detail, attempt_count, max_retries,
  lease_epoch, next_eligible_at, timeout_seconds, deadline_at, result, result_refs, version, created_by, created_at,
  updated_at`;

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
}

/**
 * The ONLY way the engine changes a task's state: compare-and-set on (state, version) — 0 rows → CONFLICT — then the
 * transition history row, the `task.state_changed` event (outbox + SSE feed) and the audit entry, all in the same
 * transaction. The DB trigger re-checks the edge against jinxed.task_state_transitions.
 */
export async function transition(
  s: EngineScope,
  task: TaskRow,
  to: TaskState,
  reason: string,
  extra: TransitionExtra = {},
): Promise<TaskRow> {
  const sets = ['state = $5', 'version = version + 1'];
  const params: unknown[] = [s.organizationId, s.projectId, task.id, task.version, to, task.state];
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
  await recordTransition(s, next, task.state, reason);
  return next;
}

export async function recordTransition(
  s: EngineScope,
  task: TaskRow,
  from: TaskState | null,
  reason: string,
): Promise<void> {
  await s.q.query(
    `INSERT INTO jinxed.task_transitions (organization_id, project_id, task_id, from_state, to_state, task_version,
       reason, actor_id, correlation_id)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
    [
      s.organizationId,
      s.projectId,
      task.id,
      from,
      task.state,
      task.version,
      reason,
      s.actorId,
      s.correlationId && /^[0-9a-f-]{36}$/i.test(s.correlationId) ? s.correlationId : null,
    ],
  );
  await emitEvent(s, {
    stream: 'task',
    type: 'task.state_changed',
    aggregateId: task.id,
    aggregateVersion: task.version,
    payload: {
      taskId: task.id,
      parentTaskId: task.parent_task_id,
      from,
      to: task.state,
      reason,
      failureKind: task.failure_kind,
      attempt: task.attempt_count,
    },
  });
  await audit(s, {
    action: 'task.state_changed',
    resourceId: `task:${task.id}`,
    resourceVersion: task.version,
    decision: 'SUCCEEDED',
    reasonCodes: [reason],
  });
}
