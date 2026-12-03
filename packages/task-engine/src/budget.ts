import { randomUUID } from 'node:crypto';
import { JinxedError } from '@jinxed/contracts';
import { TASK_DEFAULTS } from '@jinxed/domain';
import type { Queryable } from '@jinxed/persistence';
import { audit, emitEvent, type EngineScope } from './events';

/**
 * Budgets (spec §7.2, §14). Accounting is DB-owned (migration 0011): the runtime only inserts reservations and
 * settles them; a SECURITY DEFINER trigger applies the deltas with a guarded UPDATE under the budget row lock and the
 * table CHECKs make `reserved + consumed <= limit` hold for every committed row — concurrent reservations can never
 * overspend. Unknown usage is charged conservatively (the full reservation); nothing is ever invented.
 */
export interface BudgetAmounts {
  tokens: number;
  costMicros: number;
}

export interface BudgetQuotas {
  maxDelegationDepth: number;
  maxSubtasks: number;
  maxParallel: number;
  maxRetries: number;
  maxRuntimeSeconds: number;
}

export interface BudgetView {
  id: string;
  parentBudgetId: string | null;
  limit: BudgetAmounts;
  reserved: BudgetAmounts;
  consumed: BudgetAmounts;
  remaining: BudgetAmounts;
  status: 'OPEN' | 'EXHAUSTED' | 'CLOSED';
  quotas: BudgetQuotas;
  version: number;
  updatedAt: string;
}

export interface BudgetRow {
  id: string;
  parent_budget_id: string | null;
  limit_tokens: string;
  limit_cost_micros: string;
  reserved_tokens: string;
  reserved_cost_micros: string;
  consumed_tokens: string;
  consumed_cost_micros: string;
  status: BudgetView['status'];
  max_delegation_depth: number;
  max_subtasks: number;
  max_parallel: number;
  max_retries: number;
  max_runtime_seconds: number;
  version: number;
  updated_at: Date;
}

export const BUDGET_COLUMNS = `id, parent_budget_id, limit_tokens, limit_cost_micros, reserved_tokens,
  reserved_cost_micros, consumed_tokens, consumed_cost_micros, status, max_delegation_depth, max_subtasks,
  max_parallel, max_retries, max_runtime_seconds, version, updated_at`;

/** bigint columns arrive as strings; budgets are bounded far below 2^53 by validation. */
const n = (v: string | number) => Number(v);

export function toBudgetView(r: BudgetRow): BudgetView {
  const limit = { tokens: n(r.limit_tokens), costMicros: n(r.limit_cost_micros) };
  const reserved = { tokens: n(r.reserved_tokens), costMicros: n(r.reserved_cost_micros) };
  const consumed = { tokens: n(r.consumed_tokens), costMicros: n(r.consumed_cost_micros) };
  return {
    id: r.id,
    parentBudgetId: r.parent_budget_id,
    limit,
    reserved,
    consumed,
    remaining: {
      tokens: limit.tokens - reserved.tokens - consumed.tokens,
      costMicros: limit.costMicros - reserved.costMicros - consumed.costMicros,
    },
    status: r.status,
    quotas: {
      maxDelegationDepth: r.max_delegation_depth,
      maxSubtasks: r.max_subtasks,
      maxParallel: r.max_parallel,
      maxRetries: r.max_retries,
      maxRuntimeSeconds: r.max_runtime_seconds,
    },
    version: r.version,
    updatedAt: r.updated_at.toISOString(),
  };
}

/** Upper bound for any single limit/amount (keeps bigint math exact in JS numbers). */
export const MAX_BUDGET_AMOUNT = 1_000_000_000_000;

export function assertAmounts(a: BudgetAmounts, what: string): void {
  for (const v of [a.tokens, a.costMicros]) {
    if (!Number.isSafeInteger(v) || v < 0 || v > MAX_BUDGET_AMOUNT) {
      throw new JinxedError('VALIDATION_ERROR', `invalid ${what}`);
    }
  }
}

/** Maps the DB's guarded-reservation refusal (SQLSTATE JX402) to BUDGET_EXCEEDED; anything else is rethrown. */
export function isBudgetRefusal(err: unknown): boolean {
  const code = (err as { code?: string })?.code;
  return code === 'JX402';
}

