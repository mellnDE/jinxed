import { createHash, createHmac, randomUUID } from 'node:crypto';
import { expect } from 'vitest';
import { ActionBroker, type SubmitOutcome } from '@jinxed/action-broker';
import { FakeGitProvider, taskBranchName, type FakeDelivery } from '@jinxed/git-provider';
import { SEED, withScope } from '@jinxed/persistence';
import {
  branchResource,
  GitLifecycleService,
  gitExecutors,
  type GitRuntime,
} from '@jinxed/software-lifecycle';
import type { Lease } from '@jinxed/task-engine';
import { TrustedRunner } from '@jinxed/verification';
import { DEFAULT_SANDBOX_IMAGE } from '@jinxed/worker-runtime';
import { createTestApi, newKey, type TestApi } from './api';
import { activeProject, addMember, approve, setAutonomy } from './governance';
import {
  ACME,
  ALICE,
  adminQuery,
  asSystem,
  createAgent,
  engine,
  inScope,
  setBudget,
} from './tasks';
import { driveVerification, uploadOutput, type ReviewerBehaviour } from './verification';

/**
 * WP-10 test world: the real API (app.inject) wired to a FAKE Git provider (FakeGitProvider — deterministic, in
 * memory; NO network, never GitHub) and the fake secret broker. The provider side (installation key fingerprint,
 * webhook secret, repositories, CI checks, human reviews) is set up on the fake like an operator / GitHub would; the
 * jinxed side only through the API, the engine and the Action Broker.
 */
export interface GitTestApi {
  api: TestApi;
  provider: FakeGitProvider;
  runtime: GitRuntime;
  /** Same runtime/executors as the API's broker (engine-level agent calls with a lease). */
  broker: ActionBroker;
  service: GitLifecycleService;
}

export async function createGitTestApi(): Promise<GitTestApi> {
  // real clock: the fake provider's webhook replay window is checked against the API's clock
  const provider = new FakeGitProvider({ now: () => new Date() });
  const api = await createTestApi({ git: { providers: { fake: provider }, timeoutMs: 2_000 } });
  const runtime: GitRuntime = {
    providers: { fake: provider },
    secrets: api.secrets,
    timeoutMs: 2_000,
  };
  return {
    api,
    provider,
    runtime,
    broker: new ActionBroker({ secrets: api.secrets, executors: gitExecutors(runtime) }),
    service: new GitLifecycleService({ pool: api.db.appPool, runtime, engine }),
  };
}

export interface GitWorld {
  pid: string;
  externalId: string;
  installationId: string;
  repositoryId: string;
  providerRepoId: string;
  fullName: string;
  baseSha: string;
  keyRef: string;
  hookRef: string;
}

let worldN = 0;
// The protected baseline checks the PUSHED TREE (review round 1, B1): the candidate's `src/index.js` must export
// `answer = 42`. Artifacts sit beside the tree and cannot satisfy it.
const CHECK = Buffer.from(
  [
    "import { readFileSync } from 'node:fs';",
    'let src = "";',
    "try { src = readFileSync('/workspace/candidate/src/index.js', 'utf8'); } catch { process.exit(1); }",
    'const m = /export const answer = (\\d+);/.exec(src);',
    'process.exit(m && Number(m[1]) === 42 ? 0 : 1);',
    '',
  ].join('\n'),
);
const sha256 = (b: Buffer) => createHash('sha256').update(b).digest('hex');

/**
 * A fresh ACTIVE project (alice owner, vera admin, arno contributor) with a budget, a registered fake
 * installation + repository (registered through the API) and — unless `scope: false` — the external action scope
 * `git:<repositoryId>` (four-eyes autonomy change). Policy is configured BEFORE any verification run starts.
 */
