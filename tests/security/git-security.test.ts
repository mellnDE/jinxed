import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ActionBroker, type Executor } from '@jinxed/action-broker';
import { taskBranchName } from '@jinxed/git-provider';
import { withScope } from '@jinxed/persistence';
import { branchResource, prResource } from '@jinxed/software-lifecycle';
import { ACME, ALICE, adminQuery, asSystem, createAgent, engine, inScope } from '../support/tasks';
import {
  agentSubmit,
  agentWorks,
  b64,
  createGitTestApi,
  deliverWebhooks,
  eligibility,
  gitWorld,
  issueTask,
  mergeWithApproval,
  postDelivery,
  readyPr,
  reasonsOf,
  signFake,
  type GitTestApi,
  type GitWorld,
} from '../support/git';

// WP-10 security suite (fake provider only — no network): every merge blocker of the gate (CI, stale SHA, missing
// approval, changes requested, protected path), webhook spoof / replay / staleness, revoked scope (policy scope,
// installation, provider-side revocation), agent limits (own branch only, no merge), executor injection and secret
// canaries. Each refusal is the production path (policy engine, executor, DB guard, RLS).
let g: GitTestApi;
let admin: pg.Client;
beforeAll(async () => {
  g = await createGitTestApi();
  admin = new pg.Client({ connectionString: g.api.db.adminUrl });
  await admin.connect();
}, 120_000);
afterAll(async () => {
  await admin?.end();
  await g?.api.close();
});

const auditReasons = async (pid: string, action: string) =>
  (
    await adminQuery<{ decision: string; reason_codes: string[] }>(
      g.api.db,
      `SELECT decision, reason_codes FROM jinxed.audit_events WHERE project_id = $1 AND action = $2 ORDER BY sequence`,
      [pid, action],
    )
  ).flatMap((r) => r.reason_codes);

