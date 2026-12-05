import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { taskBranchName, treeDigest } from '@jinxed/git-provider';
import { withScope } from '@jinxed/persistence';
import { prResource } from '@jinxed/software-lifecycle';
import { TrustedRunner } from '@jinxed/verification';
import { newKey } from '../support/api';
import { ACME, ALICE, adminQuery, inScope } from '../support/tasks';
import {
  agentWorks,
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
  SEED,
  verify,
  type GitTestApi,
  type GitWorld,
} from '../support/git';

// WP-10 review round 1 (fake provider only — no network): regression tests for every finding — B1 (the candidate is
// the pushed TREE, its digest re-checked by the runner, the gate and the DB; zone C/D reviewers read the pushed
// change, zone B never), M1 (only write/maintain/admin approvals count; the installation's own login never), M2
// (merge outcome and provider mirrors are system-written only) and the cheap minors (same-name checks, installation
// uniqueness, token revocation, body-hash dedup, coalesced 401 audits, older CHANGES_REQUESTED, live base branch,
// `pr.merge` through /actions).
const ARNO = SEED.users.arno.id;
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

const directMergeIntent = (w: GitWorld, pullRequestId: string, sha: string, runId: string) =>
  withScope(
    g.api.db.appPool,
    { principalId: ALICE, organizationId: ACME, projectIds: [w.pid] },
    (q) =>
      q.query<{ id: string }>(
        `INSERT INTO jinxed.git_merge_attempts (organization_id, project_id, pull_request_id,
         expected_head_sha, verification_run_id, method, gate_report, idempotency_key, requested_by)
       VALUES ($1, $2, $3, $4, $5, 'merge', '{}', $6, $7) RETURNING id`,
        [ACME, w.pid, pullRequestId, sha, runId, `direct-${randomUUID()}`, ALICE],
      ),
  ).then(
    (r) => ({ id: r.rows[0]!.id, error: null }),
    (e: Error & { code?: string }) => ({ id: null, error: e }),
  );

const latestRun = async (taskId: string) =>
  (
    await adminQuery<{ id: string; candidate_tree_digest: string | null; status: string }>(
      g.api.db,
      `SELECT id, candidate_tree_digest, status FROM jinxed.verification_runs WHERE subject_task_id = $1
        ORDER BY round DESC LIMIT 1`,
      [taskId],
    )
  )[0]!;