export async function gitWorld(
  g: GitTestApi,
  o: {
    files?: Record<string, string>;
    visibility?: 'public' | 'private';
    protectedPaths?: string[];
    requiredChecks?: string[];
    requiredApprovals?: number;
    issueTaskLabels?: string[];
    scope?: boolean;
    webhook?: boolean;
    permissions?: ('read' | 'write' | 'merge')[];
    baseline?: boolean;
  } = {},
): Promise<GitWorld> {
  const n = ++worldN;
  const { api, provider } = g;
  const pid = await activeProject(api, `Git world ${n} ${randomUUID().slice(0, 6)}`);
  await addMember(api, pid, 'vera', ['project_admin']);
  await addMember(api, pid, 'arno', ['contributor']);
  await setBudget(api.db.appPool, pid, 2_000_000);
  const tag = `${provider.seed}-${n}`;
  const keyRef = `fake://acme/git-key-${tag}`;
  const hookRef = `fake://acme/git-hook-${tag}`;
  const binding = { organizationId: ACME, projectId: pid };
  api.secrets.register(keyRef, { ...binding, purposes: ['git.provider.token'] });
  api.secrets.register(hookRef, { ...binding, purposes: ['git.webhook.verify'] });
  await withScope(
    api.db.appPool,
    { principalId: ALICE, organizationId: ACME, projectIds: [pid] },
    async (q) => {
      for (const [name, ref, purpose] of [
        ['git-app-key', keyRef, 'git.provider.token'],
        ['git-webhook', hookRef, 'git.webhook.verify'],
      ] as const) {
        await q.query(
          `INSERT INTO jinxed.secret_refs (organization_id, project_id, name, ref, purposes, created_by)
           VALUES ($1, $2, $3, $4, ARRAY[$5], $6)`,
          [ACME, pid, name, ref, purpose, ALICE],
        );
      }
    },
  );
  // provider side (what the operator configures on GitHub): the installation knows the key FINGERPRINT only
  const material = async (ref: string, purpose: string) => {
    const h = await api.secrets.resolve(ref, purpose, { ...binding, principalId: ALICE });
    try {
      return h.use(purpose, (m) => m);
    } finally {
      await api.secrets.revoke(h.handleId);
    }
  };
  const externalId = `inst-${tag}`;
  provider.addInstallation({
    externalId,
    keyFingerprint: FakeGitProvider.fingerprint(await material(keyRef, 'git.provider.token')),
    permissions: o.permissions ?? ['read', 'write', 'merge'],
    ...(o.webhook === false
      ? {}
      : { webhookSecret: await material(hookRef, 'git.webhook.verify') }),
  });
  const fullName = `acme/app-${tag}`;
  const repo = provider.createRepository({
    installationId: externalId,
    fullName,
    ...(o.visibility ? { visibility: o.visibility } : {}),
    files: o.files ?? {
      'README.md': '# fake fixture repository\n',
      'src/index.js': 'export const answer = 41;\n',
      '.github/workflows/ci.yml': 'name: ci (fake fixture)\n',
    },
  });
  // M1: only collaborators with write/maintain/admin count as approvers (the fake reports 'none' for strangers)
  provider.setCollaborator(repo.providerRepoId, 'octo-reviewer', 'write');
  provider.setCollaborator(repo.providerRepoId, 'octo-critic', 'write');
  const inst = await api.as('alice').post(`/api/v1/projects/${pid}/git/installations`, {
    provider: 'fake',
    externalId,
    keySecretName: 'git-app-key', // secret-scan:allow secret ref NAME, no value
    webhookSecretName: 'git-webhook', // secret-scan:allow secret ref NAME, no value
    permissions: o.permissions ?? ['read', 'write', 'merge'],
    botLogin: `fake-app-${externalId}[bot]`,
  });
  expect(inst.statusCode, inst.body).toBe(201);
  const reg = await api.as('alice').post(`/api/v1/projects/${pid}/git/repositories`, {
    installationId: inst.json().id,
    providerRepoId: repo.providerRepoId,
    fullName,
    protectedPaths: o.protectedPaths ?? ['.github/**'],
    requiredChecks: o.requiredChecks ?? ['ci/test'],
    requiredApprovals: o.requiredApprovals ?? 1,
    issueTaskLabels: o.issueTaskLabels ?? ['jinxed'],
  });
  expect(reg.statusCode, reg.body).toBe(201);
  const repositoryId = reg.json().id as string;
  if (o.scope !== false) {
    await setAutonomy(
      api,
      pid,
      {
        preset: 'supervised',
        externalActionScope: { enabled: true, targets: [`git:${repositoryId}`] },
      },
      'vera',
    );
  }
  if (o.baseline !== false) {
    const b = await api.as('alice').post(`/api/v1/projects/${pid}/verification/test-baselines`, {
      checks: [{ name: 'unit', kind: 'test', argv: ['node', '/opt/jinxed/check.mjs'] }],
      files: [
        { path: 'check.mjs', sha256: sha256(CHECK), contentBase64: CHECK.toString('base64') },
      ],
      runnerImage: DEFAULT_SANDBOX_IMAGE,
    });
    expect(b.statusCode, b.body).toBe(201);
  }
  return {
    pid,
    externalId,
    installationId: inst.json().id,
    repositoryId,
    providerRepoId: repo.providerRepoId,
    fullName,
    baseSha: repo.headSha,
    keyRef,
    hookRef,
  };
}

