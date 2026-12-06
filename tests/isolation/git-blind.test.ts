import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { withScope } from '@jinxed/persistence';
import { TaskEngine } from '@jinxed/task-engine';
import { VerificationLoop, VerificationService } from '@jinxed/verification';
import { approve } from '../support/governance';
import { ACME, adminQuery } from '../support/tasks';
import { repoResource } from '@jinxed/software-lifecycle';
import {
  agentSubmit,
  agentWorks,
  createGitTestApi,
  gitWorld,
  issueTask,
  SEED,
  type GitTestApi,
  type GitWorld,
} from '../support/git';

// WP-09 review round 2 (F1, G08/G10a): the candidate's pull request, task branch, pushes, issue link, PR reviews and
// merge attempts are invisible to a PENDING human blind reviewer (API and runtime-role reads) and visible after the
// blind lock. Before migration 0030 these WP-10 tables had project-scope read policies only. Round 3 (R3-1): an issue
// the executor FILED during the subject task (issue.create, origin_task_id) is hidden as well (migration 0031).
let g: GitTestApi;
let w: GitWorld;
const ARNO = SEED.users.arno.id;
beforeAll(async () => {
  g = await createGitTestApi();
  w = await gitWorld(g);
}, 180_000);
afterAll(async () => {
  await g?.api.close();
});

const loop = () =>
  new VerificationLoop(g.api.db.appPool, new VerificationService({ engine: new TaskEngine() }));

const rowsAs = (principalId: string, taskId: string, prId: string) =>
  withScope(
    g.api.db.appPool,
    { principalId, organizationId: ACME, projectIds: [w.pid] },
    async (q) => {
      const n = async (sql: string, args: unknown[]) => (await q.query(sql, args)).rowCount;
      return {
        pullRequests: await n('SELECT 1 FROM jinxed.git_pull_requests WHERE task_id = $1', [
          taskId,
        ]),
        branches: await n('SELECT 1 FROM jinxed.git_task_branches WHERE task_id = $1', [taskId]),
        pushes: await n('SELECT 1 FROM jinxed.git_pushes WHERE task_id = $1', [taskId]),
        issueLinks: await n('SELECT 1 FROM jinxed.git_issue_task_links WHERE task_id = $1', [
          taskId,
        ]),
        reviews: await n('SELECT 1 FROM jinxed.git_pr_reviews WHERE pull_request_id = $1', [prId]),
        mergeAttempts: await n(
          'SELECT 1 FROM jinxed.git_merge_attempts WHERE pull_request_id = $1',
          [prId],
        ),
        filedIssues: await n('SELECT 1 FROM jinxed.git_issues WHERE origin_task_id = $1', [taskId]),
      };
    },
  );

