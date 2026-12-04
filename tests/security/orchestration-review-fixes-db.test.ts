import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import pg from 'pg';
import { randomUUID } from 'node:crypto';
import { SYSTEM_PRINCIPAL_ID, TaskEngine } from '@jinxed/task-engine';
import type { Queryable } from '@jinxed/persistence';
import { newKey, SEED } from '../support/api';
import { ACME, adminQuery, inScope } from '../support/tasks';
import { createWorkerTestEnv, type WorkerTestEnv } from '../support/worker';
import { defineAgent, orchestratedProject } from '../support/orchestration';

// WP-07 review round 1 — database-level regressions (runtime role jinxed_app, real concurrency with two open
// transactions, the definer entry points and the API on top of them).
let env: WorkerTestEnv;
const ALICE = SEED.users.alice.id;
const engine = new TaskEngine();
const code = (p: Promise<unknown>) =>
  p.then(
    () => 'OK',
    (e: { code?: string }) => e.code ?? 'ERR',
  );
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

const profile = (primaryHarness = 'fake') => ({
  kind: 'development',
  primary: { harness: primaryHarness, modelFamily: 'fake-family-a' },
  coOrchestrator: { harness: 'fake-harness', modelFamily: 'fake-family-b' },
  verificationProfile: null,
});
const currentRevision = async (project: string) =>
  (
    await adminQuery<{ r: number }>(
      env.api.db,
      'SELECT max(revision)::int AS r FROM jinxed.orchestration_profiles WHERE project_id = $1',
      [project],
    )
  )[0]!.r;
const activeInstancesOf = async (definitionId: string) =>
  (
    await adminQuery<{ n: number }>(
      env.api.db,
      `SELECT count(*)::int AS n FROM jinxed.agent_instances WHERE agent_definition_id = $1 AND status = 'ACTIVE'`,
      [definitionId],
    )
  )[0]!.n;

/**
 * Runs `first` in an open transaction and keeps it open; starts `second` concurrently; returns whether `second` was
 * still blocked while `first` held its transaction, and both outcomes.
 */
async function race(
  first: (release: Promise<void>) => Promise<unknown>,
  second: () => Promise<unknown>,
  firstReady: () => boolean,
): Promise<{ blocked: boolean; first: string; second: string }> {
  let release!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  const p1 = code(first(gate));
  while (!firstReady()) await sleep(10);
  let secondDone = false;
  const p2 = code(second()).finally(() => (secondDone = true));
  await sleep(600);
  const blocked = !secondDone;
  release();
  return { blocked, first: await p1, second: await p2 };
}

beforeAll(async () => {
  env = await createWorkerTestEnv();
}, 180_000);
afterAll(async () => {
  await env?.close();
});