/** Delivers the fake provider's queued webhook deliveries to the API (the provider → jinxed HTTP path). */
export async function deliverWebhooks(g: GitTestApi, only?: (d: FakeDelivery) => boolean) {
  const out: { status: number; body: { status: string; reason?: string } }[] = [];
  for (const d of g.provider.takeDeliveries()) {
    if (only && !only(d)) continue;
    out.push(await postDelivery(g, d));
  }
  return out;
}

export async function postDelivery(g: GitTestApi, d: FakeDelivery, provider = 'fake') {
  const r = await g.api.app.inject({
    method: 'POST',
    url: `/api/v1/webhooks/${provider}`,
    headers: { ...d.headers, 'content-type': 'application/json' },
    payload: d.body,
  });
  return { status: r.statusCode, body: r.json() as { status: string; reason?: string } };
}

/** Broker call of an agent holding `lease` (the worker gateway path, engine level). */
export function agentSubmit(
  g: GitTestApi,
  agent: string,
  pid: string,
  lease: Lease,
  input: {
    action: string;
    resourceId: string;
    payload: Record<string, unknown>;
    approvalId?: string;
  },
  key = newKey(),
): Promise<SubmitOutcome> {
  return inScope(g.api.db.appPool, agent, pid, (s) =>
    g.broker.submit(
      {
        q: s.q,
        organizationId: s.organizationId,
        projectId: s.projectId,
        principal: { id: agent, kind: 'agent', projectRoles: [] },
        correlationId: null,
        lease,
      },
      { ...input, taskId: lease.taskId, idempotencyKey: key },
    ),
  );
}

export const b64 = (s: string) => Buffer.from(s, 'utf8').toString('base64');

export interface AgentWork {
  taskId: string;
  agent: string;
  lease: Lease;
  headSha: string;
  prNumber: number;
  pullRequestId: string;
}

/**
 * The agent side of G10a for task `taskId`: lease, snapshot, push to `jinxed/task-<id>`, open the PR (policy:
 * REQUIRE_APPROVAL → a human approves → the agent resubmits), output artifact, report → VERIFYING.
 */
export async function agentWorks(
  g: GitTestApi,
  w: GitWorld,
  taskId: string,
  o: {
    changes?: Record<string, string>;
    report?: boolean;
    /** Runs with the executing agent and its lease after the PR, before the result report. */
    beforeReport?: (agent: string, lease: Lease) => Promise<void>;
  } = {},
): Promise<AgentWork> {
  const { api } = g;
  const pool = api.db.appPool;
  const agent = await createAgent(api.db, 'git-exec');
  await asSystem(pool, w.pid, (s) => engine.tick(s));
  const lease = (await inScope(pool, agent, w.pid, (s) =>
    engine.acquire(s, { ttlSeconds: 300, taskId }),
  ))!;
  expect(lease?.taskId).toBe(taskId);
  expect(lease.grantedActions).toEqual(
    expect.arrayContaining(['repo.read', 'git.branch.push', 'pr.create']),
  );
  await inScope(pool, agent, w.pid, (s) => engine.start(s, lease));
  const snap = await inScope(pool, agent, w.pid, (s) => g.service.snapshot(s, lease));
  // before the first push: the base branch head (the original fixture commit, or later merges)
  expect(snap.branchExists).toBe(false);
  expect(snap.headSha).toMatch(/^[0-9a-f]{40}$/);
  expect(snap.fake).toBe(true);
  const changes = Object.entries(o.changes ?? { 'src/index.js': 'export const answer = 42;\n' });
  const push = await agentSubmit(g, agent, w.pid, lease, {
    action: 'git.branch.push',
    resourceId: branchResource(w.repositoryId, taskBranchName(taskId)),
    payload: {
      parentSha: snap.headSha,
      message: 'fix: answer (fake agent)',
      changes: changes.map(([path, c]) => ({ path, contentBase64: b64(c) })),
    },
  });
  expect(push.status, JSON.stringify(push)).toBe('executed');
  const headSha = (push as unknown as { execution: { result: { sha: string } } }).execution.result
    .sha;
  const prInput = {
    action: 'pr.create',
    resourceId: branchResource(w.repositoryId, taskBranchName(taskId)),
    payload: { title: 'Fix the answer', change: 'answer 41 → 42', risks: ['none known'] },
  };
  const prKey = newKey();
  const first = await agentSubmit(g, agent, w.pid, lease, prInput, prKey);
  expect(first.status, JSON.stringify(first)).toBe('approval_required');
  const approvalId = (first as { approval: { id: string } }).approval.id;
  expect((await approve(api, w.pid, approvalId, 'vera')).statusCode).toBe(200);
  const pr = await agentSubmit(g, agent, w.pid, lease, { ...prInput, approvalId }, prKey);
  expect(pr.status, JSON.stringify(pr)).toBe('executed');
  const prResult = (
    pr as unknown as { execution: { result: { number: number; pullRequestId: string } } }
  ).execution.result;
  if (o.beforeReport) await o.beforeReport(agent, lease);
  if (o.report !== false) {
    const ref = await uploadOutput(api, agent, w.pid, lease, 'result.txt', 'pushed fix');
    const r = await inScope(pool, agent, w.pid, (s) =>
      engine.reportSuccess(s, lease, {
        output: { summary: `pushed ${headSha}`, artifacts: [ref] },
        criteria: [true, true],
      }),
    );
    expect(r.status).toBe('applied');
  }
  return {
    taskId,
    agent,
    lease,
    headSha,
    prNumber: prResult.number,
    pullRequestId: prResult.pullRequestId,
  };
}