describe('B1: the verified candidate is the pushed tree', () => {
  let w: GitWorld;
  beforeAll(async () => {
    w = await gitWorld(g);
  }, 120_000);

  it('zone C/D reviewers read the pushed change (re-hashed); a blind reviewer never sees it', async () => {
    const { taskId } = await issueTask(g, w, 'reviewer reads the diff');
    const work = await agentWorks(g, w, taskId);
    const seen: Record<
      string,
      { ok: boolean; changed?: string[]; digest?: string; deny?: string[] }
    > = {};
    const state = await verify(g, w, taskId, {
      behaviour: {
        onLease: async (task, lease, principalId) => {
          const denials: string[] = [];
          const role = String(task.verification_role);
          await inScope(g.api.db.appPool, principalId, w.pid, (s) =>
            g.service.candidateForReview(s, lease, (r) => denials.push(r)),
          ).then(
            (c) => {
              seen[role] = { ok: true, changed: c.changedPaths, digest: c.treeDigest };
              const f = c.files.find((x) => x.path === 'src/index.js');
              expect(Buffer.from(f!.contentBase64, 'base64').toString()).toBe(
                'export const answer = 42;\n',
              );
            },
            (e: { code?: string }) => {
              expect(e.code).toBe('NOT_FOUND');
              seen[role] = { ok: false, deny: denials };
            },
          );
        },
      },
    });
    expect(state).toBe('COMPLETED');
    const run = await latestRun(taskId);
    expect(seen.blind_reviewer).toEqual({ ok: false, deny: ['ZONE_ACCESS_DENIED'] });
    expect(seen.adversarial_reviewer).toEqual({
      ok: true,
      changed: ['src/index.js'],
      digest: run.candidate_tree_digest,
    });
    expect(work.headSha).toMatch(/^[0-9a-f]{40}$/);
  }, 180_000);

  it('a trusted runner without a tree reader leaves a Git run due (never accepted on artifacts)', async () => {
    const { taskId } = await issueTask(g, w, 'no tree reader');
    await agentWorks(g, w, taskId);
    // drive the reviews; the runner used here cannot read Git trees → the run never gets a runner report
    const st = await verify(g, w, taskId, { gitTrees: false });
    expect(st).not.toBe('COMPLETED');
    const run = await latestRun(taskId);
    expect(run.candidate_tree_digest).toMatch(/^[0-9a-f]{64}$/);
    const reps = await adminQuery<{ n: number }>(
      g.api.db,
      'SELECT count(*)::int AS n FROM jinxed.runner_reports WHERE run_id = $1',
      [run.id],
    );
    expect(reps[0]!.n).toBe(0);
    const runner = new TrustedRunner({ pool: g.api.db.appPool, store: g.api.objects.store });
    expect(await runner.runOne(ACME, w.pid, run.id)).toBe(false);
    // the same run with the tree reader: executed against the pushed tree and accepted
    expect(await verify(g, w, taskId)).toBe('COMPLETED');
  }, 180_000);

  it('a tree changed under the same head record blocks: the gate (live) and the DB guard (push record)', async () => {
    const pr = await readyPr(g, w);
    const run = await latestRun(pr.taskId);
    expect((await eligibility(g, w, pr.pullRequestId)).eligible).toBe(true);
    // forge the recorded push digest (admin; simulates a push record that does not match the verified tree)
    await admin.query('ALTER TABLE jinxed.git_pushes DISABLE TRIGGER USER');
    try {
      await admin.query(`UPDATE jinxed.git_pushes SET tree_digest = $1 WHERE new_sha = $2`, [
        'e'.repeat(64),
        pr.headSha,
      ]);
    } finally {
      await admin.query('ALTER TABLE jinxed.git_pushes ENABLE TRIGGER USER');
    }
    const r = await directMergeIntent(w, pr.pullRequestId, pr.headSha, run.id);
    expect(r.error?.message).toBe('MERGE_GATE: VERIFICATION_TREE_MISMATCH');
    // and the live gate re-hashes the provider tree at the head: it matches the verified digest
    const live = (
      await g.api
        .as('alice')
        .get(`/api/v1/projects/${w.pid}/git/pull-requests/${pr.pullRequestId}/merge-eligibility`)
    ).json().report;
    expect(live.verification.treeMatches).toBe(true);
    expect(run.candidate_tree_digest).toBe(
      treeDigest(
        (
          await g.service.candidateTree({
            organizationId: ACME,
            projectId: w.pid,
            repositoryId: w.repositoryId,
            headSha: pr.headSha,
          })
        ).files,
      ),
    );
  }, 180_000);
});