describe('merge gate blockers (each blocks; the provider merge is never called)', () => {
  let w: GitWorld;
  beforeAll(async () => {
    w = await gitWorld(g);
  }, 120_000);

  it('CI failure blocks', async () => {
    const pr = await readyPr(g, w, { ci: 'failure' });
    expect((await eligibility(g, w, pr.pullRequestId)).reasons).toEqual(['CI_FAILED']);
    const before = g.provider.calls.get('merge') ?? 0;
    const m = await mergeWithApproval(g, w, pr.pullRequestId, pr.headSha);
    expect(m.final.statusCode, m.final.body).toBe(403);
    expect(reasonsOf(m.final)).toEqual(['MERGE_GATE_BLOCKED', 'CI_FAILED']);
    expect(g.provider.calls.get('merge') ?? 0).toBe(before);
    // pending CI blocks as well
    g.provider.simulateCheck(w.providerRepoId, pr.headSha, 'ci/test', 'in_progress');
    await deliverWebhooks(g);
    expect((await eligibility(g, w, pr.pullRequestId)).reasons).toEqual(
      expect.arrayContaining(['CI_PENDING']),
    );
  }, 120_000);

  it('a missing approval blocks; a bot approval and an approval at another SHA do not count', async () => {
    const pr = await readyPr(g, w, { approval: false });
    expect((await eligibility(g, w, pr.pullRequestId)).reasons).toEqual(['APPROVALS_MISSING']);
    g.provider.simulateReview(w.providerRepoId, pr.prNumber, 'some-app[bot]', 'APPROVED');
    await deliverWebhooks(g);
    expect((await eligibility(g, w, pr.pullRequestId)).reasons).toEqual(['APPROVALS_MISSING']);
    const m = await mergeWithApproval(g, w, pr.pullRequestId, pr.headSha);
    expect(m.final.statusCode).toBe(403);
    expect(reasonsOf(m.final)).toEqual(['MERGE_GATE_BLOCKED', 'APPROVALS_MISSING']);
  }, 120_000);

  it('changes requested at the head block', async () => {
    const pr = await readyPr(g, w);
    g.provider.simulateReview(w.providerRepoId, pr.prNumber, 'octo-critic', 'CHANGES_REQUESTED');
    await deliverWebhooks(g);
    expect((await eligibility(g, w, pr.pullRequestId)).reasons).toEqual(['CHANGES_REQUESTED']);
  }, 120_000);

  it('a stale SHA blocks: a new head invalidates verification, approvals and the SHA-bound approval', async () => {
    const pr = await readyPr(g, w);
    expect((await eligibility(g, w, pr.pullRequestId)).eligible).toBe(true);
    // the merge approval is bound to the head SHA it was requested for
    const url = `/api/v1/projects/${w.pid}/git/pull-requests/${pr.pullRequestId}/merge`;
    const first = await g.api.as('alice').post(url, { expectedHeadSha: pr.headSha });
    expect(first.statusCode).toBe(202);
    const approvalId = first.json().approval.id as string;
    const ok = await g.api.as('vera').get(`/api/v1/projects/${w.pid}/approvals/${approvalId}`);
    await g.api
      .as('vera')
      .post(
        `/api/v1/projects/${w.pid}/approvals/${approvalId}/approve`,
        {},
        { 'if-match': `"${ok.json().version}"` },
      );
    // someone pushes to the PR branch after the review (provider side)
    const newHead = g.provider.simulatePush(w.providerRepoId, taskBranchName(pr.taskId), {
      'src/index.js': 'export const answer = 43;\n',
    });
    await deliverWebhooks(g);
    const pv = await g.api
      .as('alice')
      .get(`/api/v1/projects/${w.pid}/git/pull-requests/${pr.pullRequestId}`);
    expect(pv.json().headSha).toBe(newHead);
    const audits = await adminQuery<{ n: number }>(
      g.api.db,
      `SELECT count(*)::int AS n FROM jinxed.audit_events WHERE project_id = $1 AND action = 'git.pr.head_changed'`,
      [w.pid],
    );
    expect(audits[0]!.n).toBeGreaterThanOrEqual(1);
    // the old expected head: refused (stale), with the approval it was given
    const stale = await g.api.as('alice').post(url, { expectedHeadSha: pr.headSha, approvalId });
    expect(stale.statusCode, stale.body).toBe(403);
    expect(reasonsOf(stale)).toEqual(
      expect.arrayContaining(['MERGE_GATE_BLOCKED', 'STALE_HEAD_SHA']),
    );
    // the approval cannot be re-used for the new head (bound to resource version = SHA)
    const reuse = await g.api.as('alice').post(url, { expectedHeadSha: newHead, approvalId });
    expect(reuse.statusCode).toBe(403);
    expect(reasonsOf(reuse).join(',')).toMatch(/APPROVAL_/);
    // at the new head: verification is not at the head and the old provider approval no longer counts
    const at = await eligibility(g, w, pr.pullRequestId, newHead);
    expect(at.reasons).toEqual(
      expect.arrayContaining(['VERIFICATION_NOT_AT_HEAD', 'APPROVALS_MISSING', 'CI_NO_CHECKS']),
    );
    expect(g.provider.calls.get('merge') ?? 0).toBe(0);
  }, 120_000);

  it('the database re-checks the gate: a merge intent written around the executor is refused', async () => {
    const pr = await readyPr(g, w, { ci: 'failure' });
    const run = await adminQuery<{ id: string }>(
      g.api.db,
      'SELECT id FROM jinxed.verification_runs WHERE subject_task_id = $1 ORDER BY round DESC LIMIT 1',
      [pr.taskId],
    );
    const insert = (sha: string) =>
      withScope(
        g.api.db.appPool,
        { principalId: ALICE, organizationId: ACME, projectIds: [w.pid] },
        (q) =>
          q.query(
            `INSERT INTO jinxed.git_merge_attempts (organization_id, project_id, pull_request_id,
               expected_head_sha, verification_run_id, method, gate_report, idempotency_key, requested_by)
             VALUES ($1, $2, $3, $4, $5, 'merge', '{}', 'direct-bypass-key', $6)`,
            [ACME, w.pid, pr.pullRequestId, sha, run[0]!.id, ALICE],
          ),
      ).then(
        () => null,
        (e: Error & { code?: string }) => e,
      );
    const ci = await insert(pr.headSha);
    expect(ci?.code).toBe('JX409');
    expect(ci?.message).toBe('MERGE_GATE: CI_NOT_GREEN');
    const stale = await insert('f'.repeat(40));
    expect(stale?.message).toBe('MERGE_GATE: STALE_HEAD_SHA');
  }, 120_000);
});

