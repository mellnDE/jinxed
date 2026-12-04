import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { WorkerGatewayClient } from '@jinxed/worker-runtime';
import { SEED } from '../support/api';
import { adminQuery } from '../support/tasks';
import {
  createTask,
  createWorkerTestEnv,
  issueToken,
  projectWithBudget,
  tick,
  type WorkerTestEnv,
} from '../support/worker';
import { defineAgent, orchestratedProject } from '../support/orchestration';

// WP-06 / migration 0018: capability gating of UNVERIFIED (real, non-fake) harnesses in the database — the ADR-0021
// accepted gap "Primary/Co bindings to unverified definitions are not gated" is closed here. Every check runs against
// the real schema (admin inserts fire the same BEFORE INSERT triggers as the definer paths).
let env: WorkerTestEnv;
const ORG = SEED.orgs.acme.id;
const code = (p: Promise<unknown>) =>
  p.then(
    () => 'OK',
    (e: { code?: string; message?: string }) =>
      `${e.code ?? 'ERR'}${e.message?.startsWith('CAPABILITY_UNVERIFIED') ? ':CAPABILITY_UNVERIFIED' : ''}`,
  );
const fakeProfile = {
  kind: 'development',
  primary: { harness: 'fake', modelFamily: 'fake-family-a' },
  coOrchestrator: { harness: 'fake-harness', modelFamily: 'fake-family-b' },
  verificationProfile: null,
};
const revisionOf = async (project: string) =>
  (
    await adminQuery<{ r: number }>(
      env.api.db,
      'SELECT max(revision)::int AS r FROM jinxed.orchestration_profiles WHERE project_id = $1',
      [project],
    )
  )[0]!.r;

/**
 * Admin statement inside a transaction with the organization scope set (like every runtime path). Without a scope the
 * definer read of the definition returns nothing and the gates refuse even fake definitions (fail closed; tested
 * below).
 */
async function scoped(sql: string, params: unknown[], org: string | null = ORG): Promise<void> {
  const c = new pg.Client({ connectionString: env.api.db.adminUrl });
  await c.connect();
  try {
    await c.query('BEGIN');
    if (org) await c.query("SELECT set_config('jinxed.org_id', $1, true)", [org]);
    await c.query(sql, params);
    await c.query('COMMIT');
  } catch (e) {
    await c.query('ROLLBACK').catch(() => undefined);
    throw e;
  } finally {
    await c.end();
  }
}

/** Inserts an agent instance as the admin (the triggers apply to every inserting role). */
async function insertInstance(
  project: string,
  role: string,
  definition: string | null,
  harness: string,
  org: string | null = ORG,
): Promise<string> {
  const iid = randomUUID();
  const pid = randomUUID();
  const rev = await revisionOf(project);
  await scoped(
    `WITH u AS (INSERT INTO jinxed.users (id, external_subject, issuer, display_name, kind)
                VALUES ($2::uuid, 'instance:' || $1::text, 'jinxed:agent-instance', 'wp06 test', 'agent') RETURNING id)
     INSERT INTO jinxed.agent_instances (id, organization_id, project_id, role, assignment_mode, agent_definition_id,
                                         principal_id, harness, model_family, profile_revision)
       SELECT $1::uuid, $3::uuid, $4::uuid, $5::text, $6::text, $7::uuid, u.id, $8::text, 'family-x', $9::int FROM u`,
    [iid, pid, ORG, project, role, definition ? 'DYNAMIC' : 'DEDICATED', definition, harness, rev],
    org,
  );
  return iid;
}

let piDef: string;
let fakeDef: string;
let project: string;

beforeAll(async () => {
  env = await createWorkerTestEnv();
  piDef = await defineAgent(env, {
    ref: 'wp06-pi',
    modelFamily: 'family-pi',
    harness: 'pi',
  } as never);
  fakeDef = await defineAgent(env, { ref: 'wp06-fake', modelFamily: 'fake-family-c' });
  project = await orchestratedProject(env, 'wp06-gate', { profile: fakeProfile });
}, 180_000);
afterAll(async () => {
  await env?.close();
});

