import pg from 'pg';

export type Queryable = Pick<pg.PoolClient, 'query'>;

/**
 * Trusted, server-derived scope for a single transaction. NEVER built from client payloads.
 * Spec refs: §8.1 transaction-bound scope, pool reset; ADR-0003.
 */
export interface DbScope {
  principalId: string;
  organizationId?: string | undefined;
  projectIds?: readonly string[] | undefined;
  /**
   * WP-03 (additive): the session namespace + verification zone the transaction acts in. Context memory is readable
   * and writable ONLY within exactly this session and zone (RLS, migration 0009); unset = no context access.
   */
  session?: { sessionId: string; zone: SessionZone } | undefined;
  /**
   * WP-05 (additive): the AUTHENTICATED worker session of a worker-gateway request (`jinxed.worker_session_id`). Set
   * only by the worker gateway after it verified the session secret; the database re-checks it (migration 0014).
   */
  workerSessionId?: string | undefined;
}

export const SESSION_ZONES = ['A_EXECUTION', 'B_BLIND', 'C_ADVERSARIAL', 'D_ARBITRATION'] as const;
export type SessionZone = (typeof SESSION_ZONES)[number];

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function assertUuid(v: string, what: string): void {
  if (!UUID_RE.test(v)) throw new Error(`invalid ${what}`);
}

export function createPool(connectionString: string, max = 10): pg.Pool {
  return new pg.Pool({ connectionString, max, idleTimeoutMillis: 30_000 });
}

/**
 * Runs fn inside a transaction with transaction-local scope settings (set_config(..., true)).
 * Settings vanish at COMMIT/ROLLBACK, so pooled connections never leak scope.
 */
export async function withScope<T>(
  pool: pg.Pool,
  scope: DbScope,
  fn: (q: Queryable) => Promise<T>,
): Promise<T> {
  assertUuid(scope.principalId, 'principal id');
  if (scope.organizationId) assertUuid(scope.organizationId, 'organization id');
  for (const p of scope.projectIds ?? []) assertUuid(p, 'project id');
  if (scope.session) {
    assertUuid(scope.session.sessionId, 'session id');
    if (!(SESSION_ZONES as readonly string[]).includes(scope.session.zone))
      throw new Error('invalid zone');
  }
  if (scope.workerSessionId) assertUuid(scope.workerSessionId, 'worker session id');
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query(
      `SELECT set_config('jinxed.principal_id', $1, true),
              set_config('jinxed.org_id', $2, true),
              set_config('jinxed.project_ids', $3, true),
              set_config('jinxed.session_id', $4, true),
              set_config('jinxed.zone', $5, true),
              set_config('jinxed.worker_session_id', $6, true)`,
      [
        scope.principalId,
        scope.organizationId ?? '',
        (scope.projectIds ?? []).join(','),
        scope.session?.sessionId ?? '',
        scope.session?.zone ?? '',
        scope.workerSessionId ?? '',
      ],
    );
    const out = await fn(client);
    await client.query('COMMIT');
    return out;
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

export async function pingDb(pool: pg.Pool, timeoutMs = 1500): Promise<boolean> {
  let timer: NodeJS.Timeout | undefined;
  try {
    await Promise.race([
      pool.query('SELECT 1'),
      new Promise((_, rej) => {
        timer = setTimeout(() => rej(new Error('timeout')), timeoutMs);
      }),
    ]);
    return true;
  } catch {
    return false;
  } finally {
    clearTimeout(timer);
  }
}
