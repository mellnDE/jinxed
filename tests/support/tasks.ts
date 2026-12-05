import { randomBytes, randomUUID } from 'node:crypto';
import pg from 'pg';
import { SEED, withScope, type Queryable } from '@jinxed/persistence';
import {
  setProjectBudget,
  SYSTEM_PRINCIPAL_ID,
  TaskEngine,
  type EngineScope,
  type NewTask,
} from '@jinxed/task-engine';
import { connectBus, ensureStream, type Bus, type BusConfig } from '@jinxed/communication';
import { testConfig } from './env';
import type { TestDatabase } from './db';

/** WP-04 test helpers: real Postgres (per-file DB) and the real compose NATS JetStream. */
export const ACME = SEED.orgs.acme.id;
export const ALICE = SEED.users.alice.id;

/**
 * WP-05: test agents created by `createAgent` are registered WORKERS (migration 0014) with an active worker session;
 * leases are only issued to an enrolled worker session. `inScope` enrolls such a test worker for the project on first
 * use (test setup through the admin connection, the same rows `jinxed.worker_enroll` writes) and carries its session.
 * The real enrollment protocol (one-time token → session) is exercised in tests/security/worker-gateway.test.ts.
 */
interface TestWorker {
  workerId: string;
  sessionId: string;
  organizationId: string;
  adminUrl: string;
  enrolled: Set<string>;
}
const testWorkers = new Map<string, TestWorker>();

export function testWorkerOf(principalId: string): TestWorker | undefined {
  return testWorkers.get(principalId);
}

async function ensureEnrolled(w: TestWorker, projectId: string): Promise<void> {
  if (w.enrolled.has(projectId)) return;
  const c = new pg.Client({ connectionString: w.adminUrl });
  await c.connect();
  try {
    await c.query(
      `INSERT INTO jinxed.worker_project_enrollments (organization_id, project_id, worker_id, created_by)
       VALUES ($1, $2, $3, $4) ON CONFLICT (project_id, worker_id) DO NOTHING`,
      [w.organizationId, projectId, w.workerId, ALICE],
    );
  } finally {
    await c.end();
  }
  w.enrolled.add(projectId);
}

/** Runs `fn` in one scoped transaction as `principalId` in `projectId` of org `orgId`. */
export async function inScope<T>(
  pool: pg.Pool,
  principalId: string,
  projectId: string,
  fn: (s: EngineScope) => Promise<T>,
  orgId: string = ACME,
): Promise<T> {
  const w = testWorkers.get(principalId);
  if (w && w.organizationId === orgId) await ensureEnrolled(w, projectId);
  return withScope(
    pool,
    {
      principalId,
      organizationId: orgId,
      projectIds: [projectId],
      ...(w && w.organizationId === orgId ? { workerSessionId: w.sessionId } : {}),
    },
    (q: Queryable) => fn({ q, organizationId: orgId, projectId, actorId: principalId }),
  );
}

export const asSystem = <T>(
  pool: pg.Pool,
  projectId: string,
  fn: (s: EngineScope) => Promise<T>,
  orgId: string = ACME,
) => inScope(pool, SYSTEM_PRINCIPAL_ID, projectId, fn, orgId);

/**
 * Creates a fictional agent principal (users.kind = 'agent'; no memberships). By default it is also registered as a
 * worker of `org` (container tier) with an active worker session (see `inScope`); `{ worker: false }` creates a bare
 * agent that is NOT a worker (refused by lease_acquire).
 */