describe('MAJOR 3: instance quota / DEDICATED exclusivity are race-free', () => {
  it('two projects ensuring a DEDICATED Primary of the same definition (max 1) concurrently: exactly one wins', async () => {
    const def = await defineAgent(env, {
      ref: 'race-prim',
      modelFamily: 'fake-family-a',
      maxInstances: 1,
    });
    const assignments = [
      { role: 'primary_orchestrator', mode: 'DEDICATED' as const, ref: 'race-prim' },
    ];
    const X1 = await orchestratedProject(env, 'race 1', { profile: profile(), assignments });
    const X2 = await orchestratedProject(env, 'race 2', { profile: profile(), assignments });
    let ready = false;
    const ensure = (q: Queryable, p: string) =>
      q.query('SELECT * FROM jinxed.orchestration_instances_ensure($1, $2)', [ACME, p]);
    const r = await race(
      (gate) =>
        inScope(env.api.db.appPool, ALICE, X1, async (s) => {
          await ensure(s.q, X1);
          ready = true;
          await gate;
        }),
      () => inScope(env.api.db.appPool, ALICE, X2, (s) => ensure(s.q, X2)),
      () => ready,
    );
    expect(r).toEqual({ blocked: true, first: 'OK', second: 'JX409' });
    expect(await activeInstancesOf(def)).toBe(1);
  }, 120_000);

  it('two concurrent executor allocations of a definition with max_instances 1 (system path): one is refused', async () => {
    const def = await defineAgent(env, {
      ref: 'race-exec',
      modelFamily: 'fake-family-x',
      maxInstances: 1,
    });
    const Y1 = await orchestratedProject(env, 'alloc 1', { profile: profile('fake-harness') });
    const Y2 = await orchestratedProject(env, 'alloc 2', { profile: profile('fake-harness') });
    let ready = false;
    const allocate = (q: Queryable, p: string, rev: number) =>
      q.query('SELECT jinxed.agent_instance_allocate($1, $2, $3, $4, $5, $6)', [
        ACME,
        p,
        'executor',
        def,
        'SHARED_TEMPLATE',
        rev,
      ]);
    const rev1 = await currentRevision(Y1);
    const rev2 = await currentRevision(Y2);
    const r = await race(
      (gate) =>
        inScope(env.api.db.appPool, SYSTEM_PRINCIPAL_ID, Y1, async (s) => {
          await allocate(s.q, Y1, rev1);
          ready = true;
          await gate;
        }),
      () => inScope(env.api.db.appPool, SYSTEM_PRINCIPAL_ID, Y2, (s) => allocate(s.q, Y2, rev2)),
      () => ready,
    );
    expect(r).toEqual({ blocked: true, first: 'OK', second: 'JX409' });
    expect(await activeInstancesOf(def)).toBe(1);
  }, 120_000);

  it('the exclusion constraint alone refuses a second ACTIVE DEDICATED instance in another project', async () => {
    const def = await defineAgent(env, { ref: 'race-ded', modelFamily: 'fake-family-x' });
    const Z1 = await orchestratedProject(env, 'ded 1', { profile: profile('fake-harness') });
    const Z2 = await orchestratedProject(env, 'ded 2', { profile: profile('fake-harness') });
    const c = new pg.Client({ connectionString: env.api.db.adminUrl });
    await c.connect();
    try {
      await c.query('BEGIN');
      // with triggers disabled (superuser, replica role) only the constraint is left
      await c.query('SET LOCAL session_replication_role = replica');
      const insert = async (project: string) => {
        const iid = randomUUID();
        const pid = randomUUID();
        await c.query(
          `INSERT INTO jinxed.users (id, external_subject, issuer, display_name, kind)
           VALUES ($1, $2, 'jinxed:agent-instance', 'x', 'agent')`,
          [pid, `instance:${iid}`],
        );
        await c.query(
          `INSERT INTO jinxed.agent_instances (id, organization_id, project_id, role, assignment_mode,
             agent_definition_id, principal_id, harness, model_family, profile_revision)
           VALUES ($1, $2, $3, 'executor', 'DEDICATED', $4, $5, 'fake', 'fake-family-x', $6)`,
          [iid, ACME, project, def, pid, await currentRevision(project)],
        );
      };
      await insert(Z1);
      await c.query('SAVEPOINT s');
      expect(await code(insert(Z2))).toBe('23P01');
      await c.query('ROLLBACK TO SAVEPOINT s');
    } finally {
      await c.query('ROLLBACK');
      await c.end();
    }
  }, 120_000);
});