describe('0018 helper predicates', () => {
  it('harness_unverified_task_ok is the same rule as the TS gate (non-sensitive only)', async () => {
    const q = async (
      c: string | null,
      r: string | null,
      caps: string[] | null,
      z: string | null,
      role: string | null,
    ) =>
      (
        await adminQuery<{ ok: boolean }>(
          env.api.db,
          'SELECT jinxed.harness_unverified_task_ok($1, $2, $3, $4, $5) AS ok',
          [c, r, caps, z, role],
        )
      )[0]!.ok;
    expect(await q('internal', 'low', [], 'A_EXECUTION', null)).toBe(true);
    expect(await q('public', 'low', null, 'A_EXECUTION', null)).toBe(true);
    expect(await q('confidential', 'low', [], 'A_EXECUTION', null)).toBe(false);
    expect(await q('internal', 'medium', [], 'A_EXECUTION', null)).toBe(false);
    expect(await q('internal', 'low', ['external_write'], 'A_EXECUTION', null)).toBe(false);
    expect(await q('internal', 'low', [], 'B_BLIND', null)).toBe(false);
    expect(await q('internal', 'low', [], 'A_EXECUTION', 'co_orchestrator')).toBe(false);
    expect(await q(null, null, null, null, null)).toBe(false);
  });
  it('the definition really is unverified (harness ≠ fake ⇒ capability_status unverified)', async () => {
    const rows = await adminQuery<{ capability_status: string }>(
      env.api.db,
      'SELECT capability_status FROM jinxed.agent_definitions WHERE id = $1',
      [piDef],
    );
    expect(rows[0]!.capability_status).toBe('unverified');
  });
});

describe('gate 1: no orchestration / reviewer instance on an unverified harness', () => {
  it('Primary, Co, blind/adversarial reviewer and security analyst on an unverified definition → JX409', async () => {
    for (const role of [
      'primary_orchestrator',
      'co_orchestrator',
      'blind_reviewer',
      'adversarial_reviewer',
      'security_analyst',
    ]) {
      const p = await orchestratedProject(env, `wp06-${role}`, { profile: fakeProfile });
      expect(await code(insertInstance(p, role, piDef, 'pi'))).toBe('JX409:CAPABILITY_UNVERIFIED');
    }
  });
  it('a DEDICATED binding without definition needs a fake harness label', async () => {
    const p = await orchestratedProject(env, 'wp06-label', { profile: fakeProfile });
    expect(await code(insertInstance(p, 'primary_orchestrator', null, 'pi'))).toBe(
      'JX409:CAPABILITY_UNVERIFIED',
    );
    expect(await code(insertInstance(p, 'primary_orchestrator', null, 'fake-harness'))).toBe('OK');
  });
  it('an executor on an unverified definition and a reviewer on a fake definition are allowed', async () => {
    expect(await code(insertInstance(project, 'executor', piDef, 'pi'))).toBe('OK');
    expect(await code(insertInstance(project, 'blind_reviewer', fakeDef, 'fake'))).toBe('OK');
  });
  it('fail closed: without an organization scope even a fake definition is not evidenced', async () => {
    const p = await orchestratedProject(env, 'wp06-noscope', { profile: fakeProfile });
    expect(await code(insertInstance(p, 'blind_reviewer', fakeDef, 'fake', null))).toBe(
      'JX409:CAPABILITY_UNVERIFIED',
    );
  });
  it('the API path: a profile whose Primary is an unverified harness cannot start a request', async () => {
    const p = await orchestratedProject(env, 'wp06-api', {
      profile: { ...fakeProfile, primary: { harness: 'pi', modelFamily: 'family-pi' } },
    }).catch(() => null);
    if (p === null) return; // the profile was already refused (also fail closed)
    const r = await env.api
      .as('alice')
      .post(
        `/api/v1/projects/${p}/orchestration/requests`,
        { title: 'x', budget: { tokens: 1000, costMicros: 0 } },
        { 'idempotency-key': randomUUID() },
      );
    expect(r.statusCode).toBeGreaterThanOrEqual(400);
    const n = await adminQuery<{ n: number }>(
      env.api.db,
      `SELECT count(*)::int AS n FROM jinxed.agent_instances WHERE project_id = $1 AND harness = 'pi'`,
      [p],
    );
    expect(n[0]!.n).toBe(0);
  });
});

describe('gate 2: tasks bound to an unverified instance must be non-sensitive', () => {
  it('a sensitive task cannot be bound to an executor instance of an unverified definition', async () => {
    const iid = await insertInstance(project, 'executor', piDef, 'pi').catch(
      async () =>
        (
          await adminQuery<{ id: string }>(
            env.api.db,
            `SELECT id FROM jinxed.agent_instances WHERE project_id = $1 AND agent_definition_id = $2`,
            [project, piDef],
          )
        )[0]!.id,
    );
    const src = await createTask(env, project, 'wp06 template task');
    const copy = (overrides: Record<string, unknown>) =>
      scoped(
        `INSERT INTO jinxed.tasks
           SELECT (jsonb_populate_record(t, $2::jsonb)).* FROM jinxed.tasks t WHERE t.id = $1`,
        [
          src,
          JSON.stringify({
            id: randomUUID(),
            root_task_id: null,
            agent_instance_id: iid,
            ...overrides,
          }),
        ],
      );
    for (const o of [
      { risk_class: 'high' },
      { classification: 'confidential' },
      { requested_capabilities: ['external_write'] },
    ]) {
      expect(await code(copy(o))).toBe('JX409:CAPABILITY_UNVERIFIED');
    }
    // positive control: the same copy with non-sensitive attributes is accepted
    // positive control: with non-sensitive attributes the capability gate admits the row — it then reaches the WP-07
    // orchestration guard (triggers fire in name order: tasks_capability_gate before tasks_orchestration_guard),
    // which refuses a routed task outside the orchestration service for its own reason.
    const ctl = await copy({}).then(
      () => 'OK',
      (e: Error) => e.message,
    );
    expect(ctl).not.toMatch(/CAPABILITY_UNVERIFIED/);
    expect(ctl).toMatch(/orchestration/);
  });
});