export async function loadBudget(
  q: Queryable,
  organizationId: string,
  projectId: string,
  budgetId: string,
): Promise<BudgetView | null> {
  const r = await q.query<BudgetRow>(
    `SELECT ${BUDGET_COLUMNS} FROM jinxed.budgets WHERE organization_id = $1 AND project_id = $2 AND id = $3`,
    [organizationId, projectId, budgetId],
  );
  return r.rows[0] ? toBudgetView(r.rows[0]) : null;
}

export async function loadRootBudget(
  q: Queryable,
  organizationId: string,
  projectId: string,
): Promise<BudgetView | null> {
  const r = await q.query<BudgetRow>(
    `SELECT ${BUDGET_COLUMNS} FROM jinxed.budgets
     WHERE organization_id = $1 AND project_id = $2 AND parent_budget_id IS NULL`,
    [organizationId, projectId],
  );
  return r.rows[0] ? toBudgetView(r.rows[0]) : null;
}

/**
 * Creates (expectedVersion = null) or changes the project's root budget. Token and cost limits must be set
 * explicitly (§7.2: no implicit default; fake mode costs 0). Only human project owners/admins (RLS + trigger).
 */
export async function setProjectBudget(
  s: EngineScope,
  input: { limit: BudgetAmounts; quotas?: Partial<BudgetQuotas> },
  expectedVersion: number | null,
): Promise<BudgetView> {
  assertAmounts(input.limit, 'budget limit');
  const q = { ...TASK_DEFAULTS, ...input.quotas };
  const current = await loadRootBudget(s.q, s.organizationId, s.projectId);
  let row: BudgetRow | undefined;
  if (expectedVersion === null) {
    if (current) throw new JinxedError('CONFLICT', 'project budget already exists');
    row = (
      await s.q.query<BudgetRow>(
        `INSERT INTO jinxed.budgets (organization_id, project_id, limit_tokens, limit_cost_micros,
           max_delegation_depth, max_subtasks, max_parallel, max_retries, max_runtime_seconds, created_by)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10) RETURNING ${BUDGET_COLUMNS}`,
        [
          s.organizationId,
          s.projectId,
          input.limit.tokens,
          input.limit.costMicros,
          q.maxDelegationDepth,
          q.maxSubtasks,
          q.maxParallel,
          q.maxRetries,
          q.maxRuntimeSeconds,
          s.actorId,
        ],
      )
    ).rows[0];
  } else {
    if (!current) throw new JinxedError('NOT_FOUND', 'not found');
    const merged = { ...current.quotas, ...input.quotas };
    try {
      row = (
        await s.q.query<BudgetRow>(
          `UPDATE jinxed.budgets SET limit_tokens = $4, limit_cost_micros = $5, max_delegation_depth = $6,
             max_subtasks = $7, max_parallel = $8, max_retries = $9, max_runtime_seconds = $10,
             version = version + 1, updated_at = now()
           WHERE organization_id = $1 AND project_id = $2 AND id = $3 AND version = $11
           RETURNING ${BUDGET_COLUMNS}`,
          [
            s.organizationId,
            s.projectId,
            current.id,
            input.limit.tokens,
            input.limit.costMicros,
            merged.maxDelegationDepth,
            merged.maxSubtasks,
            merged.maxParallel,
            merged.maxRetries,
            merged.maxRuntimeSeconds,
            expectedVersion,
          ],
        )
      ).rows[0];
    } catch (err) {
      // budgets_*_within_limit: a limit below what is already reserved/consumed is refused.
      if ((err as { code?: string }).code === '23514') {
        throw new JinxedError('CONFLICT', 'limit is below the reserved and consumed amount');
      }
      throw err;
    }
    if (!row) throw new JinxedError('CONFLICT', 'stale budget version');
  }
  const view = toBudgetView(row!);
  await audit(s, {
    action: 'budget.set',
    resourceId: `budget:${view.id}`,
    resourceVersion: view.version,
    decision: 'SUCCEEDED',
    payload: { limit: view.limit, quotas: view.quotas },
  });
  return view;
}