/**
 * Independent WP-08 verification of the subject (in-process fake blind + adversarial reviewers, the project's Co
 * agent) with the REAL trusted runner (container sandbox) executing the protected baseline. Returns the final state.
 */
export async function verify(
  g: GitTestApi,
  w: GitWorld,
  taskId: string,
  o: { behaviour?: ReviewerBehaviour; gitTrees?: boolean } = {},
): Promise<string> {
  const { api } = g;
  const rB = await createAgent(api.db, 'git-blind');
  const rC = await createAgent(api.db, 'git-adv');
  // B1: the runner reads the candidate TREE at the frozen head (system read) and re-hashes it
  const runner = new TrustedRunner({
    pool: api.db.appPool,
    store: api.objects.store,
    ...(o.gitTrees === false ? {} : { gitTrees: (t) => g.service.candidateTree(t) }),
  });
  let state = '';
  for (let i = 0; i < 8; i++) {
    state = await driveVerification(api, engine, w.pid, taskId, [rB, rC], {
      maxSteps: 4,
      ...(o.behaviour ? { behaviour: o.behaviour } : {}),
    });
    if (['COMPLETED', 'FAILED', 'BLOCKED', 'CANCELLED'].includes(state)) return state;
    const runs = await adminQuery<{ id: string; status: string }>(
      api.db,
      `SELECT id, status FROM jinxed.verification_runs WHERE subject_task_id = $1 ORDER BY round DESC LIMIT 1`,
      [taskId],
    );
    if (runs[0]) await runner.runOne(ACME, w.pid, runs[0].id);
  }
  return state;
}

/** Creates the task of a labelled issue through polling (POST …/git/reconcile) and returns its id. */
export async function issueTask(g: GitTestApi, w: GitWorld, title = 'The answer is wrong') {
  const issue = g.provider.simulateIssue(w.providerRepoId, {
    title,
    body: 'Expected 42.',
    labels: ['jinxed', 'bug'],
  });
  const rec = await g.api.as('alice').post(`/api/v1/projects/${w.pid}/git/reconcile`);
  expect(rec.statusCode, rec.body).toBe(200);
  const list = await g.api.as('alice').get(`/api/v1/projects/${w.pid}/git/issues`);
  const row = (
    list.json().items as { number: number; workTaskId: string | null; id: string }[]
  ).find((i) => i.number === issue.number);
  expect(row?.workTaskId, `${rec.body} ${list.body}`).toBeTruthy();
  return { issueNumber: issue.number, issueId: row!.id, taskId: row!.workTaskId! };
}

/** CI green + a human provider approval at the head, delivered by webhook. */
export async function ciAndApproval(g: GitTestApi, w: GitWorld, work: AgentWork) {
  g.provider.simulateCheck(w.providerRepoId, work.headSha, 'ci/test', 'success');
  g.provider.simulateReview(w.providerRepoId, work.prNumber, 'octo-reviewer', 'APPROVED');
  const res = await deliverWebhooks(g);
  for (const r of res) expect(r.status, JSON.stringify(r)).toBeLessThan(300);
}