describe('protected paths', () => {
  it('an agent push touching a protected path is refused; a human push of one blocks the merge', async () => {
    const w = await gitWorld(g, { protectedPaths: ['.github/**', 'secrets/**'] });
    const { taskId } = await issueTask(g, w, 'touch ci');
    const work = await agentWorks(g, w, taskId, { report: false });
    const push = await agentSubmit(g, work.agent, w.pid, work.lease, {
      action: 'git.branch.push',
      resourceId: branchResource(w.repositoryId, taskBranchName(taskId)),
      payload: {
        parentSha: work.headSha,
        changes: [{ path: '.github/workflows/ci.yml', contentBase64: b64('on: push\n') }],
      },
    });
    expect(push).toMatchObject({ status: 'denied' });
    expect(push.decision.reasonCodes).toEqual(['PROTECTED_PATH_CHANGED']);
    // provider side (a human pushes a workflow change to the task branch): the live diff blocks
    const head = g.provider.simulatePush(w.providerRepoId, taskBranchName(taskId), {
      '.github/workflows/ci.yml': 'on: push # changed\n',
    });
    await deliverWebhooks(g);
    expect((await eligibility(g, w, work.pullRequestId, head)).reasons).toEqual(
      expect.arrayContaining(['PROTECTED_PATH_CHANGED']),
    );
  }, 120_000);
});

describe('agent limits', () => {
  let w: GitWorld;
  beforeAll(async () => {
    w = await gitWorld(g);
  }, 120_000);

  it('an agent pushes only to its own task branch, with valid paths and a current parent; it never merges', async () => {
    const a = await issueTask(g, w, 'agent limits a');
    const b = await issueTask(g, w, 'agent limits b');
    const work = await agentWorks(g, w, a.taskId, { report: false });
    const push = (resourceId: string, payload: Record<string, unknown>) =>
      agentSubmit(g, work.agent, w.pid, work.lease, {
        action: 'git.branch.push',
        resourceId,
        payload,
      });
    const ok = { parentSha: work.headSha, changes: [{ path: 'x.txt', contentBase64: b64('x') }] };
    const reasons = async (p: ReturnType<typeof push>) => (await p).decision.reasonCodes;
    expect(await reasons(push(branchResource(w.repositoryId, 'main'), ok))).toEqual([
      'BRANCH_NOT_TASK_BRANCH',
    ]);
    expect(
      await reasons(push(branchResource(w.repositoryId, taskBranchName(b.taskId)), ok)),
    ).toEqual(['BRANCH_NOT_TASK_BRANCH']);
    const own = branchResource(w.repositoryId, taskBranchName(a.taskId));
    expect(
      await reasons(
        push(own, { ...ok, changes: [{ path: '../escape.txt', contentBase64: b64('x') }] }),
      ),
    ).toEqual(['PUSH_PATH_UNSAFE']);
    expect(
      await reasons(
        push(own, {
          ...ok,
          changes: [{ path: 'link', contentBase64: b64('/etc'), mode: '120000' }],
        }),
      ),
    ).toEqual(['PUSH_MODE_INVALID']);
    expect(await reasons(push(own, { ...ok, parentSha: w.baseSha }))).toEqual(['STALE_PARENT']);
    // merge: not a granted capability of the lease (and refused for non-humans by the executor and the DB)
    const merge = await agentSubmit(g, work.agent, w.pid, work.lease, {
      action: 'pr.merge',
      resourceId: prResource(w.repositoryId, work.prNumber),
      payload: {},
    });
    expect(merge.status).toBe('denied');
    expect(merge.decision.reasonCodes).toContain('CAPABILITY_MISSING');
    const direct = await inScope(g.api.db.appPool, work.agent, w.pid, (s) =>
      s.q.query(
        `INSERT INTO jinxed.git_merge_attempts (organization_id, project_id, pull_request_id, expected_head_sha,
           verification_run_id, method, gate_report, idempotency_key, requested_by)
         VALUES ($1, $2, $3, $4, gen_random_uuid(), 'merge', '{}', 'agent-merge-key', $5)`,
        [ACME, w.pid, work.pullRequestId, work.headSha, work.agent],
      ),
    ).then(
      () => null,
      (e: { code?: string }) => e.code,
    );
    // refused by the merge-attempt guard (BEFORE trigger, JX409) or RLS (42501) — never written
    expect(['42501', 'JX409']).toContain(direct);
    // the mirror of checks / reviews is system-written: an agent cannot fake CI
    const ci = await inScope(g.api.db.appPool, work.agent, w.pid, (s) =>
      s.q.query(
        `INSERT INTO jinxed.git_checks (organization_id, project_id, repository_id, sha, name, provider_check_id,
           status, conclusion) VALUES ($1, $2, $3, $4, 'ci/test', '1', 'completed', 'success')`,
        [ACME, w.pid, w.repositoryId, work.headSha],
      ),
    ).then(
      () => null,
      (e: { code?: string }) => e.code,
    );
    expect(ci).toBe('42501');
  }, 120_000);

  it('humans: a contributor cannot register installations or merge; a member of no role cannot write', async () => {
    const inst = await g.api.as('arno').post(`/api/v1/projects/${w.pid}/git/installations`, {
      provider: 'fake',
      externalId: 'x-1',
      keySecretName: 'git-app-key', // secret-scan:allow secret ref NAME, no value
      webhookSecretName: 'git-webhook', // secret-scan:allow secret ref NAME, no value
      permissions: ['read'],
    });
    expect(inst.statusCode).toBe(403);
    const prs = await g.api.as('alice').get(`/api/v1/projects/${w.pid}/git/pull-requests`);
    const id = prs.json().items[0].id as string;
    const m = await g.api
      .as('arno')
      .post(`/api/v1/projects/${w.pid}/git/pull-requests/${id}/merge`, {
        expectedHeadSha: prs.json().items[0].headSha,
      });
    expect(m.statusCode).toBe(403);
  });
});

