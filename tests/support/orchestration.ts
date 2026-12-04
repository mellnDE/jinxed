import { expect } from 'vitest';
import { OrchestrationLoop, OrchestrationService } from '@jinxed/orchestration';
import { TaskEngine } from '@jinxed/task-engine';
import { newKey, SEED } from './api';
import { adminQuery } from './tasks';
import { projectWithBudget, tick, type TestWorker, type WorkerTestEnv } from './worker';

/** WP-07 helpers: real API calls for setup; the orchestration loop is the production class (system principal). */
export type Owner = 'alice' | 'bob';

export async function defineAgent(
  env: WorkerTestEnv,
  def: {
    ref: string;
    modelFamily: string;
    capabilities?: string[];
    trustLevel?: 'low' | 'standard' | 'high';
    regions?: string[];
    maxInstances?: number;
  },
  as: Owner = 'alice',
): Promise<string> {
  const org = as === 'bob' ? SEED.orgs.globex.id : SEED.orgs.acme.id;
  const r = await env.api.as(as).post(
    `/api/v1/orgs/${org}/agent-definitions`,
    {
      harness: 'fake',
      trustLevel: 'standard',
      capabilities: [],
      regions: ['eu'],
      ...def,
    },
    { 'idempotency-key': newKey() },
  );
  expect(r.statusCode, r.body).toBe(201);
  return r.json().id as string;
}

export async function assign(
  env: WorkerTestEnv,
  projectId: string,
  role: string,
  mode: 'SHARED_TEMPLATE' | 'DEDICATED' | 'DYNAMIC',
  ref: string | null,
  as: Owner = 'alice',
): Promise<void> {
  const r = await env.api
    .as(as)
    .post(
      `/api/v1/projects/${projectId}/agent-assignments`,
      { role, mode, ...(ref ? { agentDefinitionRef: ref } : {}) },
      { 'idempotency-key': newKey() },
    );
  expect(r.statusCode, r.body).toBe(201);
}

export async function setProfile(
  env: WorkerTestEnv,
  projectId: string,
  profile: Record<string, unknown>,
  as: Owner = 'alice',
): Promise<number> {
  const cur = (await env.api.as(as).get(`/api/v1/projects/${projectId}/orchestration`)).json();
  const r = await env.api
    .as(as)
    .patch(`/api/v1/projects/${projectId}/orchestration`, profile, {
      'if-match': `"${cur.revision}"`,
    });
  expect(r.statusCode, r.body).toBe(200);
  expect(r.json().valid, JSON.stringify(r.json().problems)).toBe(true);
  return r.json().revision as number;
}

/** An ACTIVE project with budget, an orchestration profile and role assignments. */
export async function orchestratedProject(
  env: WorkerTestEnv,
  name: string,
  opts: {
    owner?: Owner;
    profile?: Record<string, unknown>;
    assignments?: {
      role: string;
      mode: 'SHARED_TEMPLATE' | 'DEDICATED' | 'DYNAMIC';
      ref: string | null;
    }[];
    quotas?: Record<string, number>;
  } = {},
): Promise<string> {
  const owner = opts.owner ?? 'alice';
  const p = await projectWithBudget(env, name, {
    owner,
    ...(opts.quotas ? { quotas: opts.quotas } : {}),
  });
  if (opts.profile) await setProfile(env, p, opts.profile, owner);
  for (const a of opts.assignments ?? []) await assign(env, p, a.role, a.mode, a.ref, owner);
  return p;
}

export async function startRequest(
  env: WorkerTestEnv,
  projectId: string,
  body: Record<string, unknown>,
  as: Owner = 'alice',
): Promise<{ taskId: string; sessionId: string; primaryInstanceId: string; coInstanceId: string }> {
  const r = await env.api
    .as(as)
    .post(
      `/api/v1/projects/${projectId}/orchestration/requests`,
      { title: 'orchestrated request', budget: { tokens: 20_000, costMicros: 0 }, ...body },
      { 'idempotency-key': newKey() },
    );
  expect(r.statusCode, r.body).toBe(201);
  return r.json();
}

export function orchestrationLoop(
  env: WorkerTestEnv,
  service?: OrchestrationService,
): OrchestrationLoop {
  return new OrchestrationLoop(
    env.api.db.appPool,
    service ?? new OrchestrationService({ engine: new TaskEngine() }),
  );
}

/** Scheduler tick + orchestration tick + one runOnce per worker, repeated until `done` holds (or the limit). */
export async function drive(
  env: WorkerTestEnv,
  workers: TestWorker[],
  done: () => Promise<boolean>,
  opts: { rounds?: number; loop?: OrchestrationLoop } = {},
): Promise<void> {
  const loop = opts.loop ?? orchestrationLoop(env);
  for (let i = 0; i < (opts.rounds ?? 25); i++) {
    if (await done()) return;
    await tick(env);
    await loop.tickOnce();
    if (await done()) return;
    await Promise.all(workers.map((w) => w.agent.runOnce()));
  }
  if (!(await done())) throw new Error('drive: condition not reached');
}

export async function planRows(env: WorkerTestEnv, requestTaskId: string) {
  return adminQuery<{
    id: string;
    round: number;
    kind: string;
    status: string;
    reason_codes: string[];
    plan_hash: string | null;
    co_task_id: string | null;
    co_instance_id: string | null;
    primary_instance_id: string;
    primary_session_id: string;
    co_session_id: string | null;
    version: number;
  }>(
    env.api.db,
    `SELECT id, round, kind, status, reason_codes, plan_hash, co_task_id, co_instance_id, primary_instance_id,
       primary_session_id, co_session_id, version
     FROM jinxed.orchestration_plans WHERE request_task_id = $1 ORDER BY round`,
    [requestTaskId],
  );
}

export async function stateOf(env: WorkerTestEnv, taskId: string): Promise<string> {
  return (
    await adminQuery<{ state: string }>(
      env.api.db,
      'SELECT state FROM jinxed.tasks WHERE id = $1',
      [taskId],
    )
  )[0]!.state;
}

/** A schema-valid FAKE plan (one executor step by default). */
export function fakePlan(
  steps: Record<string, unknown>[] = [],
  summary = 'FAKE plan',
): Record<string, unknown> {
  return {
    schemaVersion: 1,
    kind: 'plan',
    summary,
    steps:
      steps.length > 0
        ? steps
        : [
            {
              key: 'impl',
              role: 'executor',
              title: 'FAKE step',
              kind: 'general',
              goal: 'fake-scenario:success FAKE step',
              acceptanceCriteria: ['FAKE criterion'],
              budget: { tokens: 2000, costMicros: 0 },
            },
          ],
  };
}

export const step = (key: string, extra: Record<string, unknown> = {}) => ({
  key,
  role: 'executor',
  title: `FAKE ${key}`,
  kind: 'general',
  goal: `fake-scenario:success FAKE ${key}`,
  acceptanceCriteria: ['FAKE criterion'],
  budget: { tokens: 2000, costMicros: 0 },
  ...extra,
});

export const withPlan = (plan: unknown) => JSON.stringify({ fakePlan: plan });