export interface Reservation {
  id: string;
  budgetId: string;
  tokens: number;
  costMicros: number;
}

/**
 * Atomically reserves `amount` on a budget (worst case / conservative upper bound BEFORE a provider call, §7.2).
 * Throws BUDGET_EXCEEDED when the hard limit (or a non-OPEN status) refuses it. Idempotent per (budget, key).
 */
export async function reserve(
  s: EngineScope,
  r: {
    budgetId: string;
    amount: BudgetAmounts;
    taskId?: string | null;
    attemptId?: string | null;
    idempotencyKey?: string | null;
  },
): Promise<Reservation> {
  assertAmounts(r.amount, 'reservation');
  if (r.idempotencyKey) {
    const prev = await s.q.query<{ id: string; tokens: string; cost_micros: string }>(
      `SELECT id, tokens, cost_micros FROM jinxed.budget_reservations
       WHERE organization_id = $1 AND project_id = $2 AND budget_id = $3 AND idempotency_key = $4`,
      [s.organizationId, s.projectId, r.budgetId, r.idempotencyKey],
    );
    const p = prev.rows[0];
    if (p) {
      if (n(p.tokens) !== r.amount.tokens || n(p.cost_micros) !== r.amount.costMicros) {
        throw new JinxedError('CONFLICT', 'reservation key reused with a different amount');
      }
      return {
        id: p.id,
        budgetId: r.budgetId,
        tokens: r.amount.tokens,
        costMicros: r.amount.costMicros,
      };
    }
  }
  const id = randomUUID();
  await s.q.query('SAVEPOINT jx_reserve');
  try {
    await s.q.query(
      `INSERT INTO jinxed.budget_reservations (id, organization_id, project_id, budget_id, kind, task_id, attempt_id,
         tokens, cost_micros, idempotency_key, created_by)
       VALUES ($1, $2, $3, $4, 'USAGE', $5, $6, $7, $8, $9, $10)`,
      [
        id,
        s.organizationId,
        s.projectId,
        r.budgetId,
        r.taskId ?? null,
        r.attemptId ?? null,
        r.amount.tokens,
        r.amount.costMicros,
        r.idempotencyKey ?? null,
        s.actorId,
      ],
    );
    await s.q.query('RELEASE SAVEPOINT jx_reserve');
  } catch (err) {
    await s.q.query('ROLLBACK TO SAVEPOINT jx_reserve');
    if (isBudgetRefusal(err)) {
      await budgetExceeded(s, r.budgetId, r.taskId ?? null, 'RESERVATION_REFUSED');
      throw new JinxedError('BUDGET_EXCEEDED', 'budget exceeded', { reason: 'BUDGET_EXCEEDED' });
    }
    throw err;
  }
  return { id, budgetId: r.budgetId, tokens: r.amount.tokens, costMicros: r.amount.costMicros };
}

/** Records the refusal: audit + `budget.exceeded` event (the transaction itself continues). */
async function budgetExceeded(
  s: EngineScope,
  budgetId: string,
  taskId: string | null,
  reason: string,
): Promise<void> {
  await audit(s, {
    action: 'budget.reserve',
    resourceId: `budget:${budgetId}`,
    decision: 'DENY',
    reasonCodes: ['BUDGET_EXCEEDED', reason],
  });
  await emitEvent(s, {
    stream: 'budget',
    type: 'budget.exceeded',
    aggregateId: budgetId,
    aggregateVersion: 0,
    payload: { budgetId, taskId, reason },
  });
}

export interface Settlement {
  chargedTokens: number;
  chargedCostMicros: number;
  usageKnown: boolean;
  overrun: boolean;
}

/**
 * Settles a USAGE reservation with the ACTUAL usage (`actual = null` → unknown → the full reservation is charged).
 * Actual usage above the reservation is charged as far as the hard limit allows; the rest is recorded as overrun,
 * the budget is marked EXHAUSTED and `budget.exceeded` is emitted (stop/escalate, §7.2).
 */
