import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { newKey } from '../support/api';
import { approve } from '../support/governance';
import {
  createGitTestApi,
  deliverWebhooks,
  gitWorld,
  mergeWithApproval,
  readyPr,
  reasonsOf,
  type GitTestApi,
  type GitWorld,
} from '../support/git';

// WP-10 API contract for the UI (WP-09), fake provider: registry settings, issues (create / edit / close / reopen /
// comment / manual task link), PRs (edit / comment / SHA-bound review), releases (draft with changelog and rollback
// plan, publish with approval). Policy: one approved project binding ALLOWs the routine issue/PR writes; merge and
// release keep their own approval.
let g: GitTestApi;
let w: GitWorld;
const base = () => `/api/v1/projects/${w.pid}/git`;
beforeAll(async () => {
  g = await createGitTestApi();
  w = await gitWorld(g);
  // loosening governance change (four-eyes): routine issue / PR writes are allowed for this project
  const doc = {
    level: 'project',
    name: 'git-routine-writes',
    document: {
      schemaVersion: 1,
      rules: [
        {
          id: 'routine',
          effect: 'ALLOW',
          actions: ['issue.*', 'pr.comment', 'pr.update', 'review.publish'],
          reasonCode: 'ROUTINE_GIT_WRITES',
        },
      ],
    },
  };
  const key = newKey();
  const url = `/api/v1/projects/${w.pid}/policy/bindings`;
  const req = await g.api.as('alice').post(url, doc, { 'idempotency-key': key });
  expect(req.statusCode, req.body).toBe(202);
  expect((await approve(g.api, w.pid, req.json().approval.id, 'vera')).statusCode).toBe(200);
  const done = await g.api
    .as('alice')
    .post(url, { ...doc, approvalId: req.json().approval.id }, { 'idempotency-key': key });
  expect(done.statusCode, done.body).toBe(201);
}, 120_000);
afterAll(async () => {
  await g?.api.close();
});

describe('registry', () => {
  it('reads and updates repository rules with If-Match; polling does not bump the version', async () => {
    const r = await g.api.as('arno').get(`${base()}/repositories/${w.repositoryId}`);
    expect(r.statusCode).toBe(200);
    expect(r.json()).toMatchObject({
      fullName: w.fullName,
      defaultBranch: 'main',
      status: 'active',
      externalResource: `git:${w.repositoryId}`,
    });
    const v = r.json().version as number;
    await g.api.as('alice').post(`${base()}/reconcile`);
    const after = await g.api.as('arno').get(`${base()}/repositories/${w.repositoryId}`);
    expect(after.json().version).toBe(v);
    expect(after.json().lastReconciledAt).not.toBeNull();
    const stale = await g.api
      .as('alice')
      .patch(
        `${base()}/repositories/${w.repositoryId}`,
        { requiredApprovals: 2 },
        { 'if-match': '"999"' },
      );
    expect(stale.statusCode).toBe(409);
    const ok = await g.api
      .as('alice')
      .patch(
        `${base()}/repositories/${w.repositoryId}`,
        { requiredApprovals: 1, protectedPaths: ['.github/**', 'migrations/**'] },
        { 'if-match': `"${v}"` },
      );
    expect(ok.statusCode, ok.body).toBe(200);
    expect(ok.json()).toMatchObject({
      version: v + 1,
      protectedPaths: ['.github/**', 'migrations/**'],
    });
    const bad = await g.api.as('alice').patch(
      `${base()}/repositories/${w.repositoryId}`,
      { protectedPaths: ['../x'] },
      {
        'if-match': `"${v + 1}"`,
      },
    );
    expect(bad.statusCode).toBe(400);
  });
});

describe('issues', () => {
  it('create, edit, close, reopen, comment and a manual task link', async () => {
    const created = await g.api.as('arno').post(`${base()}/repositories/${w.repositoryId}/issues`, {
      title: 'Docs typo in README',
      body: 'teh → the',
      labels: ['bug'],
    });
    expect(created.statusCode, created.body).toBe(200);
    const res = created.json().execution.result as { issueId: string; number: number };
    const issueUrl = `${base()}/issues/${res.issueId}`;
    const get = async () => (await g.api.as('arno').get(issueUrl)).json();
    let cur = await get();
    expect(cur).toMatchObject({
      title: 'Docs typo in README',
      state: 'open',
      triage: { category: 'bug' },
    });
    const edit = await g.api
      .as('arno')
      .patch(issueUrl, { title: 'Docs typo in README.md' }, { 'if-match': `"${cur.version}"` });
    expect(edit.statusCode, edit.body).toBe(200);
    cur = await get();
    expect(cur.title).toBe('Docs typo in README.md');
    const stale = await g.api
      .as('arno')
      .patch(issueUrl, { state: 'closed' }, { 'if-match': '"0"' });
    expect(stale.statusCode).toBe(409);
    const close = await g.api
      .as('arno')
      .patch(issueUrl, { state: 'closed' }, { 'if-match': `"${cur.version}"` });
    expect(close.statusCode, close.body).toBe(200);
    cur = await get();
    expect(cur.state).toBe('closed');
    // a closed issue gets no task
    const noTask = await g.api.as('arno').post(`${issueUrl}/task`);
    expect(noTask.statusCode).toBe(409);
    const reopen = await g.api
      .as('arno')
      .patch(issueUrl, { state: 'open' }, { 'if-match': `"${cur.version}"` });
    expect(reopen.statusCode, reopen.body).toBe(200);
    const comment = await g.api.as('arno').post(`${issueUrl}/comments`, { body: 'on it' });
    expect(comment.statusCode, comment.body).toBe(200);
    expect(g.provider.calls.get('commentIssue')).toBe(1);
    const task = await g.api.as('arno').post(`${issueUrl}/task`);
    expect(task.statusCode, task.body).toBe(201);
    expect(task.json().linkedTaskId).toMatch(/^[0-9a-f-]{36}$/);
    // idempotent: the same issue never gets a second task
    const again = await g.api.as('arno').post(`${issueUrl}/task`);
    expect(again.json().linkedTaskId).toBe(task.json().linkedTaskId);
    // a user of another organization sees nothing
    expect((await g.api.as('bob').get(issueUrl)).statusCode).toBe(404);
  });
});