describe('MINOR: task guard, harness binding, definition retirement', () => {
  it('a human task writer cannot create routed-role tasks; a Primary request must match its instance revision', async () => {
    await defineAgent(env, { ref: 'guard-exec', modelFamily: 'fake-family-x' });
    const P = await orchestratedProject(env, 'guard', {
      profile: profile('fake-harness'),
      assignments: [{ role: 'executor', mode: 'DYNAMIC', ref: null }],
    });
    const rev = await currentRevision(P);
    const defId = (
      await adminQuery<{ id: string }>(
        env.api.db,
        `SELECT id FROM jinxed.agent_definitions WHERE ref = 'guard-exec'`,
      )
    )[0]!.id;
    const exec = await inScope(
      env.api.db.appPool,
      SYSTEM_PRINCIPAL_ID,
      P,
      async (s) =>
        (
          await s.q.query<{ id: string }>(
            'SELECT jinxed.agent_instance_allocate($1, $2, $3, $4, $5, $6) AS id',
            [ACME, P, 'executor', defId, 'DYNAMIC', rev],
          )
        ).rows[0]!.id,
    );
    const prim = await inScope(env.api.db.appPool, ALICE, P, async (s) =>
      (
        await s.q.query<{ o_role: string; o_instance_id: string; o_profile_revision: number }>(
          'SELECT * FROM jinxed.orchestration_instances_ensure($1, $2)',
          [ACME, P],
        )
      ).rows.find((x) => x.o_role === 'primary_orchestrator')!,
    );
    const base = {
      title: 'forged',
      kind: 'general' as const,
      input: { goal: 'forged' },
      acceptanceCriteria: ['x'],
      budget: { tokens: 1000, costMicros: 0 },
    };
    const create = (o: Record<string, unknown>) =>
      code(
        inScope(env.api.db.appPool, ALICE, P, (s) =>
          engine.createTask(s, { ...base, orchestration: o as never }),
        ),
      );
    // executor task bound to an existing executor instance, without a plan: system only
    expect(await create({ role: 'executor', agentInstanceId: exec })).toBe('42501');
    // Primary request with a revision different from its instance's
    expect(
      await create({
        role: 'primary_orchestrator',
        agentInstanceId: prim.o_instance_id,
        profileRevision: prim.o_profile_revision + 1,
      }),
    ).toBe('JX409');
    // the correct Primary request is accepted
    expect(
      await create({
        role: 'primary_orchestrator',
        agentInstanceId: prim.o_instance_id,
        profileRevision: prim.o_profile_revision,
      }),
    ).toBe('OK');
    // even the system principal cannot create a routed-role task outside an approved plan
    expect(
      await code(
        inScope(env.api.db.appPool, SYSTEM_PRINCIPAL_ID, P, (s) =>
          engine.createTask(s, {
            ...base,
            orchestration: { role: 'executor', agentInstanceId: exec },
          }),
        ),
      ),
    ).toBe('JX409');
  }, 120_000);

  it('the profile binding harness must match the assigned definition harness', async () => {
    await defineAgent(env, { ref: 'hm-prim', modelFamily: 'fake-family-a' }); // harness `fake`
    const H = await orchestratedProject(env, 'harness mismatch', {
      profile: profile('another-harness'),
      assignments: [{ role: 'primary_orchestrator', mode: 'SHARED_TEMPLATE', ref: 'hm-prim' }],
    });
    const r = await env.api
      .as('alice')
      .post(
        `/api/v1/projects/${H}/orchestration/requests`,
        { title: 't', goal: 'FAKE', budget: { tokens: 1000, costMicros: 0 } },
        { 'idempotency-key': newKey() },
      );
    expect(r.statusCode, r.body).toBe(409);
  }, 120_000);

  it('agent definitions can be retired by an org owner/admin only (If-Match, audited); retired ones are never used', async () => {
    const id = await defineAgent(env, { ref: 'retire-prim', modelFamily: 'fake-family-a' });
    const P = await orchestratedProject(env, 'retire', {
      profile: profile(),
      assignments: [{ role: 'primary_orchestrator', mode: 'SHARED_TEMPLATE', ref: 'retire-prim' }],
    });
    const url = `/api/v1/orgs/${ACME}/agent-definitions/${id}/retire`;
    const start = () =>
      env.api
        .as('alice')
        .post(
          `/api/v1/projects/${P}/orchestration/requests`,
          { title: 't', goal: 'FAKE', budget: { tokens: 1000, costMicros: 0 } },
          { 'idempotency-key': newKey() },
        );
    expect((await start()).statusCode).toBe(201); // instance bound to the ACTIVE definition
    expect((await env.api.as('arno').post(url, undefined, { 'if-match': '"1"' })).statusCode).toBe(
      403,
    );
    // another organization: existence is not disclosed
    expect((await env.api.as('bob').post(url, undefined, { 'if-match': '"1"' })).statusCode).toBe(
      404,
    );
    expect((await env.api.as('alice').post(url, undefined)).statusCode).toBe(400); // If-Match required
    expect((await env.api.as('alice').post(url, undefined, { 'if-match': '"7"' })).statusCode).toBe(
      409,
    );
    const ok = await env.api.as('alice').post(url, undefined, { 'if-match': '"1"' });
    expect(ok.statusCode, ok.body).toBe(200);
    expect(ok.json()).toMatchObject({ id, status: 'RETIRED', version: 2 });
    expect((await env.api.as('alice').post(url, undefined, { 'if-match': '"2"' })).statusCode).toBe(
      409,
    );
    const audit = await adminQuery(
      env.api.db,
      `SELECT 1 FROM jinxed.audit_events WHERE action = 'organization.agents.retire' AND resource_id = $1`,
      [`agent_definition:${id}`],
    );
    expect(audit).toHaveLength(1);
    // the existing Primary instance bound to the retired definition is not reused; a new one cannot be created
    expect((await start()).statusCode).toBe(409);
    // the DB refuses instances of a retired definition on every path (trigger), even for the system principal
    expect(
      await code(
        inScope(env.api.db.appPool, SYSTEM_PRINCIPAL_ID, P, async (s) =>
          s.q.query('SELECT jinxed.agent_instance_allocate($1, $2, $3, $4, $5, $6)', [
            ACME,
            P,
            'executor',
            id,
            'SHARED_TEMPLATE',
            await currentRevision(P),
          ]),
        ),
      ),
    ).toBe('JX409');
  }, 120_000);
});