export async function commitUsage(
  s: EngineScope,
  reservation: Reservation,
  actual: BudgetAmounts | null,
  meta: { source: string; taskId?: string | null; attemptId?: string | null },
): Promise<Settlement> {
  if (actual) assertAmounts(actual, 'usage');
  const usageKnown = actual !== null;
  let charged = actual ?? { tokens: reservation.tokens, costMicros: reservation.costMicros };
  let overrun = false;
  const settle = (c: BudgetAmounts) =>
    s.q.query(
      `UPDATE jinxed.budget_reservations SET status = 'COMMITTED', actual_tokens = $4, actual_cost_micros = $5,
         usage_known = $6, version = version + 1
       WHERE organization_id = $1 AND project_id = $2 AND id = $3 AND status = 'RESERVED'`,
      [s.organizationId, s.projectId, reservation.id, c.tokens, c.costMicros, usageKnown],
    );
  await s.q.query('SAVEPOINT jx_commit');
  try {
    const r = await settle(charged);
    if (r.rowCount !== 1) throw new JinxedError('CONFLICT', 'reservation is not open');
    await s.q.query('RELEASE SAVEPOINT jx_commit');
  } catch (err) {
    await s.q.query('ROLLBACK TO SAVEPOINT jx_commit');
    if (!isBudgetRefusal(err)) throw err;
    // Overrun beyond the hard limit: charge what the reservation covered, record the rest, stop the budget.
    overrun = true;
    charged = { tokens: reservation.tokens, costMicros: reservation.costMicros };
    const r = await settle(charged);
    if (r.rowCount !== 1) throw new JinxedError('CONFLICT', 'reservation is not open');
    await s.q.query(
      `UPDATE jinxed.budgets SET status = 'EXHAUSTED', version = version + 1
       WHERE organization_id = $1 AND project_id = $2 AND id = $3 AND status = 'OPEN'`,
      [s.organizationId, s.projectId, reservation.budgetId],
    );
    await budgetExceeded(s, reservation.budgetId, meta.taskId ?? null, 'ACTUAL_USAGE_OVERRUN');
  }
  await s.q.query(
    `INSERT INTO jinxed.usage_records (organization_id, project_id, reservation_id, task_id, attempt_id, source,
       estimated_tokens, estimated_cost_micros, actual_tokens, actual_cost_micros, usage_known, charged_tokens,
       charged_cost_micros, overrun, created_by)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15)`,
    [
      s.organizationId,
      s.projectId,
      reservation.id,
      meta.taskId ?? null,
      meta.attemptId ?? null,
      meta.source,
      reservation.tokens,
      reservation.costMicros,
      actual?.tokens ?? null,
      actual?.costMicros ?? null,
      usageKnown,
      charged.tokens,
      charged.costMicros,
      overrun,
      s.actorId,
    ],
  );
  return {
    chargedTokens: charged.tokens,
    chargedCostMicros: charged.costMicros,
    usageKnown,
    overrun,
  };
}

export async function releaseReservation(s: EngineScope, reservationId: string): Promise<boolean> {
  const r = await s.q.query(
    `UPDATE jinxed.budget_reservations SET status = 'RELEASED', version = version + 1
     WHERE organization_id = $1 AND project_id = $2 AND id = $3 AND status = 'RESERVED'`,
    [s.organizationId, s.projectId, reservationId],
  );
  return r.rowCount === 1;
}

/**
 * Funds a child budget from `parentBudgetId` (CHILD_BUDGET reservation of exactly the child's limit; the DB refuses
 * an unfunded child). Throws BUDGET_EXCEEDED if the parent cannot cover it.
 */