describe('M1: only approvals of reviewers with write access count', () => {
  let w: GitWorld;
  beforeAll(async () => {
    w = await gitWorld(g);
  }, 120_000);

  it('a drive-by stranger, a read-only collaborator and the installation bot do not approve (TS gate and DB)', async () => {
    const pr = await readyPr(g, w, { approval: false });
    g.provider.setCollaborator(w.providerRepoId, 'octo-reader', 'read');
    g.provider.simulateReview(w.providerRepoId, pr.prNumber, 'drive-by-stranger', 'APPROVED');
    g.provider.simulateReview(w.providerRepoId, pr.prNumber, 'octo-reader', 'APPROVED');
    for (const r of await deliverWebhooks(g)) expect(r.status).toBeLessThan(300);
    const rep = (
      await g.api
        .as('alice')
        .get(`/api/v1/projects/${w.pid}/git/pull-requests/${pr.pullRequestId}/merge-eligibility`)
    ).json().report;
    expect(rep.reasons).toEqual(['APPROVALS_MISSING']);
    expect(rep.approvals).toMatchObject({ valid: [] });
    expect(rep.approvals.ignored).toEqual(
      expect.arrayContaining(['drive-by-stranger', 'octo-reader']),
    );
    // the mirror carries the provider-reported permission
    const perms = await adminQuery<{ reviewer: string; reviewer_permission: string }>(
      g.api.db,
      `SELECT reviewer, reviewer_permission FROM jinxed.git_pr_reviews WHERE pull_request_id = $1 ORDER BY reviewer`,
      [pr.pullRequestId],
    );
    expect(perms).toEqual([
      { reviewer: 'drive-by-stranger', reviewer_permission: 'none' },
      { reviewer: 'octo-reader', reviewer_permission: 'read' },
    ]);
    // the DB guard refuses a merge intent written around the executor
    const run = await latestRun(pr.taskId);
    const direct = await directMergeIntent(w, pr.pullRequestId, pr.headSha, run.id);
    expect(direct.error?.message).toBe('MERGE_GATE: APPROVALS_MISSING');
    // the merge route: blocked, no provider merge call
    const before = g.provider.calls.get('merge') ?? 0;
    const m = await mergeWithApproval(g, w, pr.pullRequestId, pr.headSha);
    expect(m.final.statusCode).toBe(403);
    expect(reasonsOf(m.final)).toEqual(['MERGE_GATE_BLOCKED', 'APPROVALS_MISSING']);
    expect(g.provider.calls.get('merge') ?? 0).toBe(before);
    // a collaborator with write access approves → eligible
    g.provider.simulateReview(w.providerRepoId, pr.prNumber, 'octo-reviewer', 'APPROVED');
    await deliverWebhooks(g);
    expect((await eligibility(g, w, pr.pullRequestId)).eligible).toBe(true);
  }, 180_000);

  it("the installation's own login never approves, even with write permission", async () => {
    const pr = await readyPr(g, w, { approval: false });
    const bot = `fake-app-${w.externalId}[bot]`;
    const inst = await g.api.as('alice').get(`/api/v1/projects/${w.pid}/git/installations`);
    expect(
      (inst.json().items as { id: string; botLogin: string | null }[]).find(
        (i) => i.id === w.installationId,
      )?.botLogin,
    ).toBe(bot);
    g.provider.simulateReview(w.providerRepoId, pr.prNumber, bot, 'APPROVED');
    await deliverWebhooks(g);
    const rep = await eligibility(g, w, pr.pullRequestId);
    expect(rep.reasons).toEqual(['APPROVALS_MISSING']);
    const run = await latestRun(pr.taskId);
    const direct = await directMergeIntent(w, pr.pullRequestId, pr.headSha, run.id);
    expect(direct.error?.message).toBe('MERGE_GATE: APPROVALS_MISSING');
  }, 180_000);
});

