import type { Queryable } from '@jinxed/persistence';

/**
 * Lease presented by a holder (worker/agent session). The fencing token is the task's lease_epoch at acquire time;
 * every cancel/expiry/re-acquire bumps the epoch, so an old holder's token is stale forever (monotonic, §7.2).
 */
export interface LeaseRef {
  taskId: string;
  attemptId: string;
  /** Decimal string of the bigint fencing token. */
  fencingToken: string;
}

export interface Lease extends LeaseRef {
  attemptNo: number;
  expiresAt: string;
  grantedActions: string[];
}

export type LeaseStatus = 'valid' | 'stale' | 'missing';

export interface LeaseCheck {
  status: LeaseStatus;
  /** Why a lease is not valid (stable reason code for audit/quarantine). */
  reason: string | null;
  currentToken: string | null;
  grantedActions: string[];
}

const TOKEN_RE = /^[1-9][0-9]{0,17}$/; // secret-scan:allow fencing-token number format regex, not a secret

/**
 * Checks a presented lease against the CURRENT state in the same transaction. With `lock`, the task row is locked
 * FOR SHARE: a concurrent cancel/expiry (which locks it FOR UPDATE and bumps the epoch) cannot interleave between this
 * check and the caller's write — a cancelled task can no longer be written to (§7.1 "Cancel … stoppt weitere
 * Seiteneffekte").
 * A caller that WRITES the task afterwards passes `lock: 'update'`: two transactions that both hold FOR SHARE and then
 * both upgrade to FOR UPDATE deadlock (40P01 — seen as an e2e flake, WP-09 review round 2 m5), so writers take the
 * write lock up front and serialize instead.
 */
export async function checkLease(
  q: Queryable,
  organizationId: string,
  projectId: string,
  holderId: string,
  lease: LeaseRef | null | undefined,
  opts: { lock: boolean | 'update'; now?: Date } = { lock: true },
): Promise<LeaseCheck> {
  const none = (reason: string, currentToken: string | null = null): LeaseCheck => ({
    status: reason === 'LEASE_MISSING' ? 'missing' : 'stale',
    reason,
    currentToken,
    grantedActions: [],
  });
  if (!lease) return none('LEASE_MISSING');
  if (!TOKEN_RE.test(lease.fencingToken)) return none('LEASE_TOKEN_INVALID');
  const t = await q.query<{ lease_epoch: string; state: string }>(
    `SELECT lease_epoch, state FROM jinxed.tasks WHERE organization_id = $1 AND project_id = $2 AND id = $3
     ${opts.lock === 'update' ? 'FOR UPDATE' : opts.lock ? 'FOR SHARE' : ''}`,
    [organizationId, projectId, lease.taskId],
  );
  const task = t.rows[0];
  if (!task) return none('LEASE_MISSING');
  const a = await q.query<{
    holder_id: string;
    fencing_token: string;
    status: string;
    lease_expires_at: Date;
    granted_actions: string[];
  }>(
    `SELECT holder_id, fencing_token, status, lease_expires_at, granted_actions FROM jinxed.task_attempts
     WHERE organization_id = $1 AND project_id = $2 AND id = $3 AND task_id = $4`,
    [organizationId, projectId, lease.attemptId, lease.taskId],
  );
  const att = a.rows[0];
  if (!att) return none('LEASE_UNKNOWN_ATTEMPT', task.lease_epoch);
  if (att.holder_id !== holderId) return none('LEASE_HOLDER_MISMATCH', task.lease_epoch);
  if (att.fencing_token !== lease.fencingToken || task.lease_epoch !== lease.fencingToken) {
    return none('LEASE_STALE_TOKEN', task.lease_epoch);
  }
  if (att.status !== 'ACTIVE') return none('LEASE_NOT_ACTIVE', task.lease_epoch);
  if (att.lease_expires_at.getTime() <= (opts.now ?? new Date()).getTime()) {
    return none('LEASE_EXPIRED', task.lease_epoch);
  }
  if (task.state !== 'ASSIGNED' && task.state !== 'RUNNING') {
    return none('LEASE_TASK_NOT_RUNNING', task.lease_epoch);
  }
  return {
    status: 'valid',
    reason: null,
    currentToken: task.lease_epoch,
    grantedActions: [...att.granted_actions],
  };
}