describe('F1: git rows of a subject tree are hidden from its pending blind reviewer until the lock', () => {
  it('PR list/detail, branches, pushes, issue links, PR reviews, merge attempts', async () => {
    const { taskId, issueId } = await issueTask(g, w, 'Blind git subject');
    // fixture: the issue-linked work task may also file issues (issue.create), so its lease grants that action
    const cap = new pg.Client({ connectionString: g.api.db.adminUrl });
    await cap.connect();
    try {
      await cap.query('BEGIN');
      await cap.query(`SET LOCAL session_replication_role = 'replica'`);
      await cap.query(
        `UPDATE jinxed.tasks SET requested_capabilities = array_append(requested_capabilities, 'issue.create')
          WHERE id = $1`,
        [taskId],
      );
      await cap.query('COMMIT');
    } finally {
      await cap.end();
    }
    let filedIssueId = '';
    const filedTitle = `Follow-up filed by the executor ${randomUUID().slice(0, 8)}`;
    // push + PR (four-eyes) + an issue filed by the agent during the task (issue.create) + report → VERIFYING
    const work = await agentWorks(g, w, taskId, {
      beforeReport: async (agent, lease) => {
        const input = {
          action: 'issue.create',
          resourceId: repoResource(w.repositoryId),
          payload: {
            title: filedTitle,
            body: 'executor-only detail: the off-by-one lives in src/index.js',
            labels: ['jinxed'],
            reason: 'found while fixing the answer; out of scope for this task',
            acceptanceCriteria: ['the off-by-one is fixed'],
            component: 'core',
          },
        };
        const key = randomUUID();
        let out = await agentSubmit(g, agent, w.pid, lease, input, key);
        if (out.status === 'approval_required') {
          const approvalId = (out as { approval: { id: string } }).approval.id;
          expect((await approve(g.api, w.pid, approvalId, 'vera')).statusCode).toBe(200);
          out = await agentSubmit(g, agent, w.pid, lease, { ...input, approvalId }, key);
        }
        expect(out.status, JSON.stringify(out)).toBe('executed');
        filedIssueId = (out as unknown as { execution: { result: { issueId: string } } }).execution
          .result.issueId;
      },
    });
    await loop().tickOnce(); // candidate frozen; the blind phase waits for a blind report
    const run = (
      await adminQuery<{ id: string }>(
        g.api.db,
        `SELECT id FROM jinxed.verification_runs WHERE subject_task_id = $1 AND status = 'OPEN'`,
        [taskId],
      )
    )[0]!;
    expect(run).toBeTruthy();
    // plant a provider PR review and a failed merge attempt of the candidate PR (admin fixture, triggers off)
    const c0 = new pg.Client({ connectionString: g.api.db.adminUrl });
    await c0.connect();
    try {
      await c0.query('BEGIN');
      await c0.query(`SET LOCAL session_replication_role = 'replica'`);
      await c0.query(
        `INSERT INTO jinxed.git_pr_reviews (organization_id, project_id, pull_request_id, provider_review_id,
           reviewer, state, commit_sha, submitted_at, reviewer_permission)
         VALUES ($1, $2, $3, $4, 'fake-human', 'APPROVED', $5, now(), 'write')`,
        [ACME, w.pid, work.pullRequestId, `blind-${randomUUID().slice(0, 8)}`, work.headSha],
      );
      await c0.query(
        `INSERT INTO jinxed.git_merge_attempts (organization_id, project_id, pull_request_id, expected_head_sha,
           verification_run_id, method, status, reason, gate_report, idempotency_key, requested_by)
         VALUES ($1, $2, $3, $4, $5, 'squash', 'failed', 'MERGE_GATE', '{}'::jsonb, $6, $7)`,
        [
          ACME,
          w.pid,
          work.pullRequestId,
          work.headSha,
          run.id,
          `blind-merge-${randomUUID()}`,
          SEED.users.alice.id,
        ],
      );
      await c0.query('COMMIT');
    } finally {
      await c0.end();
    }
    const alice = g.api.as('alice');
    const owner = await rowsAs(SEED.users.alice.id, taskId, work.pullRequestId);
    expect(owner).toMatchObject({
      pullRequests: 1,
      branches: 1,
      issueLinks: 1,
      reviews: 1,
      mergeAttempts: 1,
      filedIssues: 1,
    });
    expect(owner.pushes).toBeGreaterThan(0);

    // arno (contributor, never read the result) becomes the human blind reviewer
    const a = await alice.post(`/api/v1/projects/${w.pid}/verification/runs/${run.id}/reviewers`, {
      reviewerId: ARNO,
    });
    expect(a.statusCode, a.body).toBe(201);
    const reviewId = a.json().reviewId as string;
    const arno = g.api.as('arno');

    // ---- runtime-role reads: nothing of the subject tree
    expect(await rowsAs(ARNO, taskId, work.pullRequestId)).toEqual({
      pullRequests: 0,
      branches: 0,
      pushes: 0,
      issueLinks: 0,
      reviews: 0,
      mergeAttempts: 0,
      filedIssues: 0,
    });
    // ---- API: the PR list omits it, the PR detail is identical to a missing PR, the issue has no work task
    const list = await arno.get(`/api/v1/projects/${w.pid}/git/pull-requests`);
    expect(list.statusCode, list.body).toBe(200);
    for (const s of [work.pullRequestId, taskId, work.headSha, 'Fix the answer'])
      expect(list.body).not.toContain(s);
    const pr = await arno.get(`/api/v1/projects/${w.pid}/git/pull-requests/${work.pullRequestId}`);
    const ghost = await arno.get(`/api/v1/projects/${w.pid}/git/pull-requests/${randomUUID()}`);
    expect(pr.statusCode).toBe(404);
    const strip = (r: { json(): { error: Record<string, unknown> } }) => {
      const b = r.json();
      delete b.error.requestId;
      return b;
    };
    expect(strip(pr)).toEqual(strip(ghost));
    const attempts = await arno.get(
      `/api/v1/projects/${w.pid}/git/pull-requests/${work.pullRequestId}/merge-attempts`,
    );
    expect(attempts.statusCode).toBe(404);
    const issue = await arno.get(`/api/v1/projects/${w.pid}/git/issues/${issueId}`);
    expect(issue.statusCode, issue.body).toBe(200);
    expect(issue.body).not.toContain(taskId);
    // the issue the executor filed during the subject task: absent from the list, detail = missing issue
    const issues = await arno.get(`/api/v1/projects/${w.pid}/git/issues`);
    expect(issues.statusCode, issues.body).toBe(200);
    for (const x of [filedIssueId, filedTitle, 'executor-only detail'])
      expect(issues.body).not.toContain(x);
    const filed = await arno.get(`/api/v1/projects/${w.pid}/git/issues/${filedIssueId}`);
    const ghostIssue = await arno.get(`/api/v1/projects/${w.pid}/git/issues/${randomUUID()}`);
    expect(filed.statusCode).toBe(404);
    expect(strip(filed)).toEqual(strip(ghostIssue));

    // ---- the blind report is submitted and locked → the reviewer sees the candidate's git rows
    const brief = (
      await arno.get(`/api/v1/projects/${w.pid}/verification/reviews/${reviewId}/brief`)
    ).json() as {
      snapshotHash: string;
      version: number;
      snapshot: { acceptanceCriteria: unknown[] };
    };
    const sub = await arno.post(
      `/api/v1/projects/${w.pid}/verification/reviews/${reviewId}/report`,
      {
        schemaVersion: 1,
        kind: 'blind_review',
        runId: run.id,
        snapshotHash: brief.snapshotHash,
        criteriaChecks: brief.snapshot.acceptanceCriteria.map((_, i) => ({
          criterion: i,
          check: `human check ${i}`,
        })),
        counterexamples: ['none found'],
        testPlan: 'independent human test plan',
        verdict: 'CHECKS_READY',
        reasonCodes: [],
      },
      { 'if-match': `"${brief.version}"` },
    );
    expect(sub.statusCode, sub.body).toBe(200);
    await loop().tickOnce();
    expect(
      await adminQuery(g.api.db, 'SELECT 1 FROM jinxed.review_locks WHERE run_id = $1', [run.id]),
    ).toHaveLength(1);
    const after = await rowsAs(ARNO, taskId, work.pullRequestId);
    expect(after).toEqual(owner);
    expect(
      (await arno.get(`/api/v1/projects/${w.pid}/git/pull-requests/${work.pullRequestId}`))
        .statusCode,
    ).toBe(200);
    expect((await arno.get(`/api/v1/projects/${w.pid}/git/pull-requests`)).body).toContain(
      work.pullRequestId,
    );
    expect(
      (await arno.get(`/api/v1/projects/${w.pid}/git/issues/${filedIssueId}`)).statusCode,
    ).toBe(200);
  }, 180_000);
});