describe('M2: merge outcomes and provider mirrors are system-written only', () => {
  let w: GitWorld;
  beforeAll(async () => {
    w = await gitWorld(g);
  }, 120_000);

  it('the merge requester cannot mark its own attempt merged', async () => {
    const pr = await readyPr(g, w);
    const run = await latestRun(pr.taskId);
    const intent = await directMergeIntent(w, pr.pullRequestId, pr.headSha, run.id);
    expect(intent.error).toBeNull();
    const forge = await withScope(
      g.api.db.appPool,
      { principalId: ALICE, organizationId: ACME, projectIds: [w.pid] },
      (q) =>
        q.query(
          `UPDATE jinxed.git_merge_attempts SET status = 'merged', merge_sha = $2
            WHERE id = $1`,
          [intent.id, 'd'.repeat(40)],
        ),
    );
    expect(forge.rowCount).toBe(0);
    const [a] = await adminQuery<{ status: string; merge_sha: string | null }>(
      g.api.db,
      'SELECT status, merge_sha FROM jinxed.git_merge_attempts WHERE id = $1',
      [intent.id],
    );
    expect(a).toEqual({ status: 'requested', merge_sha: null });
    const [p] = await adminQuery<{ state: string; merge_state: string }>(
      g.api.db,
      'SELECT state, merge_state FROM jinxed.git_pull_requests WHERE id = $1',
      [pr.pullRequestId],
    );
    expect(p!.state).toBe('open');
    // a second intent for the same PR while one is pending: refused by the guard
    const second = await directMergeIntent(w, pr.pullRequestId, pr.headSha, run.id);
    expect(second.error?.message).toBe('MERGE_GATE: MERGE_IN_PROGRESS');
  }, 180_000);

  it('a contributor, the owner and the lease holder cannot rewrite PR or issue mirror facts', async () => {
    const { taskId, issueId } = await issueTask(g, w, 'mirror facts');
    const work = await agentWorks(g, w, taskId, { report: false });
    const forge = (principalId: string) =>
      inScope(g.api.db.appPool, principalId, w.pid, async (s) => {
        const pr = await s.q.query(
          `UPDATE jinxed.git_pull_requests SET head_sha = $2, author = 'octo-reviewer', state = 'merged'
            WHERE id = $1`,
          [work.pullRequestId, 'c'.repeat(40)],
        );
        const is = await s.q.query(`UPDATE jinxed.git_issues SET state = 'closed' WHERE id = $1`, [
          issueId,
        ]);
        return [pr.rowCount, is.rowCount];
      });
    expect(await forge(ARNO)).toEqual([0, 0]);
    expect(await forge(ALICE)).toEqual([0, 0]);
    expect(await forge(work.agent)).toEqual([0, 0]);
    const insert = await inScope(g.api.db.appPool, work.agent, w.pid, (s) =>
      s.q.query(
        `INSERT INTO jinxed.git_pull_requests (organization_id, project_id, repository_id, number, title,
           head_branch, base_branch, head_sha, author, task_id)
         VALUES ($1, $2, $3, 9999, 't', $4, 'main', $5, 'x', $6)`,
        [ACME, w.pid, w.repositoryId, taskBranchName(taskId), 'b'.repeat(40), taskId],
      ),
    ).then(
      () => null,
      (e: { code?: string }) => e.code,
    );
    expect(insert).toBe('42501');
    const [p] = await adminQuery<{ head_sha: string; state: string }>(
      g.api.db,
      'SELECT head_sha, state FROM jinxed.git_pull_requests WHERE id = $1',
      [work.pullRequestId],
    );
    expect(p).toEqual({ head_sha: work.headSha, state: 'open' });
  }, 180_000);
});