describe('gate 3: lease_acquire gates on the operator GRANT (round 1 MAJOR 3)', () => {
  const enroll = async (
    p: string,
    grant: 'fake' | 'pi' | 'codex' | 'claude-code',
    caps: Record<string, unknown>,
  ) => {
    const c = new WorkerGatewayClient(env.baseUrl);
    await c.enroll(
      await issueToken(env, p, 'container', 'alice', grant),
      `w-${randomUUID().slice(0, 8)}`,
      caps,
    );
    return c;
  };

  it('a worker granted a real harness never receives a sensitive task; a fake-granted worker does', async () => {
    const p = await projectWithBudget(env, 'wp06-lease');
    const sensitive = await createTask(env, p, 'wp06 sensitive', { riskClass: 'high' });
    const plain = await createTask(env, p, 'wp06 plain');
    const real = await enroll(p, 'pi', { harness: 'pi' });
    await tick(env);
    expect((await real.acquire(30, p))?.lease.taskId).toBe(plain);
    expect(await real.acquire(30, p)).toBeNull();
    const fake = await enroll(p, 'fake', { harness: 'fake' });
    expect((await fake.acquire(30, p))?.lease.taskId).toBe(sensitive);
  });

  it('a declaration that differs from the grant is refused at enrollment (403) — also an undeclared one', async () => {
    const p = await projectWithBudget(env, 'wp06-mismatch');
    for (const [grant, caps] of [
      ['fake', { harness: 'pi' }],
      ['pi', { harness: 'fake' }],
      ['codex', {}],
      ['fake', {}],
    ] as const) {
      await expect(enroll(p, grant, caps)).rejects.toMatchObject({ status: 403 });
    }
  });

  it('a worker whose recorded declaration differs from its grant is refused at lease (42501 → 403)', async () => {
    const p = await projectWithBudget(env, 'wp06-lease-mismatch');
    await createTask(env, p, 'wp06 plain');
    const c = await enroll(p, 'pi', { harness: 'pi' });
    await tick(env);
    // simulate a tampered record: the declaration now claims fake while the grant stays pi
    await adminQuery(
      env.api.db,
      `UPDATE jinxed.workers SET capabilities = '{"harness":"fake"}'::jsonb
        WHERE capabilities ->> 'harness' = 'pi' AND harness = 'pi'`,
    );
    await expect(c.acquire(30, p)).rejects.toMatchObject({ status: 403 });
  });

  it('a real-harness worker is kept from the Primary orchestration request (sensitive role)', async () => {
    const p = await orchestratedProject(env, 'wp06-primary-lease', { profile: fakeProfile });
    const r = await env.api
      .as('alice')
      .post(
        `/api/v1/projects/${p}/orchestration/requests`,
        { title: 'plan this', goal: 'plan this', budget: { tokens: 20_000, costMicros: 0 } },
        { 'idempotency-key': randomUUID() },
      );
    expect(r.statusCode, r.body).toBe(201);
    const real = await enroll(p, 'claude-code', { harness: 'claude-code' });
    await tick(env);
    expect(await real.acquire(30, p)).toBeNull();
    const fake = await enroll(p, 'fake', { harness: 'fake' });
    expect((await fake.acquire(30, p))?.lease.taskId).toBe(r.json().taskId);
  });

  it('only fake and the three adapters can be granted; the grant is audited on the token', async () => {
    const p = await projectWithBudget(env, 'wp06-grant');
    const bad = await env.api
      .as('alice')
      .post(`/api/v1/projects/${p}/worker-enrollment-tokens`, {
        sandboxTier: 'container',
        harness: 'gpt',
      });
    expect(bad.statusCode).toBe(400);
    const ok = await env.api
      .as('alice')
      .post(`/api/v1/projects/${p}/worker-enrollment-tokens`, {
        sandboxTier: 'container',
        harness: 'codex',
      });
    expect(ok.statusCode, ok.body).toBe(201);
    expect(ok.json().harness).toBe('codex');
    const audit = await adminQuery<{ details: { harness?: string } }>(
      env.api.db,
      `SELECT details FROM jinxed.project_audit_events
        WHERE action = 'project.workers.enrollment_token_create' AND resource_id = $1`,
      [ok.json().id],
    );
    expect(audit[0]?.details.harness).toBe('codex');
  });
});
