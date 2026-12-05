import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { taskBranchName } from '@jinxed/git-provider';
import { SEED } from '@jinxed/persistence';
import { branchResource, prResource } from '@jinxed/software-lifecycle';
import { newKey } from '../support/api';
import { approve } from '../support/governance';
import { ACME, ALICE, adminQuery, asSystem, inScope } from '../support/tasks';
import {
  agentSubmit,
  agentWorks,
  b64,
  createGitTestApi,
  eligibility,
  gitWorld,
  issueTask,
  mergeWithApproval,
  readyPr,
  type GitTestApi,
  type GitWorld,
} from '../support/git';

// WP-10 chaos suite (fake provider faults): provider timeouts before/after a mutation was applied, an uncertain
// merge, a crash between the committed merge intent and the provider call, and an unavailable provider during
// polling. Invariant: an outcome that may have been applied is never repeated blindly — it is reconciled from the
// provider's state; nothing is recorded as done that the provider did not confirm.
let g: GitTestApi;
let w: GitWorld;
beforeAll(async () => {
  g = await createGitTestApi();
  w = await gitWorld(g);
}, 120_000);
afterAll(async () => {
  await g?.api.close();
});

const attempts = (pullRequestId: string) =>
  adminQuery<{ status: string; reason: string | null; merge_sha: string | null }>(
    g.api.db,
    'SELECT status, reason, merge_sha FROM jinxed.git_merge_attempts WHERE pull_request_id = $1 ORDER BY created_at',
    [pullRequestId],
  );
const reconcile = async () => {
  const r = await g.api.as('alice').post(`/api/v1/projects/${w.pid}/git/reconcile`);
  expect(r.statusCode, r.body).toBe(200);
  return r.json() as { mergesReconciled: number; errors: string[] };
};

describe('provider timeouts on a push', () => {
  it('timeout BEFORE apply: refused as uncertain, nothing recorded; the retry succeeds', async () => {
    const { taskId } = await issueTask(g, w, 'chaos push before');
    const work = await agentWorks(g, w, taskId, { report: false });
    const push = (key: string) =>
      agentSubmit(
        g,
        work.agent,
        w.pid,
        work.lease,
        {
          action: 'git.branch.push',
          resourceId: branchResource(w.repositoryId, taskBranchName(taskId)),
          payload: {
            parentSha: work.headSha,
            changes: [{ path: 'b.txt', contentBase64: b64('b') }],
          },
        },
        key,
      );
    g.provider.injectFault('push', 'timeout-before');
    const r = await push(newKey());
    expect(r.status).toBe('denied');
    expect(r.decision.reasonCodes).toEqual(['PROVIDER_OUTCOME_UNCERTAIN', 'PROVIDER_TIMEOUT']);
    const rows = await adminQuery<{ n: number }>(
      g.api.db,
      'SELECT count(*)::int AS n FROM jinxed.git_pushes WHERE task_id = $1',
      [taskId],
    );
    expect(rows[0]!.n).toBe(1); // only the first (successful) push of agentWorks
    const retry = await push(newKey());
    expect(retry.status, JSON.stringify(retry)).toBe('executed');
  }, 120_000);

  it('timeout AFTER apply: refused as uncertain; the diverged remote branch is detected, never overwritten', async () => {
    const { taskId } = await issueTask(g, w, 'chaos push after');
    const work = await agentWorks(g, w, taskId, { report: false });
    const push = () =>
      agentSubmit(g, work.agent, w.pid, work.lease, {
        action: 'git.branch.push',
        resourceId: branchResource(w.repositoryId, taskBranchName(taskId)),
        payload: { parentSha: work.headSha, changes: [{ path: 'c.txt', contentBase64: b64('c') }] },
      });
    g.provider.injectFault('push', 'timeout-after');
    const r = await push();
    expect(r.decision.reasonCodes).toEqual(['PROVIDER_OUTCOME_UNCERTAIN', 'PROVIDER_TIMEOUT']);
    // the provider applied it: the recorded head is behind the remote → BRANCH_DIVERGED (fail closed, no force)
    const again = await push();
    expect(again.status).toBe('denied');
    expect(again.decision.reasonCodes).toEqual(['BRANCH_DIVERGED']);
  }, 120_000);
});

