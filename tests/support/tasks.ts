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

/** Runs `fn` in one scoped transaction as `principalId` in `projectId` of org `orgId`. */
export function inScope<T>(
  pool: pg.Pool,
  principalId: string,
  projectId: string,
  fn: (s: EngineScope) => Promise<T>,
  orgId: string = ACME,
): Promise<T> {
  return withScope(
    pool,
    { principalId, organizationId: orgId, projectIds: [projectId] },
    (q: Queryable) => fn({ q, organizationId: orgId, projectId, actorId: principalId }),
  );
}

export const asSystem = <T>(
  pool: pg.Pool,
  projectId: string,
  fn: (s: EngineScope) => Promise<T>,
  orgId: string = ACME,
) => inScope(pool, SYSTEM_PRINCIPAL_ID, projectId, fn, orgId);

/** Creates a fictional agent principal (users.kind = 'agent'); agents hold no memberships. */
export async function createAgent(db: TestDatabase, label = 'agent'): Promise<string> {
  const id = randomUUID();
  const c = new pg.Client({ connectionString: db.adminUrl });
  await c.connect();
  try {
    await c.query(
      `INSERT INTO jinxed.users (id, issuer, external_subject, display_name, kind)
       VALUES ($1, 'jinxed-test-agents', $2, $3, 'agent')`,
      [id, `${label}-${id}`, `${label} (fictional test agent)`],
    );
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

/** A JetStream bus with a unique subject prefix + stream per test file (no overlap with other runs). */
export async function testBus(overrides: Partial<BusConfig> = {}): Promise<Bus> {
  const { cfg } = await testConfig();
  const tag = randomBytes(4).toString('hex');
  const bus = await connectBus(
    { url: cfg.nats.url, user: cfg.nats.user, password: cfg.nats.password, name: 'jinxed-test' },
    {
      prefix: `jxt_${tag}`,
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
