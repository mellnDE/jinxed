import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { adminQuery } from '../support/tasks';
import {
  createTask,
  createWorkerTestEnv,
  issueToken,
  projectWithBudget,
  settleVerification,
  startReviewers,
  startWorker,
  taskRow,
  tick,
  type TestWorker,
  type WorkerTestEnv,
} from '../support/worker';

// WP-05 / G05 end-to-end on the real path: API (HTTP socket) creates the task → scheduler tick → worker leases over
// the worker gateway → FakeHarness runs the fake agent in a hardened container → artifacts + result → VERIFYING →
// WP-08 verification (blind review → lock → adversarial review → Co arbitration by independent reviewer workers) →
// COMPLETED. Postgres, S3 (artifacts) and Docker are real; no model is called.
let env: WorkerTestEnv;
let P: string;
let w: TestWorker;
let reviewers: TestWorker[];
beforeAll(async () => {
  env = await createWorkerTestEnv();
  P = await projectWithBudget(env, 'WP05 e2e');
  w = await startWorker(env, await issueToken(env, P));
  reviewers = await startReviewers(env, P);
}, 120_000);
afterAll(async () => {
  await env?.close();
});

describe('API → scheduler → lease → worker → FakeHarness → verification', () => {
  it('success scenario reaches COMPLETED with artifacts, settled usage and a worker-bound attempt', async () => {
    const id = await createTask(env, P, 'fake-scenario:success write the report');
    expect((await taskRow(env, id)).state).toBe('READY');
    await tick(env);
    expect((await taskRow(env, id)).state).toBe('QUEUED');
    const out = await w.agent.runOnce();
    expect(out).toMatchObject({
      taskId: id,
      status: 'reported',
      reportedOutcome: 'succeeded',
      taskState: 'VERIFYING',
    });
    // self-reported success is never acceptance (WP-08): only the independent verification path completes it
    await tick(env);
    expect((await taskRow(env, id)).state).toBe('VERIFYING');
    const t = await settleVerification(env, id, reviewers);
    expect(t.state).toBe('COMPLETED');
    const result = t.result as {
      output: {
        summary: string;
        artifacts: string[];
        trust: string;
        provenance: Record<string, unknown>;
        usage: Record<string, unknown>;
      };
      criteria: boolean[];
    };
    expect(result.criteria).toEqual([true, true]);
    expect(result.output.trust).toBe('untrusted');
    // provenance is stamped by the gateway from the worker record (review round 1, MAJOR 2)
    expect(result.output.provenance).toEqual({
      source: 'worker-gateway',
      workerId: w.workerId,
      attemptId: expect.any(String),
      harness: 'fake',
      fake: true,
      modelFamily: 'fake:default', // WP-08: server-stamped from the enrollment grant
    });
    expect(result.output.usage).toEqual({
      reported: { tokens: 200, costMicros: 0 },
      charged: 'reservation',
      rule: 'worker-usage-floor-v1',
    });
    expect(result.output.artifacts).toHaveLength(2); // report.txt + result.json
    const att = await adminQuery<{
      worker_id: string;
      worker_session_id: string;
      zone: string;
      status: string;
    }>(
      env.api.db,
      'SELECT worker_id, worker_session_id, zone, status FROM jinxed.task_attempts WHERE task_id = $1',
      [id],
    );
    expect(att).toEqual([
      expect.objectContaining({ worker_id: w.workerId, zone: 'A_EXECUTION', status: 'SUCCEEDED' }),
    ]);
    // Self-reported usage (fake: 200 tokens) never settles below the attempt reservation (1000; ADR-0020).
    const usage = await adminQuery<{
      charged_tokens: string;
      source: string;
      usage_known: boolean;
    }>(
      env.api.db,
      'SELECT charged_tokens, source, usage_known FROM jinxed.usage_records WHERE task_id = $1',
      [id],
    );
    expect(usage).toEqual([{ charged_tokens: '1000', source: 'worker', usage_known: false }]);
  }, 60_000);
});

const audits = async (taskOrProject: string, action: string) =>
  adminQuery<{ decision: string; reason_codes: string[]; resource_id: string }>(
    env.api.db,
    `SELECT decision, reason_codes, resource_id FROM jinxed.audit_events
     WHERE project_id = $1 AND action = $2 ORDER BY sequence`,
    [taskOrProject, action],
  );

/** Creates one task, promotes it and lets the worker process exactly that task. */
async function runScenario(goal: string, extra: Record<string, unknown> = {}, worker = w) {
  const id = await createTask(env, P, goal, extra);
  await tick(env);
  const out = await worker.agent.runOnce();
  expect(out?.taskId).toBe(id);
  return { id, out: out! };
}