export async function createAgent(
  db: TestDatabase,
  label = 'agent',
  opts: {
    worker?: boolean;
    org?: string;
    tier?: 'fake' | 'process' | 'container' | 'vm';
    /** WP-06 (migration 0018): the harness the test worker declares; default `fake` like the real fake worker. */
    harness?: string;
    /**
     * WP-08 review round 1 (migration 0023): the operator-granted Co-Orchestrator role. A Co worker leases ONLY
     * Co-Orchestrator work (plan reviews, zone-D arbitration) and every such task goes to a Co worker only.
     */
    servesRole?: 'co_orchestrator';
    /** operator-granted model family (default: the fake harness default `fake:default`) */
    modelFamily?: string;
  } = {},
): Promise<string> {
  const id = randomUUID();
  const org = opts.org ?? ACME;
  const c = new pg.Client({ connectionString: db.adminUrl });
  await c.connect();
  try {
    await c.query(
      `INSERT INTO jinxed.users (id, issuer, external_subject, display_name, kind)
       VALUES ($1, 'jinxed-test-agents', $2, $3, 'agent')`,
      [id, `${label}-${id}`, `${label} (fictional test agent)`],
    );
    if (opts.worker !== false) {
      // test setup writes the operator grants the enrollment token would copy (migration 0021 / 0023 copy flags)
      if (opts.servesRole)
        await c.query(`SELECT set_config('jinxed.serves_role_copy', 'on', false)`);
      const w = await c.query<{ id: string }>(
        `INSERT INTO jinxed.workers (organization_id, principal_id, name, sandbox_tier, enrolled_by, capabilities,
                                     serves_role)
         VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7) RETURNING id`,
        [
          org,
          id,
          `test-${label}`
            .toLowerCase()
            .replace(/[^a-z0-9._-]/g, '-')
            .slice(0, 60),
          opts.tier ?? 'container',
          ALICE,
          JSON.stringify({ harness: opts.harness ?? 'fake' }),
          opts.servesRole ?? null,
        ],
      );
      if (opts.modelFamily) {
        await c.query(`SELECT set_config('jinxed.model_family_copy', 'on', false)`);
        await c.query('UPDATE jinxed.workers SET model_family = $2 WHERE id = $1', [
          w.rows[0]!.id,
          opts.modelFamily,
        ]);
      }
      const workerId = w.rows[0]!.id;
      const sess = await c.query<{ id: string }>(
        `INSERT INTO jinxed.worker_sessions (organization_id, worker_id, token_hash, expires_at)
         VALUES ($1, $2, $3, now() + interval '23 hours') RETURNING id`,
        [org, workerId, randomBytes(32).toString('hex')],
      );
      testWorkers.set(id, {
        workerId,
        sessionId: sess.rows[0]!.id,
        organizationId: org,
        adminUrl: db.adminUrl,
        enrolled: new Set(),
      });
    }
  } finally {
    await c.end();
  }
  return id;
}

export async function setBudget(
  pool: pg.Pool,
  projectId: string,
  tokens: number,
  quotas: Parameters<typeof setProjectBudget>[1]['quotas'] = {},
  orgId: string = ACME,
  owner: string = ALICE,
) {
  return inScope(
    pool,
    owner,
    projectId,
    (s) => setProjectBudget(s, { limit: { tokens, costMicros: 0 }, quotas }, null),
    orgId,
  );
}

export function newTask(title: string, extra: Partial<NewTask> = {}): NewTask {
  return {
    title,
    kind: 'general',
    input: { goal: `deterministic goal for ${title}` },
    acceptanceCriteria: ['criterion one', 'criterion two'],
    budget: { tokens: 1000, costMicros: 0 },
    ...extra,
  };
}

/** Admin read (bypasses RLS) for assertions only. */
export async function adminQuery<T extends pg.QueryResultRow>(
  db: TestDatabase,
  sql: string,
  params: unknown[] = [],
): Promise<T[]> {
  const c = new pg.Client({ connectionString: db.adminUrl });
  await c.connect();
  try {
    return (await c.query<T>(sql, params)).rows;
  } finally {
    await c.end();
  }
}

/**
 * NATS identity of the TEST HARNESS = the provisioning identity `jinxed_admin` (dev config only: creates/deletes per-run
 * streams and arbitrary test durables; its own generated password from .env, review round 1 BLOCKER 1).
 * The runtime identities (control = admin + publish only, consumer = pull on its own durables only) are exercised
 * in tests/security/nats-identities.test.ts and by the scheduler wiring (createRuntimeConsumers).
 */
export const TEST_NATS_USER = 'jinxed_admin';
/** The admin password from the generated dev .env (never a literal). */
export async function testNatsAdminPassword(): Promise<string> {
  const { env } = await testConfig();
  const p = env.JINXED_NATS_ADMIN_PASSWORD;
  if (!p) throw new Error('JINXED_NATS_ADMIN_PASSWORD missing: run pnpm infra:secrets / infra:up');
  return p;
}

/** A JetStream bus with a unique subject prefix + stream per test file (no overlap with other runs). */
export async function testBus(
  overrides: Partial<BusConfig> = {},
  identity: { user?: string | undefined; password?: string | undefined } = {},
): Promise<Bus> {
  const { cfg } = await testConfig();
  const tag = randomBytes(4).toString('hex');
  const bus = await connectBus(
    {
      url: cfg.nats.url,
      user: identity.user ?? TEST_NATS_USER,
      password: identity.password ?? (await testNatsAdminPassword()),
      name: 'jinxed-test',
    },
    {
      prefix: `jxt.${tag}`,
      streamName: `JXT_${tag.toUpperCase()}`,
      duplicateWindowMs: 60_000,
      maxAgeMs: 3600_000,
      ...overrides,
    },
  );
  await ensureStream(bus);
  return bus;
}

export async function dropBus(bus: Bus): Promise<void> {
  await bus.jsm.streams.delete(bus.cfg.streamName).catch(() => undefined);
  await bus.close();
}

export const engine = new TaskEngine({ retry: { baseDelayMs: 1, maxDelayMs: 5 } });