describe('review round 1 minors', () => {
  let w: GitWorld;
  beforeAll(async () => {
    w = await gitWorld(g);
  }, 120_000);

  it('m1: a green commit status with the same name does not mask a failing check run', async () => {
    const pr = await readyPr(g, w, { ci: 'failure' });
    g.provider.simulateCheck(w.providerRepoId, pr.headSha, 'ci/test', 'success', 'status');
    await deliverWebhooks(g);
    expect((await eligibility(g, w, pr.pullRequestId)).reasons).toEqual(['CI_FAILED']);
    // a re-run of the same check run supersedes the failure → green
    g.provider.simulateCheck(w.providerRepoId, pr.headSha, 'ci/test', 'success');
    await deliverWebhooks(g);
    expect((await eligibility(g, w, pr.pullRequestId)).eligible).toBe(true);
  }, 180_000);

  it('m2: an installation is active in one project only', async () => {
    const other = await gitWorld(g);
    const r = await g.api.as('alice').post(`/api/v1/projects/${other.pid}/git/installations`, {
      provider: 'fake',
      externalId: w.externalId,
      keySecretName: 'git-app-key', // secret-scan:allow secret ref NAME, no value
      webhookSecretName: 'git-webhook', // secret-scan:allow secret ref NAME, no value
      permissions: ['read'],
    });
    expect(r.statusCode, r.body).toBe(409);
    expect(r.json().error.details.reason).toBe('INSTALLATION_ALREADY_REGISTERED');
  }, 180_000);

  it('m3: installation tokens are revoked at the provider after use', async () => {
    const before = g.provider.calls.get('revokeToken') ?? 0;
    await readyPr(g, w);
    expect((g.provider.calls.get('revokeToken') ?? 0) - before).toBeGreaterThan(0);
    expect(g.provider.liveTokenCount()).toBe(0);
  }, 180_000);

  it('m4: a replayed body under a new delivery id is a duplicate', async () => {
    g.provider.takeDeliveries();
    g.provider.simulateIssue(w.providerRepoId, { title: 'Body dedup', body: 'b' });
    const [d] = g.provider.takeDeliveries();
    expect((await postDelivery(g, d!)).status).toBe(202);
    const replay = await signFake(g, w, d!.body, { deliveryId: randomUUID() });
    expect(await postDelivery(g, replay)).toEqual({ status: 200, body: { status: 'duplicate' } });
  }, 60_000);

  it('m5: repeated signature failures are audited once per window (with the count)', async () => {
    const quiet = await gitWorld(g);
    g.provider.takeDeliveries();
    g.provider.simulateIssue(quiet.providerRepoId, { title: 'flood', body: 'b' });
    const [d] = g.provider.takeDeliveries();
    for (let i = 0; i < 5; i++) {
      // the raw body changed after signing (trailing bytes): the signature no longer verifies
      const bad = { ...d!, body: Buffer.concat([d!.body, Buffer.from(' '.repeat(i + 1))]) };
      expect((await postDelivery(g, bad)).status).toBe(401);
    }
    const rows = await adminQuery<{ n: number }>(
      g.api.db,
      `SELECT count(*)::int AS n FROM jinxed.audit_events WHERE project_id = $1 AND action = 'git.webhook'
         AND decision = 'DENY'`,
      [quiet.pid],
    );
    expect(rows[0]!.n).toBe(1);
  }, 180_000);

  it('m6: CHANGES_REQUESTED given at an older head still blocks', async () => {
    const pr = await readyPr(g, w);
    g.provider.simulateReview(w.providerRepoId, pr.prNumber, 'octo-critic', 'CHANGES_REQUESTED');
    await deliverWebhooks(g);
    const newHead = g.provider.simulatePush(w.providerRepoId, taskBranchName(pr.taskId), {
      'NOTES.md': 'later\n',
    });
    g.provider.simulateCheck(w.providerRepoId, newHead, 'ci/test', 'success');
    g.provider.simulateReview(w.providerRepoId, pr.prNumber, 'octo-reviewer', 'APPROVED');
    await deliverWebhooks(g);
    expect((await eligibility(g, w, pr.pullRequestId, newHead)).reasons).toEqual(
      expect.arrayContaining(['CHANGES_REQUESTED']),
    );
  }, 180_000);

  it('m7: a live base-branch change (not yet mirrored) blocks', async () => {
    const pr = await readyPr(g, w);
    g.provider.simulateBaseChange(w.providerRepoId, pr.prNumber, 'release');
    g.provider.takeDeliveries(); // the webhook is lost: only the live read sees it
    expect((await eligibility(g, w, pr.pullRequestId)).reasons).toEqual([
      'TARGET_BRANCH_NOT_ALLOWED',
      'BASE_BRANCH_CHANGED',
    ]);
  }, 180_000);

  it('m8: pr.merge through the generic actions route is refused (no orphan intent)', async () => {
    const pr = await readyPr(g, w);
    const r = await g.api.as('alice').post(
      `/api/v1/projects/${w.pid}/actions`,
      {
        action: 'pr.merge',
        resourceId: prResource(w.repositoryId, pr.prNumber),
        payload: { expectedHeadSha: pr.headSha },
      },
      { 'idempotency-key': newKey() },
    );
    expect(r.statusCode, r.body).toBe(403);
    expect(r.json().error.details.reasonCodes).toEqual(['USE_GIT_MERGE_ROUTE']);
    const n = await adminQuery<{ n: number }>(
      g.api.db,
      'SELECT count(*)::int AS n FROM jinxed.git_merge_attempts WHERE pull_request_id = $1',
      [pr.pullRequestId],
    );
    expect(n[0]!.n).toBe(0);
  }, 180_000);
});