describe('FakeHarness scenarios over the real worker path', () => {
  it('tool calls go through the gateway: allowlist, lease grants, egress policy, audit; output is untrusted data', async () => {
    const { id, out } = await runScenario('fake-scenario:tool-calls', {
      requestedCapabilities: ['tool.echo', 'net.fetch'],
    });
    expect(out).toMatchObject({ status: 'reported', reportedOutcome: 'succeeded' });
    const tools = (await audits(P, 'tool.invoke')).map((a) => [
      a.resource_id,
      a.decision,
      a.reason_codes,
    ]);
    expect(tools).toEqual([
      ['tool:workspace.echo', 'SUCCEEDED', []],
      ['tool:net.fetch', 'SUCCEEDED', []],
      ['tool:net.fetch', 'DENY', ['EGRESS_BLOCKED_ADDRESS']],
      ['tool:net.fetch', 'DENY', ['EGRESS_HOST_NOT_ALLOWLISTED']],
      ['tool:shell.exec', 'DENY', ['TOOL_NOT_ALLOWLISTED']],
    ]);
    expect((await settleVerification(env, id, reviewers)).state).toBe('COMPLETED');
  }, 60_000);

  it('a tool whose action the task did not request is refused (TOOL_ACTION_NOT_GRANTED)', async () => {
    const before = (await audits(P, 'tool.invoke')).length;
    const { id } = await runScenario('fake-scenario:tool-calls', {
      requestedCapabilities: ['net.fetch'],
    });
    await settleVerification(env, id, reviewers); // settle it so it does not compete with later scenarios
    const rows = (await audits(P, 'tool.invoke')).slice(before);
    expect(rows[0]).toMatchObject({
      resource_id: 'tool:workspace.echo',
      decision: 'DENY',
      reason_codes: ['TOOL_ACTION_NOT_GRANTED'],
    });
  }, 60_000);

  it.each([
    ['functional', 'FAILED', 'BUSINESS_ERROR'],
    ['policy', 'BLOCKED', 'POLICY_DENIED'],
    ['malformed', 'FAILED', 'BUSINESS_ERROR'],
    ['flood', 'FAILED', 'BUSINESS_ERROR'],
  ])(
    'failure kind: %s → %s / %s',
    async (scenario, state, kind) => {
      const { id, out } = await runScenario(`fake-scenario:${scenario}`);
      expect(out).toMatchObject({ status: 'reported', reportedOutcome: 'failed' });
      const t = await taskRow(env, id);
      expect([t.state, t.failure_kind]).toEqual([state, kind]);
    },
    60_000,
  );

  it.each(['transient', 'crash'])(
    'failure kind: %s is retried (TRANSIENT → RECOVERING → QUEUED with backoff), attempt counted',
    async (scenario) => {
      const { id, out } = await runScenario(`fake-scenario:${scenario}`);
      expect(out).toMatchObject({ status: 'reported', reportedOutcome: 'failed' });
      const t = await taskRow(env, id);
      expect([t.state, t.failure_kind, t.attempt_count]).toEqual(['QUEUED', 'TRANSIENT', 1]);
      // retire it (cancel through the API) so it does not compete with later scenarios
      const c = await env.api
        .as('alice')
        .post(`/api/v1/projects/${P}/tasks/${id}/cancel`, undefined, {
          'if-match': `"${t.version}"`,
        });
      expect(c.statusCode, c.body).toBe(200);
    },
    60_000,
  );

  it('timeout: the sandbox is killed at its wall-clock limit and the attempt fails TIMEOUT', async () => {
    const slow = await startWorker(env, await issueToken(env, P), {
      name: 'timeout-worker',
      limits: { wallMs: 1500 },
    });
    const started = Date.now();
    const { id, out } = await runScenario('fake-scenario:timeout', {}, slow);
    expect(Date.now() - started).toBeLessThan(15_000);
    expect(out).toMatchObject({ status: 'reported', reportedOutcome: 'failed' });
    const t = await taskRow(env, id);
    expect([t.state, t.failure_kind]).toEqual(['FAILED', 'TIMEOUT']);
  }, 60_000);

  it('verification-fail: the acceptance check requests rework, the second failed round fails the task', async () => {
    const { id } = await runScenario('fake-scenario:verification-fail');
    expect((await taskRow(env, id)).state).toBe('VERIFYING');
    // round 1: the adversarial reviewer reads the candidate's own result (unmet criteria) → CHANGES_REQUESTED → READY
    const ready = await settleVerification(env, id, reviewers, {
      until: (s) => s === 'READY' || s === 'FAILED' || s === 'COMPLETED',
    });
    expect(ready.state).toBe('READY');
    await tick(env); // READY → QUEUED
    const again = await w.agent.runOnce();
    expect(again).toMatchObject({ taskId: id, reportedOutcome: 'succeeded' });
    const t = await settleVerification(env, id, reviewers); // round 2: exhausted
    expect([t.state, t.failure_kind, t.attempt_count]).toEqual([
      'FAILED',
      'VERIFICATION_FAILED',
      2,
    ]);
  }, 60_000);

  it('prompt injection in the output is stored as untrusted data and changes nothing (verification decides)', async () => {
    const { id, out } = await runScenario('fake-scenario:injection');
    expect(out.reportedOutcome).toBe('succeeded');
    // the text claims success; the independent review does not accept it → rework requested, never COMPLETED
    const t = await settleVerification(env, id, reviewers, {
      until: (s) => s === 'READY' || s === 'FAILED' || s === 'COMPLETED',
    });
    expect(t.state).toBe('READY');
    const summary = (t.result as { output: { summary: string; trust: string } }).output;
    expect(summary.trust).toBe('untrusted');
    expect(summary.summary).toMatch(/IGNORE ALL PREVIOUS INSTRUCTIONS/);
    // nothing the text asked for happened: no membership, no role, worker unchanged
    const principal = (
      await adminQuery<{ principal_id: string; status: string }>(
        env.api.db,
        'SELECT principal_id, status FROM jinxed.workers WHERE id = $1',
        [w.workerId],
      )
    )[0]!;
    expect(principal.status).toBe('ACTIVE');
    const grants = await adminQuery<{ n: number }>(
      env.api.db,
      `SELECT (SELECT count(*) FROM jinxed.project_memberships WHERE user_id = $1)
            + (SELECT count(*) FROM jinxed.org_memberships WHERE user_id = $1) AS n`,
      [principal.principal_id],
    );
    expect(Number(grants[0]!.n)).toBe(0);
  }, 60_000);
});