/** The human merge flow: 202 approval (bound to the head SHA) → a second human approves → resubmit → 200. */
export async function mergeWithApproval(
  g: GitTestApi,
  w: GitWorld,
  pullRequestId: string,
  expectedHeadSha: string,
  approver: 'vera' | 'alice' = 'vera',
  requester: 'alice' | 'vera' = 'alice',
) {
  const url = `/api/v1/projects/${w.pid}/git/pull-requests/${pullRequestId}/merge`;
  const key = newKey();
  const first = await g.api
    .as(requester)
    .post(url, { expectedHeadSha }, { 'idempotency-key': key });
  if (first.statusCode !== 202) return { first, final: first };
  const approvalId = first.json().approval.id as string;
  expect(first.json().approval.resourceVersion).toBe(expectedHeadSha);
  expect((await approve(g.api, w.pid, approvalId, approver)).statusCode).toBe(200);
  const final = await g.api
    .as(requester)
    .post(url, { expectedHeadSha, approvalId }, { 'idempotency-key': key });
  return { first, final, approvalId };
}

/** issue → task → agent push + PR → WP-08 verification (COMPLETED) → CI + human approval (unless disabled). */
export async function readyPr(
  g: GitTestApi,
  w: GitWorld,
  o: {
    title?: string;
    changes?: Record<string, string>;
    ci?: 'success' | 'failure' | 'in_progress' | false;
    approval?: boolean;
  } = {},
) {
  const { taskId, issueId } = await issueTask(g, w, o.title ?? `Issue ${randomUUID().slice(0, 8)}`);
  const work = await agentWorks(g, w, taskId, o.changes ? { changes: o.changes } : {});
  expect(await verify(g, w, taskId)).toBe('COMPLETED');
  if (o.ci !== false) {
    g.provider.simulateCheck(w.providerRepoId, work.headSha, 'ci/test', o.ci ?? 'success');
  }
  if (o.approval !== false) {
    g.provider.simulateReview(w.providerRepoId, work.prNumber, 'octo-reviewer', 'APPROVED');
  }
  for (const r of await deliverWebhooks(g)) expect(r.status, JSON.stringify(r)).toBeLessThan(300);
  return { ...work, issueId };
}

export async function eligibility(g: GitTestApi, w: GitWorld, pullRequestId: string, sha?: string) {
  const r = await g.api
    .as('alice')
    .get(
      `/api/v1/projects/${w.pid}/git/pull-requests/${pullRequestId}/merge-eligibility${sha ? `?expectedHeadSha=${sha}` : ''}`,
    );
  expect(r.statusCode, r.body).toBe(200);
  return r.json().report as { eligible: boolean; reasons: string[] };
}

/**
 * Signs a fake-provider delivery with the world's webhook secret (the PROVIDER side of the signature; used by the
 * spoof/replay tests to forge deliveries that are correctly signed but stale, or signed with another secret).
 */
export async function signFake(
  g: GitTestApi,
  w: GitWorld,
  body: Buffer,
  o: { ts?: number; deliveryId?: string; event?: string; secretRef?: string } = {},
) {
  const ref = o.secretRef ?? w.hookRef;
  const h = await g.api.secrets.resolve(ref, 'git.webhook.verify', {
    organizationId: ACME,
    projectId: w.pid,
    principalId: ALICE,
  });
  const ts = o.ts ?? Math.floor(Date.now() / 1000);
  try {
    const sig = h.use('git.webhook.verify', (m) =>
      createHmac('sha256', m)
        .update(Buffer.concat([Buffer.from(`${ts}.`), body]))
        .digest('hex'),
    );
    const id = o.deliveryId ?? `forged-${randomUUID()}`;
    return {
      deliveryId: id,
      event: o.event ?? 'issues',
      body,
      headers: {
        'content-type': 'application/json',
        'x-jinxed-fake-delivery': id,
        'x-jinxed-fake-event': o.event ?? 'issues',
        'x-jinxed-fake-timestamp': String(ts),
        'x-jinxed-fake-signature': `sha256=${sig}`,
      },
    } satisfies FakeDelivery;
  } finally {
    await g.api.secrets.revoke(h.handleId);
  }
}

export const reasonsOf = (r: { json(): { error?: { details?: { reasonCodes?: string[] } } } }) =>
  r.json().error?.details?.reasonCodes ?? [];

export { SEED };