describe('webhooks: signature, replay window, dedup, routing, payload never trusted', () => {
  let w: GitWorld;
  let other: GitWorld;
  beforeAll(async () => {
    w = await gitWorld(g);
    other = await gitWorld(g);
  }, 120_000);

  it('verifies the signature over the raw body; dedups by delivery id; never trusts the payload', async () => {
    g.provider.takeDeliveries();
    const issue = g.provider.simulateIssue(w.providerRepoId, { title: 'Webhook one', body: 'b' });
    const [d] = g.provider.takeDeliveries();
    expect(d).toBeDefined();
    // tampered body, original signature → rejected (identical to an unknown route)
    const tampered = { ...d!, body: Buffer.from(d!.body.toString().replace('opened', 'closed')) };
    const bad = await postDelivery(g, tampered);
    expect(bad).toEqual({ status: 401, body: { status: 'rejected', reason: 'WEBHOOK_REJECTED' } });
    // signed with ANOTHER project's webhook secret → rejected
    const foreign = await signFake(g, other, d!.body);
    expect((await postDelivery(g, foreign)).status).toBe(401);
    // unknown repository: same 401 body (no enumeration)
    const unknown = await signFake(
      g,
      w,
      Buffer.from(
        JSON.stringify({ action: 'opened', issue: { number: 1 }, repository: { id: 999999999 } }),
      ),
    );
    expect(await postDelivery(g, unknown)).toEqual(bad);
    // the genuine delivery: accepted once, then a duplicate (no second reconciliation)
    const ok = await postDelivery(g, d!);
    expect(ok).toMatchObject({ status: 202, body: { status: 'accepted' } });
    const again = await postDelivery(g, d!);
    expect(again).toEqual({ status: 200, body: { status: 'duplicate' } });
    const receipts = await adminQuery<{ n: number }>(
      g.api.db,
      'SELECT count(*)::int AS n FROM jinxed.git_webhook_receipts WHERE delivery_id = $1',
      [d!.deliveryId],
    );
    expect(receipts[0]!.n).toBe(1);
    // a correctly signed delivery whose payload lies (claims "closed"): the mirror follows the provider (open)
    const liar = await signFake(
      g,
      w,
      Buffer.from(
        JSON.stringify({
          action: 'closed',
          issue: { number: issue.number, state: 'closed', title: 'pwned' },
          repository: { id: Number(w.providerRepoId) },
        }),
      ),
    );
    expect((await postDelivery(g, liar)).status).toBe(202);
    const row = (await g.api.as('alice').get(`/api/v1/projects/${w.pid}/git/issues`))
      .json()
      .items.find((i: { number: number }) => i.number === issue.number);
    expect(row).toMatchObject({ state: 'open', title: 'Webhook one' });
    expect(await auditReasons(w.pid, 'git.webhook')).toEqual(
      expect.arrayContaining(['WEBHOOK_SIGNATURE_INVALID']),
    );
  });

  it('a correctly signed but stale delivery is refused (replay window); malformed requests are 4xx', async () => {
    const body = Buffer.from(
      JSON.stringify({
        action: 'opened',
        issue: { number: 1 },
        repository: { id: Number(w.providerRepoId) },
      }),
    );
    const stale = await signFake(g, w, body, { ts: Math.floor(Date.now() / 1000) - 3600 });
    expect(await postDelivery(g, stale)).toEqual({
      status: 401,
      body: { status: 'rejected', reason: 'WEBHOOK_REJECTED' },
    });
    expect(await auditReasons(w.pid, 'git.webhook')).toEqual(
      expect.arrayContaining(['WEBHOOK_STALE']),
    );
    const noHeaders = await g.api.app.inject({
      method: 'POST',
      url: '/api/v1/webhooks/fake',
      headers: { 'content-type': 'application/json' },
      payload: body,
    });
    expect(noHeaders.statusCode).toBe(400);
    const unknownProvider = await postDelivery(g, stale, 'gitlab');
    expect(unknownProvider.status).toBe(404);
    const huge = await g.api.app.inject({
      method: 'POST',
      url: '/api/v1/webhooks/fake',
      headers: { ...stale.headers },
      payload: Buffer.alloc(3 * 1024 * 1024, 32),
    });
    expect(huge.statusCode).toBe(413);
    // user credentials are irrelevant on the webhook route (it is not part of /api/v1 auth)
    const asUser = await g.api.app.inject({
      method: 'POST',
      url: '/api/v1/webhooks/fake',
      headers: { ...stale.headers, 'x-jinxed-dev-user': 'alice' },
      payload: stale.body,
    });
    expect(asUser.statusCode).toBe(401);
  });
});

