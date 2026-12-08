import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { chmod, mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { SchedulerLoop } from '@jinxed/communication';
import type { AgentHarness } from '@jinxed/contracts';
import {
  AntigravityAdapter,
  ClaudeCodeAdapter,
  CodexAdapter,
  GeminiCliAdapter,
  LocalProcessTransport,
  SessionHomes,
  gateForKind,
  getHarnessOutputSecretScan,
} from '@jinxed/harness-adapters';
import { OrchestrationLoop, OrchestrationService } from '@jinxed/orchestration';
import { SEED } from '@jinxed/persistence';
import { TaskEngine } from '@jinxed/task-engine';
import { VerificationLoop, VerificationService } from '@jinxed/verification';
import {
  GatewayError,
  HandleRegistry,
  WorkerAgent,
  WorkerGatewayClient,
  WorkspaceManager,
} from '@jinxed/worker-runtime';
import { createTestApi, newKey, type TestApi } from '../support/api';
import { activeProject } from '../support/governance';
import { adminQuery } from '../support/tasks';

type SubscriptionHarnessKind = 'claude-code' | 'codex' | 'antigravity' | 'gemini-cli';

const SIM_MAP: Record<SubscriptionHarnessKind, string> = {
  'claude-code': 'tests/support/harness-sims/claude-stream.mjs',
  codex: 'tests/support/harness-sims/codex-exec.mjs',
  antigravity: 'tests/support/harness-sims/antigravity-headless.mjs',
  'gemini-cli': 'tests/support/harness-sims/gemini-stream.mjs',
};

describe('M2.5 operator_cli_session subscription parity: (co-)orchestration, blind/adversarial/arbitration & A2A', () => {
  let api: TestApi;
  let baseUrl: string;
  let root: string;

  beforeAll(async () => {
    api = await createTestApi({ worker: { fetchAllowlist: [] } });
    baseUrl = await api.app.listen({ port: 0, host: '127.0.0.1' });
    const wsBase = existsSync('/dev/shm') ? '/dev/shm' : tmpdir();
    root = await mkdtemp(join(wsBase, 'jinxed-sub-collab-'));
    await chmod(root, 0o711);
  }, 120_000);

  afterAll(async () => {
    await api?.close();
    if (root) await rm(root, { recursive: true, force: true });
  });

  async function setupProject(name: string): Promise<string> {
    const projectId = await activeProject(api, name);
    const b = await api
      .as('alice')
      .put(
        `/api/v1/projects/${projectId}/budget`,
        { limit: { tokens: 1_000_000, costMicros: 1_000_000 } },
        { 'if-match': '"0"' },
      );
    expect(b.statusCode, b.body).toBe(200);
    const cur = (await api.as('alice').get(`/api/v1/projects/${projectId}`)).json();
    const p = await api
      .as('alice')
      .patch(
        `/api/v1/projects/${projectId}`,
        { allowOperatorAttested: true },
        { 'if-match': `"${cur.version}"` },
      );
    expect(p.statusCode, p.body).toBe(200);
    return projectId;
  }

  async function configureSubscriptionOrchestration(
    projectId: string,
    opts: {
      primary: { harness: SubscriptionHarnessKind; modelFamily: string };
      coOrchestrator: { harness: SubscriptionHarnessKind; modelFamily: string };
    },
  ): Promise<void> {
    const primRef = `sub-prim-${randomUUID().slice(0, 6)}`;
    const coRef = `sub-co-${randomUUID().slice(0, 6)}`;

    for (const [ref, spec] of [
      [primRef, opts.primary],
      [coRef, opts.coOrchestrator],
    ] as const) {
      const defRes = await api.as('alice').post(
        `/api/v1/orgs/${SEED.orgs.acme.id}/agent-definitions`,
        {
          ref,
          harness: spec.harness,
          modelFamily: spec.modelFamily,
          trustLevel: 'high',
          authMode: 'operator_cli_session',
          executionMode: 'headless_cli',
          capabilityStatus: 'operator_attested',
          operatorTermsAck: true,
        },
        { 'idempotency-key': newKey() },
      );
      expect(defRes.statusCode, defRes.body).toBe(201);
    }

    for (const [role, ref] of [
      ['primary_orchestrator', primRef],
      ['co_orchestrator', coRef],
      ['executor', primRef],
    ] as const) {
      const asgRes = await api
        .as('alice')
        .post(
          `/api/v1/projects/${projectId}/agent-assignments`,
          { role, mode: 'DEDICATED', agentDefinitionRef: ref },
          { 'idempotency-key': newKey() },
        );
      expect(asgRes.statusCode, asgRes.body).toBe(201);
    }

    const curProf = (
      await api.as('alice').get(`/api/v1/projects/${projectId}/orchestration`)
    ).json();
    const patchProf = await api.as('alice').patch(
      `/api/v1/projects/${projectId}/orchestration`,
      {
        kind: 'general',
        primary: opts.primary,
        coOrchestrator: opts.coOrchestrator,
        verificationProfile: null,
        allocation: { requireIndependentCoFamily: true },
      },
      { 'if-match': `"${curProf.revision}"` },
    );
    expect(patchProf.statusCode, patchProf.body).toBe(200);
    expect(patchProf.json().valid, JSON.stringify(patchProf.json().problems)).toBe(true);
  }

  async function enrollSubscriptionWorker(
    projectId: string,
    opts: {
      name: string;
      harness: SubscriptionHarnessKind;
      modelFamily: string;
      servesRole?: 'co_orchestrator';
      supportedRoles?: string[];
    },
  ) {
    const tokRes = await api.as('alice').post(
      `/api/v1/projects/${projectId}/worker-enrollment-tokens`,
      {
        sandboxTier: 'container',
        harness: opts.harness,
        modelFamily: opts.modelFamily,
        authMode: 'operator_cli_session',
        executionMode: 'headless_cli',
        capabilityStatus: 'operator_attested',
        operatorTermsAck: true,
        ...(opts.servesRole ? { servesRole: opts.servesRole } : {}),
        ...(opts.supportedRoles ? { supportedRoles: opts.supportedRoles } : {}),
      },
      { 'idempotency-key': newKey() },
    );
    expect(tokRes.statusCode, tokRes.body).toBe(201);
    const token = tokRes.json().token as string;

    const client = new WorkerGatewayClient(baseUrl);
    const enrolled = await client.enroll(token, opts.name, { harness: opts.harness });

    const handles = new HandleRegistry();
    const workerRoot = join(root, `w-${enrolled.workerId}`);
    const opHome = join(workerRoot, 'op-home');
    await mkdir(opHome, { recursive: true, mode: 0o700 });
    const workspaces = new WorkspaceManager(join(workerRoot, 'ws'));
    await workspaces.init();
    const homes = new SessionHomes(join(workerRoot, 'homes'));

    const adapterOpts = {
      transport: new LocalProcessTransport(),
      executable: {
        command: process.execPath,
        prefixArgs: [resolve(process.cwd(), SIM_MAP[opts.harness])],
      },
      handles,
      homes,
      profile: 'test',
      operatorTermsAck: true,
      operatorHomeDir: opHome,
      allowOperatorAttested: true,
    };

    let harness: AgentHarness;
    switch (opts.harness) {
      case 'claude-code':
        harness = new ClaudeCodeAdapter(adapterOpts);
        break;
      case 'codex':
        harness = new CodexAdapter(adapterOpts);
        break;
      case 'antigravity':
        harness = new AntigravityAdapter(adapterOpts);
        break;
      case 'gemini-cli':
        harness = new GeminiCliAdapter(adapterOpts);
        break;
    }

    const scan = getHarnessOutputSecretScan(harness);
    const agent = new WorkerAgent({
      client,
      organizationId: enrolled.organizationId,
      harness,
      handles,
      workspaces,
      leaseTtlSeconds: 30,
      maxRunMs: 60_000,
      pollMs: 100,
      authMode: 'operator_cli_session',
      executionMode: 'headless_cli',
      capabilityStatus: 'operator_attested',
      allowOperatorAttested: true,
      operatorTermsAck: true,
      operatorHomeDir: opHome,
      taskGate: (task) =>
        gateForKind(opts.harness, task, {
          capabilityStatus: 'operator_attested',
          allowOperatorAttested: true,
        }),
      ...(scan ? { outputSecretScan: scan } : {}),
    });

    return { client, agent, harness, workerId: enrolled.workerId, principalId: enrolled.workerId };
  }

  const runLoopsOnce = async (orch?: OrchestrationLoop) => {
    await new SchedulerLoop(api.db.appPool, new TaskEngine(), null).tickOnce();
    if (orch) await orch.tickOnce();
    await new VerificationLoop(
      api.db.appPool,
      new VerificationService({ engine: new TaskEngine() }),
    ).tickOnce();
  };

  it('supports (co-)orchestration planning, review & delegation purely via subscription CLI sessions', async () => {
    const P = await setupProject('M2.5 Subscription Co-Orchestration');
    await configureSubscriptionOrchestration(P, {
      primary: { harness: 'claude-code', modelFamily: 'anthropic' },
      coOrchestrator: { harness: 'codex', modelFamily: 'openai' },
    });

    const primary = await enrollSubscriptionWorker(P, {
      name: 'sub-claude-prim',
      harness: 'claude-code',
      modelFamily: 'anthropic',
      supportedRoles: ['primary_orchestrator', 'executor'],
    });
    const co = await enrollSubscriptionWorker(P, {
      name: 'sub-codex-co',
      harness: 'codex',
      modelFamily: 'openai',
      servesRole: 'co_orchestrator',
      supportedRoles: ['co_orchestrator', 'arbiter'],
    });

    const orch = new OrchestrationLoop(
      api.db.appPool,
      new OrchestrationService({ engine: new TaskEngine() }),
    );

    const reqRes = await api.as('alice').post(
      `/api/v1/projects/${P}/orchestration/requests`,
      {
        title: 'Subscription orchestrated request',
        goal: 'sim-scenario:auto-role Plan and delegate a subscription deliverable',
        budget: { tokens: 100_000, costMicros: 100_000 },
      },
      { 'idempotency-key': newKey() },
    );
    expect(reqRes.statusCode, reqRes.body).toBe(201);
    const requestTaskId = reqRes.json().taskId as string;

    // 1. Primary (claude-code subscription) drafts PlanProposal
    await new SchedulerLoop(api.db.appPool, new TaskEngine(), null).tickOnce();
    const primRes = await primary.agent.runOnce();
    expect(primRes).toMatchObject({ taskId: requestTaskId, reportedOutcome: 'succeeded' });

    // 2. Orchestration validates plan + creates Zone B co_orchestrator review task
    await orch.tickOnce();
    await new SchedulerLoop(api.db.appPool, new TaskEngine(), null).tickOnce();

    // 3. Co-Orchestrator (codex subscription) approves plan
    const coRes = await co.agent.runOnce();
    expect(coRes).toMatchObject({ reportedOutcome: 'succeeded' });

    // 4. Orchestration materializes delegated child task
    await orch.tickOnce();
    const plansRes = await api
      .as('alice')
      .get(`/api/v1/projects/${P}/orchestration/plans?requestTaskId=${requestTaskId}`);
    expect(plansRes.statusCode).toBe(200);
    const plans = plansRes.json().items as Array<{
      id: string;
      status: string;
      review: { decision: string } | null;
    }>;
    expect(plans).toHaveLength(1);
    expect(plans[0]).toMatchObject({
      status: 'MATERIALIZED',
      review: { decision: 'APPROVE' },
    });

    const children = await adminQuery<{ id: string; title: string; state: string }>(
      api.db,
      `SELECT id, title, state FROM jinxed.tasks
       WHERE project_id = $1 AND root_task_id = $2 AND id <> $2 AND COALESCE(orchestration_role, '') <> 'co_orchestrator'`,
      [P, requestTaskId],
    );
    expect(children).toHaveLength(1);
    const childId = children[0]!.id;

    // 5. Subscription executor completes the delegated step into VERIFYING
    await new SchedulerLoop(api.db.appPool, new TaskEngine(), null).tickOnce();
    const execRes = await primary.agent.runOnce();
    expect(execRes).toMatchObject({
      taskId: childId,
      reportedOutcome: 'succeeded',
      taskState: 'VERIFYING',
    });
  }, 120_000);

  it('supports standard verification (blind review + adversarial review + arbitration) via 4 distinct subscription CLIs', async () => {
    const P = await setupProject('M2.5 Subscription Blind+Adversarial+Arbitration');
    await configureSubscriptionOrchestration(P, {
      primary: { harness: 'claude-code', modelFamily: 'anthropic' },
      coOrchestrator: { harness: 'codex', modelFamily: 'openai' },
    });

    const executor = await enrollSubscriptionWorker(P, {
      name: 'sub-exec-claude',
      harness: 'claude-code',
      modelFamily: 'anthropic',
      supportedRoles: ['executor'],
    });
    const blind = await enrollSubscriptionWorker(P, {
      name: 'sub-blind-agy',
      harness: 'antigravity',
      modelFamily: 'antigravity',
      supportedRoles: ['blind_reviewer'],
    });
    const adversarial = await enrollSubscriptionWorker(P, {
      name: 'sub-adv-gemini',
      harness: 'gemini-cli',
      modelFamily: 'google',
      supportedRoles: ['adversarial_reviewer'],
    });
    const arbiter = await enrollSubscriptionWorker(P, {
      name: 'sub-arb-codex',
      harness: 'codex',
      modelFamily: 'openai',
      servesRole: 'co_orchestrator',
      supportedRoles: ['co_orchestrator', 'arbiter'],
    });

    const taskRes = await api.as('alice').post(
      `/api/v1/projects/${P}/tasks`,
      {
        title: 'Subscription full standard verification',
        kind: 'general',
        input: { goal: 'sim-scenario:auto-role Produce subscription-verified deliverable' },
        acceptanceCriteria: ['subscription deliverable verified cleanly'],
        budget: { tokens: 120_000, costMicros: 0 },
        verificationProfile: 'standard',
      },
      { 'idempotency-key': newKey() },
    );
    expect(taskRes.statusCode, taskRes.body).toBe(201);
    const taskId = taskRes.json().id as string;

    let finalState = '';
    for (let i = 0; i < 24; i++) {
      await runLoopsOnce();
      const [row] = await adminQuery<{ state: string }>(
        api.db,
        'SELECT state FROM jinxed.tasks WHERE id = $1',
        [taskId],
      );
      finalState = row!.state;
      if (finalState === 'COMPLETED' || finalState === 'FAILED') break;
      await Promise.all([
        executor.agent.runOnce(),
        blind.agent.runOnce(),
        adversarial.agent.runOnce(),
        arbiter.agent.runOnce(),
      ]);
    }
    expect(finalState).toBe('COMPLETED');

    const runsRes = await api.as('alice').get(`/api/v1/projects/${P}/verification/runs`);
    expect(runsRes.statusCode).toBe(200);
    const run = (
      runsRes.json().items as Array<{
        id: string;
        outcome: string;
        gates: { blindLocked: boolean; adversarialReviewed: boolean; independent: boolean };
      }>
    )[0]!;
    expect(run.outcome).toBe('ACCEPTED');
    expect(run.gates).toMatchObject({
      blindLocked: true,
      adversarialReviewed: true,
      independent: true,
    });

    const reviews = await adminQuery<{ kind: string; status: string; fake: boolean }>(
      api.db,
      'SELECT kind, status, fake FROM jinxed.reviews WHERE run_id = $1 ORDER BY kind',
      [run.id],
    );
    expect(reviews).toEqual([
      { kind: 'ADVERSARIAL', status: 'SUBMITTED', fake: false },
      { kind: 'BLIND', status: 'LOCKED', fake: false },
    ]);
  }, 120_000);

  it('supports A2A messaging across subscription CLI tasks while blocking Zone B blind tasks (403 ZONE_BLIND_DENIED)', async () => {
    const P = await setupProject('M2.5 Subscription A2A Isolation');
    const wA1 = await enrollSubscriptionWorker(P, {
      name: 'sub-a2a-claude',
      harness: 'claude-code',
      modelFamily: 'anthropic',
      supportedRoles: ['executor'],
    });
    const wA2 = await enrollSubscriptionWorker(P, {
      name: 'sub-a2a-gemini',
      harness: 'gemini-cli',
      modelFamily: 'google',
      supportedRoles: ['executor'],
    });
    const wExec3 = await enrollSubscriptionWorker(P, {
      name: 'sub-a2a-codex',
      harness: 'codex',
      modelFamily: 'openai',
      supportedRoles: ['executor'],
    });
    const wBlind = await enrollSubscriptionWorker(P, {
      name: 'sub-a2a-blind-agy',
      harness: 'antigravity',
      modelFamily: 'antigravity',
      supportedRoles: ['blind_reviewer'],
    });

    const t1Id = (
      await api.as('alice').post(
        `/api/v1/projects/${P}/tasks`,
        {
          title: 'Sub A2A Sender',
          kind: 'general',
          input: { goal: 'sim-scenario:auto-role Coordinate via A2A' },
          acceptanceCriteria: ['done'],
          budget: { tokens: 10_000, costMicros: 0 },
          verificationProfile: 'peer_review',
        },
        { 'idempotency-key': newKey() },
      )
    ).json().id as string;
    const t2Id = (
      await api.as('alice').post(
        `/api/v1/projects/${P}/tasks`,
        {
          title: 'Sub A2A Receiver',
          kind: 'general',
          input: { goal: 'sim-scenario:auto-role Receive A2A handoff' },
          acceptanceCriteria: ['done'],
          budget: { tokens: 10_000, costMicros: 0 },
          verificationProfile: 'peer_review',
        },
        { 'idempotency-key': newKey() },
      )
    ).json().id as string;

    await runLoopsOnce();
    const acq1 = (await wA1.client.acquire(60, P))!;
    const acq2 = (await wA2.client.acquire(60, P))!;
    expect(acq1.task.zone).toBe('A_EXECUTION');
    expect(acq2.task.zone).toBe('A_EXECUTION');
    const l1 = {
      projectId: P,
      taskId: acq1.lease.taskId,
      attemptId: acq1.lease.attemptId,
      fencingToken: acq1.lease.fencingToken,
    };
    const l2 = {
      projectId: P,
      taskId: acq2.lease.taskId,
      attemptId: acq2.lease.attemptId,
      fencingToken: acq2.lease.fencingToken,
    };
    await wA1.client.start(l1);
    await wA2.client.start(l2);

    const peerTaskId = acq1.lease.taskId === t1Id ? t2Id : t1Id;
    const sent = await wA1.client.sendMessage(l1, {
      recipientId: `task:${peerTaskId}`,
      type: 'question',
      idempotencyKey: `sub-a2a-${randomUUID()}`,
      classification: 'internal',
      payload: { schemaVersion: 1, handoff: 'subscription-cli-ok' },
      artifactRefs: [],
    });
    expect(sent.status).toBe('QUEUED');

    const polled = await wA2.client.pollMessages(l2);
    expect(polled.messages).toHaveLength(1);
    expect(polled.messages[0]).toMatchObject({
      messageId: sent.messageId,
      payload: { schemaVersion: 1, handoff: 'subscription-cli-ok' },
    });
    expect(await wA2.client.ackMessage(l2, sent.messageId)).toEqual({ acknowledged: true });
    expect((await wA2.client.pollMessages(l2)).messages).toEqual([]);

    // Standard task -> Zone B blind task -> A2A blocked with 403 ZONE_BLIND_DENIED
    const t3Id = (
      await api.as('alice').post(
        `/api/v1/projects/${P}/tasks`,
        {
          title: 'Sub A2A Blind Subject',
          kind: 'general',
          input: { goal: 'sim-scenario:auto-role Subject for blind A2A gate' },
          acceptanceCriteria: ['done'],
          budget: { tokens: 20_000, costMicros: 0 },
          verificationProfile: 'standard',
        },
        { 'idempotency-key': newKey() },
      )
    ).json().id as string;

    await new SchedulerLoop(api.db.appPool, new TaskEngine(), null).tickOnce();
    const r3 = await wExec3.agent.runOnce();
    expect(r3).toMatchObject({
      taskId: t3Id,
      reportedOutcome: 'succeeded',
      taskState: 'VERIFYING',
    });

    await runLoopsOnce();
    await runLoopsOnce();
    const acqBlind = (await wBlind.client.acquire(60, P))!;
    expect(acqBlind.task.zone).toBe('B_BLIND');
    const lBlind = {
      projectId: P,
      taskId: acqBlind.lease.taskId,
      attemptId: acqBlind.lease.attemptId,
      fencingToken: acqBlind.lease.fencingToken,
    };
    await wBlind.client.start(lBlind);

    await expect(wBlind.client.pollMessages(lBlind)).rejects.toSatisfy(
      (e: unknown) =>
        e instanceof GatewayError && e.status === 403 && e.reason === 'ZONE_BLIND_DENIED',
    );
    await expect(
      wBlind.client.sendMessage(lBlind, {
        recipientId: `task:${l2.taskId}`,
        type: 'notification',
        idempotencyKey: `sub-blind-out-${randomUUID()}`,
        classification: 'internal',
        payload: { blocked: true },
        artifactRefs: [],
      }),
    ).rejects.toSatisfy(
      (e: unknown) =>
        e instanceof GatewayError && e.status === 403 && e.reason === 'ZONE_BLIND_DENIED',
    );
    await expect(
      wA1.client.sendMessage(l1, {
        recipientId: `task:${lBlind.taskId}`,
        type: 'notification',
        idempotencyKey: `sub-blind-in-${randomUUID()}`,
        classification: 'internal',
        payload: { blocked: true },
        artifactRefs: [],
      }),
    ).rejects.toSatisfy(
      (e: unknown) =>
        e instanceof GatewayError && e.status === 403 && e.reason === 'ZONE_BLIND_DENIED',
    );
  }, 120_000);
});