describe('uncertain merges are reconciled, never repeated', () => {
  it('timeout AFTER the merge was applied → uncertain → reconciliation records merged; merge called once', async () => {
    const pr = await readyPr(g, w);
    const before = g.provider.calls.get('merge') ?? 0;
    g.provider.injectFault('merge', 'timeout-after');
    const m = await mergeWithApproval(g, w, pr.pullRequestId, pr.headSha);
    expect(m.final.statusCode, m.final.body).toBe(200);
    expect(m.final.json().mergeAttempt).toMatchObject({
      status: 'uncertain',
      reason: 'PROVIDER_TIMEOUT',
    });
    // while uncertain the PR is blocked for everyone (no second merge call)
    expect((await eligibility(g, w, pr.pullRequestId)).reasons).toContain('MERGE_IN_PROGRESS');
    const second = await mergeWithApproval(g, w, pr.pullRequestId, pr.headSha);
    expect(second.final.statusCode).toBe(403);
    expect(g.provider.calls.get('merge')).toBe(before + 1);
    const rec = await reconcile();
    expect(rec.mergesReconciled).toBe(1);
    const [a] = await attempts(pr.pullRequestId);
    expect(a).toMatchObject({ status: 'merged', reason: null });
    expect(a!.merge_sha).toMatch(/^[0-9a-f]{40}$/);
    expect(g.provider.calls.get('merge')).toBe(before + 1);
    const view = await g.api
      .as('alice')
      .get(`/api/v1/projects/${w.pid}/git/pull-requests/${pr.pullRequestId}`);
    expect(view.json()).toMatchObject({ state: 'merged', mergeState: 'merged' });
  }, 120_000);

  it('timeout BEFORE the merge was applied → uncertain → reconciliation records failed; a new request merges', async () => {
    const pr = await readyPr(g, w);
    const before = g.provider.calls.get('merge') ?? 0;
    g.provider.injectFault('merge', 'timeout-before');
    const m = await mergeWithApproval(g, w, pr.pullRequestId, pr.headSha);
    expect(m.final.json().mergeAttempt.status).toBe('uncertain');
    await reconcile();
    expect((await attempts(pr.pullRequestId))[0]).toMatchObject({
      status: 'failed',
      reason: 'MERGE_NOT_APPLIED',
    });
    expect(g.provider.calls.get('merge')).toBe(before + 1);
    const retry = await mergeWithApproval(g, w, pr.pullRequestId, pr.headSha);
    expect(retry.final.statusCode, retry.final.body).toBe(200);
    expect(retry.final.json().mergeAttempt.status).toBe('merged');
    expect(g.provider.calls.get('merge')).toBe(before + 2);
  }, 120_000);

  it('a crash between the committed intent and the provider call: the stale intent is reconciled, not executed', async () => {
    const pr = await readyPr(g, w);
    const before = g.provider.calls.get('merge') ?? 0;
    const url = `/api/v1/projects/${w.pid}/git/pull-requests/${pr.pullRequestId}/merge`;
    const key = newKey();
    const first = await g.api
      .as('alice')
      .post(url, { expectedHeadSha: pr.headSha }, { 'idempotency-key': key });
    expect(first.statusCode).toBe(202);
    const approvalId = first.json().approval.id as string;
    expect((await approve(g.api, w.pid, approvalId, 'vera')).statusCode).toBe(200);
    // phase 1 only (the API process "crashes" before phase 2): the broker commits the intent
    const out = await inScope(g.api.db.appPool, ALICE, w.pid, (s) =>
      g.broker.submit(
        {
          q: s.q,
          organizationId: ACME,
          projectId: w.pid,
          principal: { id: SEED.users.alice.id, kind: 'human', projectRoles: ['project_owner'] },
          correlationId: null,
        },
        {
          action: 'pr.merge',
          resourceId: prResource(w.repositoryId, pr.prNumber),
          resourceVersion: pr.headSha,
          payload: {},
          idempotencyKey: key,
          approvalId,
        },
      ),
    );
    expect(out.status, JSON.stringify(out)).toBe('executed');
    expect((await attempts(pr.pullRequestId))[0]!.status).toBe('requested');
    // a young intent is left alone (phase 2 may still be running); a stale one is resolved from the provider
    expect(await asSystem(g.api.db.appPool, w.pid, (s) => g.service.reconcileMerges(s))).toBe(0);
    expect(await asSystem(g.api.db.appPool, w.pid, (s) => g.service.reconcileMerges(s, 0))).toBe(1);
    expect((await attempts(pr.pullRequestId))[0]).toMatchObject({
      status: 'failed',
      reason: 'MERGE_NOT_APPLIED',
    });
    expect(g.provider.calls.get('merge') ?? 0).toBe(before);
  }, 120_000);
});

describe('provider unavailable', () => {
  it('polling records the failure and changes nothing; the gate fails closed', async () => {
    const pr = await readyPr(g, w);
    expect((await eligibility(g, w, pr.pullRequestId)).eligible).toBe(true);
    g.provider.injectFault('read', 'unavailable', 50);
    try {
      const rec = await reconcile();
      expect(rec.errors.length).toBeGreaterThan(0);
      expect(new Set(rec.errors)).toEqual(new Set(['PROVIDER_UNAVAILABLE']));
      const report = await eligibility(g, w, pr.pullRequestId);
      expect(report.eligible).toBe(false);
      const m = await g.api
        .as('alice')
        .post(`/api/v1/projects/${w.pid}/git/pull-requests/${pr.pullRequestId}/merge`, {
          expectedHeadSha: pr.headSha,
        });
      // policy first (approval), the gate refuses at execution; here: no merge without a live provider read
      expect([202, 403]).toContain(m.statusCode);
    } finally {
      g.provider.clearFaults();
    }
    const repo = await g.api
      .as('alice')
      .get(`/api/v1/projects/${w.pid}/git/repositories/${w.repositoryId}`);
    expect(repo.json().status).toBe('active');
  }, 120_000);
});