describe('revoked scope', () => {
  it('without the external action scope the agent cannot push (scope is required for every external write)', async () => {
    const w = await gitWorld(g, { scope: false });
    const { taskId } = await issueTask(g, w, 'no scope');
    const pool = g.api.db.appPool;
    const pushes = g.provider.calls.get('push') ?? 0;
    const agent = await createAgent(g.api.db, 'no-scope');
    await asSystem(pool, w.pid, (s) => engine.tick(s));
    const lease = (await inScope(pool, agent, w.pid, (s) =>
      engine.acquire(s, { ttlSeconds: 120, taskId }),
    ))!;
    await inScope(pool, agent, w.pid, (s) => engine.start(s, lease));
    const r = await agentSubmit(g, agent, w.pid, lease, {
      action: 'git.branch.push',
      resourceId: branchResource(w.repositoryId, taskBranchName(taskId)),
      payload: { parentSha: w.baseSha, changes: [{ path: 'a.txt', contentBase64: b64('a') }] },
    });
    expect(r.status).toBe('denied');
    expect(r.decision.reasonCodes.join(',')).toMatch(/EXTERNAL/);
    expect(g.provider.calls.get('push') ?? 0).toBe(pushes);
  }, 120_000);

  it('a revoked installation stops every provider action; provider-side revocation is detected by polling', async () => {
    const w = await gitWorld(g);
    const { taskId } = await issueTask(g, w, 'revoked');
    const work = await agentWorks(g, w, taskId, { report: false });
    const inst = await g.api.as('alice').get(`/api/v1/projects/${w.pid}/git/installations`);
    const v = inst.json().items[0].version as number;
    const rev = await g.api
      .as('alice')
      .post(`/api/v1/projects/${w.pid}/git/installations/${w.installationId}/revoke`, undefined, {
        'if-match': `"${v}"`,
      });
    expect(rev.statusCode, rev.body).toBe(200);
    const pushes = g.provider.calls.get('push') ?? 0;
    const r = await agentSubmit(g, work.agent, w.pid, work.lease, {
      action: 'git.branch.push',
      resourceId: branchResource(w.repositoryId, taskBranchName(taskId)),
      payload: { parentSha: work.headSha, changes: [{ path: 'a.txt', contentBase64: b64('a') }] },
    });
    expect(r.status).toBe('denied');
    expect(r.decision.reasonCodes).toEqual(['REPOSITORY_NOT_ACTIVE']);
    expect(g.provider.calls.get('push') ?? 0).toBe(pushes);
    // webhooks of a revoked installation are rejected
    g.provider.takeDeliveries();
    g.provider.simulateIssue(w.providerRepoId, { title: 'after revoke', body: '' });
    expect((await deliverWebhooks(g))[0]!.status).toBe(401);

    // provider-side revocation (uninstall): the next poll fails PROVIDER_UNAUTHORIZED and revokes it here too
    const w2 = await gitWorld(g);
    g.provider.revokeInstallation(w2.externalId);
    const rec = await g.api.as('alice').post(`/api/v1/projects/${w2.pid}/git/reconcile`);
    expect(rec.json().errors).toEqual(['PROVIDER_UNAUTHORIZED']);
    const repo = await g.api
      .as('alice')
      .get(`/api/v1/projects/${w2.pid}/git/repositories/${w2.repositoryId}`);
    expect(repo.json().status).toBe('revoked');
  }, 120_000);
});