describe('pull requests and releases', () => {
  it('edit, comment, SHA-bound review; merge; release draft (changelog + rollback plan) and approved publish', async () => {
    const pr = await readyPr(g, w, { title: 'Answer should be 42' });
    const prUrl = `${base()}/pull-requests/${pr.pullRequestId}`;
    const cur = (await g.api.as('arno').get(prUrl)).json();
    const edit = await g.api
      .as('arno')
      .patch(prUrl, { title: 'Fix the answer (42)' }, { 'if-match': `"${cur.version}"` });
    expect(edit.statusCode, edit.body).toBe(200);
    expect((await g.api.as('arno').post(`${prUrl}/comments`, { body: 'LGTM' })).statusCode).toBe(
      200,
    );
    // review bound to the head SHA; a stale SHA is refused
    const review = await g.api.as('arno').post(`${prUrl}/reviews`, {
      headSha: pr.headSha,
      event: 'COMMENT',
      body: 'verified (WP-08 ACCEPTED)',
    });
    expect(review.statusCode, review.body).toBe(200);
    const staleReview = await g.api
      .as('arno')
      .post(`${prUrl}/reviews`, { headSha: 'e'.repeat(40), event: 'APPROVE', body: 'x' });
    expect(staleReview.statusCode).toBe(403);
    expect(reasonsOf(staleReview)).toEqual(['STALE_HEAD_SHA']);
    await deliverWebhooks(g);
    // a jinxed (bot) review never counts as the human approval the gate requires
    const detail = (await g.api.as('arno').get(prUrl)).json();
    expect(detail.reviews.map((r: { state: string }) => r.state)).toEqual(
      expect.arrayContaining(['APPROVED', 'COMMENTED']),
    );
    const m = await mergeWithApproval(g, w, pr.pullRequestId, pr.headSha);
    expect(m.final.statusCode, m.final.body).toBe(200);
    const mergeSha = m.final.json().mergeAttempt.mergeSha as string;
    const attempts = await g.api.as('arno').get(`${prUrl}/merge-attempts`);
    expect(attempts.json().items).toHaveLength(1);

    // release draft: changelog from the PRs merged by jinxed, rollback plan (no automatic data rollback)
    const draft = await g.api
      .as('alice')
      .post(`${base()}/repositories/${w.repositoryId}/releases`, {
        tag: 'v1.0.0',
        previousSha: w.baseSha,
      });
    expect(draft.statusCode, draft.body).toBe(201);
    expect(draft.json()).toMatchObject({ tag: 'v1.0.0', status: 'draft', previousSha: w.baseSha });
    expect(draft.json().changelog).toContain('Fix the answer');
    expect(draft.json().rollbackPlan).toMatchObject({
      strategy: 'revert-merge-commits',
      revertShas: [mergeSha],
      automaticDataRollback: false,
    });
    const dup = await g.api
      .as('alice')
      .post(`${base()}/repositories/${w.repositoryId}/releases`, { tag: 'v1.0.0' });
    expect(dup.statusCode).toBe(409);
    expect(
      (
        await g.api
          .as('arno')
          .post(`${base()}/repositories/${w.repositoryId}/releases`, { tag: 'v1.0.1' })
      ).statusCode,
    ).toBe(403);
    // publish: release is an approval action
    const relUrl = `${base()}/releases/${draft.json().id}/publish`;
    const key = newKey();
    const p1 = await g.api.as('alice').post(relUrl, {}, { 'idempotency-key': key });
    expect(p1.statusCode, p1.body).toBe(202);
    expect((await approve(g.api, w.pid, p1.json().approval.id, 'vera')).statusCode).toBe(200);
    const p2 = await g.api
      .as('alice')
      .post(relUrl, { approvalId: p1.json().approval.id }, { 'idempotency-key': key });
    expect(p2.statusCode, p2.body).toBe(200);
    const list = await g.api.as('arno').get(`${base()}/releases`);
    expect(list.json().items[0]).toMatchObject({ tag: 'v1.0.0', status: 'published' });
    expect(list.json().items[0].providerReleaseId).toBeTruthy();
    expect(g.provider.calls.get('createRelease')).toBe(1);
  }, 180_000);
});