export async function createChildBudget(
  s: EngineScope,
  parentBudgetId: string,
  amount: BudgetAmounts,
  quotas: BudgetQuotas,
  taskId: string,
): Promise<string> {
  assertAmounts(amount, 'task budget');
  const childId = randomUUID();
  await s.q.query('SAVEPOINT jx_child_budget');
  try {
    await s.q.query(
      `INSERT INTO jinxed.budget_reservations (organization_id, project_id, budget_id, kind, child_budget_id, task_id,
         tokens, cost_micros, created_by)
       VALUES ($1, $2, $3, 'CHILD_BUDGET', $4, $5, $6, $7, $8)`,
      [
        s.organizationId,
        s.projectId,
        parentBudgetId,
        childId,
        taskId,
        amount.tokens,
        amount.costMicros,
        s.actorId,
      ],
    );
    await s.q.query(
      `INSERT INTO jinxed.budgets (id, organization_id, project_id, parent_budget_id, limit_tokens, limit_cost_micros,
         max_delegation_depth, max_subtasks, max_parallel, max_retries, max_runtime_seconds, created_by)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)`,
      [
        childId,
        s.organizationId,
        s.projectId,
        parentBudgetId,
        amount.tokens,
        amount.costMicros,
        quotas.maxDelegationDepth,
        quotas.maxSubtasks,
        quotas.maxParallel,
        quotas.maxRetries,
        quotas.maxRuntimeSeconds,
        s.actorId,
      ],
    );
    await s.q.query('RELEASE SAVEPOINT jx_child_budget');
  } catch (err) {
    await s.q.query('ROLLBACK TO SAVEPOINT jx_child_budget');
    if (isBudgetRefusal(err)) {
      await budgetExceeded(s, parentBudgetId, taskId, 'CHILD_BUDGET_REFUSED');
      throw new JinxedError('BUDGET_EXCEEDED', 'budget exceeded', { reason: 'BUDGET_EXCEEDED' });
    }
    throw err;
  }
  return childId;
}

/**
 * Closes a task budget: releases its open USAGE reservations, marks it CLOSED and settles the parent's CHILD_BUDGET
 * reservation with what the child actually consumed (the unused rest returns to the parent).
 */
export async function closeBudget(s: EngineScope, budgetId: string): Promise<void> {
  const open = await s.q.query<{ id: string }>(
    `SELECT id FROM jinxed.budget_reservations
     WHERE organization_id = $1 AND project_id = $2 AND budget_id = $3 AND status = 'RESERVED' AND kind = 'USAGE'`,
    [s.organizationId, s.projectId, budgetId],
  );
  for (const r of open.rows) await releaseReservation(s, r.id);
  const b = await loadBudget(s.q, s.organizationId, s.projectId, budgetId);
  if (!b || b.status === 'CLOSED' || b.parentBudgetId === null) return;
  await s.q.query(
    `UPDATE jinxed.budgets SET status = 'CLOSED', version = version + 1
     WHERE organization_id = $1 AND project_id = $2 AND id = $3`,
    [s.organizationId, s.projectId, budgetId],
  );
  await s.q.query(
    `UPDATE jinxed.budget_reservations SET status = 'COMMITTED', actual_tokens = $4, actual_cost_micros = $5,
       usage_known = true, version = version + 1
     WHERE organization_id = $1 AND project_id = $2 AND child_budget_id = $3 AND status = 'RESERVED'`,
    [s.organizationId, s.projectId, budgetId, b.consumed.tokens, b.consumed.costMicros],
  );
}

/** Policy-engine view of a budget (ADR-0016 BUDGET_LEASE stage): fail closed when unknown. */
export async function budgetState(
  q: Queryable,
  organizationId: string,
  projectId: string,
  taskId: string | null,
): Promise<'within' | 'exceeded' | 'unavailable'> {
  const r = taskId
    ? await q.query<BudgetRow>(
        `SELECT ${BUDGET_COLUMNS.split(',')
          .map((c) => `b.${c.trim()}`)
          .join(', ')}
         FROM jinxed.tasks t JOIN jinxed.budgets b
           ON b.organization_id = t.organization_id AND b.project_id = t.project_id AND b.id = t.budget_id
         WHERE t.organization_id = $1 AND t.project_id = $2 AND t.id = $3`,
        [organizationId, projectId, taskId],
      )
    : await q.query<BudgetRow>(
        `SELECT ${BUDGET_COLUMNS} FROM jinxed.budgets
         WHERE organization_id = $1 AND project_id = $2 AND parent_budget_id IS NULL`,
        [organizationId, projectId],
      );
  const row = r.rows[0];
  if (!row) return 'unavailable';
  const v = toBudgetView(row);
  if (v.status !== 'OPEN') return 'exceeded';
  return v.remaining.tokens > 0 ? 'within' : 'exceeded';
}