describe('broker executor injection', () => {
  it('provider executors cannot override built-ins or register foreign action names', () => {
    const ex: Executor = { id: 'git.provider.evil', run: async () => ({}) };
    expect(
      () => new ActionBroker({ secrets: g.api.secrets, executors: { 'internal.noop': ex } }),
    ).toThrow();
    expect(
      () => new ActionBroker({ secrets: g.api.secrets, executors: { 'deploy.production': ex } }),
    ).toThrow();
    expect(
      () => new ActionBroker({ secrets: g.api.secrets, executors: { 'fake.external_write': ex } }),
    ).toThrow();
  });
});

describe('secret canaries', () => {
  it('no installation key or webhook secret reaches responses, logs, audit, executions or mirrors', async () => {
    const w = await gitWorld(g);
    const pr = await readyPr(g, w);
    const m = await mergeWithApproval(g, w, pr.pullRequestId, pr.headSha);
    expect(m.final.statusCode, m.final.body).toBe(200);
    const canaries = g.api.secrets.canariesForLeakTests();
    expect(canaries.length).toBeGreaterThan(0);
    const dump = await admin.query<{ t: string }>(
      `SELECT concat_ws('|',
         (SELECT string_agg(row_to_json(a)::text, '') FROM jinxed.audit_events a),
         (SELECT string_agg(row_to_json(e)::text, '') FROM jinxed.action_executions e),
         (SELECT string_agg(row_to_json(r)::text, '') FROM jinxed.action_requests r),
         (SELECT string_agg(row_to_json(i)::text, '') FROM jinxed.git_installations i),
         (SELECT string_agg(row_to_json(p)::text, '') FROM jinxed.git_pull_requests p),
         (SELECT string_agg(row_to_json(x)::text, '') FROM jinxed.git_webhook_receipts x),
         (SELECT string_agg(row_to_json(m)::text, '') FROM jinxed.git_merge_attempts m),
         (SELECT string_agg(row_to_json(t)::text, '') FROM jinxed.tasks t)) AS t`,
    );
    const sinks = [dump.rows[0]!.t, g.api.rawLogs.join('\n'), m.final.body, m.first.body];
    for (const c of canaries) for (const s of sinks) expect(s).not.toContain(c);
  }, 120_000);
});
