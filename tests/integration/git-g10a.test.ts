import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { treeDigest } from '@jinxed/git-provider';
import { ACME, adminQuery } from '../support/tasks';
import {
  agentWorks,
  ciAndApproval,
  createGitTestApi,
  gitWorld,
  issueTask,
  mergeWithApproval,
  verify,
  type GitTestApi,
} from '../support/git';

// WP-10 / G10a end to end against the FAKE Git provider (FakeGitProvider; no network, never GitHub):
// issue → task → branch → PR → independent review (WP-08 blind + adversarial + trusted runner) → CI → human
// approval → SHA-bound merge. Every step uses the production path: the API (humans), the task engine + Action
// Broker with the lease (agent), the verification service and the trusted runner (container sandbox), signed
// webhooks (provider → API) and the two-phase merge.
let g: GitTestApi;
beforeAll(async () => {
  g = await createGitTestApi();
}, 120_000);
afterAll(async () => {
  await g?.api.close();
});

describe('G10a: issue → task → branch → PR → independent review → CI → approval → merge (fake provider)', () => {
  it('runs the full lifecycle and binds every gate to the PR head SHA', async () => {
    const { api, provider } = g;
    const w = await gitWorld(g);

    // 1. issue (provider side, labelled) → polling reconciliation creates ONE linked software task
    const { taskId, issueId } = await issueTask(g, w);
    const [task] = await adminQuery<{
      kind: string;
      origin: string;
      input: { repositoryId: string; details: string };
      requested_capabilities: string[];
    }>(
      api.db,
      'SELECT kind, origin, input, requested_capabilities FROM jinxed.tasks WHERE id = $1',
      [taskId],
    );
    expect(task).toMatchObject({ kind: 'software', origin: 'issue' });
    expect(task!.input.repositoryId).toBe(w.repositoryId);
    expect(JSON.parse(task!.input.details).untrustedIssue.trust).toBe('untrusted');
    // a second reconcile does not create a second task
    await api.as('alice').post(`/api/v1/projects/${w.pid}/git/reconcile`);
    const links = await adminQuery<{ n: number }>(
      api.db,
      'SELECT count(*)::int AS n FROM jinxed.git_issue_task_links WHERE issue_id = $1',
      [issueId],
    );
    expect(links[0]!.n).toBe(1);

    // 2.–3. agent: snapshot, push to its own task branch, open the PR (approved by a human), report
    const work = await agentWorks(g, w, taskId);
    expect(provider.calls.get('push')).toBe(1);
    const prView = await api
      .as('arno')
      .get(`/api/v1/projects/${w.pid}/git/pull-requests/${work.pullRequestId}`);
    expect(prView.statusCode).toBe(200);
    expect(prView.json()).toMatchObject({
      headBranch: `jinxed/task-${taskId}`,
      headSha: work.headSha,
      taskId,
      state: 'open',
      mergeState: 'none',
      contentTrust: 'untrusted',
    });

    // before review / CI / approval the gate blocks (fail closed, every missing fact named)
    const early = await api
      .as('arno')
      .get(`/api/v1/projects/${w.pid}/git/pull-requests/${work.pullRequestId}/merge-eligibility`);
    expect(early.statusCode, early.body).toBe(200);
    expect(early.json().report.eligible).toBe(false);
    expect(early.json().report.reasons).toEqual(
      expect.arrayContaining([
        'VERIFICATION_MISSING',
        'TASK_NOT_ACCEPTED',
        'CI_REQUIRED_CHECK_MISSING',
        'APPROVALS_MISSING',
      ]),
    );

    // 4. independent review (WP-08) with the trusted runner; the candidate is bound to the pushed head SHA
    const state = await verify(g, w, taskId);
    expect(state).toBe('COMPLETED');
    const [run] = await adminQuery<{
      outcome: string;
      candidate_head_sha: string;
      candidate_branch: string;
      candidate_repository_id: string;
      candidate_tree_digest: string;
      candidate: { git: { headSha: string; treeDigest: string } };
    }>(
      api.db,
      `SELECT outcome, candidate_head_sha, candidate_branch, candidate_repository_id, candidate_tree_digest, candidate
         FROM jinxed.verification_runs WHERE subject_task_id = $1 ORDER BY round DESC LIMIT 1`,
      [taskId],
    );
    expect(run).toMatchObject({
      outcome: 'ACCEPTED',
      candidate_head_sha: work.headSha,
      candidate_branch: `jinxed/task-${taskId}`,
      candidate_repository_id: w.repositoryId,
    });
    expect(run!.candidate.git.headSha).toBe(work.headSha);
    // B1: the run is bound to the TREE at the pushed head (server-derived digest recorded at push time, from a
    // provider read), and that tree really carries the fix the baseline checks
    const pushedTree = await g.service.candidateTree({
      organizationId: ACME,
      projectId: w.pid,
      repositoryId: w.repositoryId,
      headSha: work.headSha,
    });
    expect(pushedTree.truncated).toBe(false);
    const index = pushedTree.files.find((f) => f.path === 'src/index.js');
    expect(Buffer.from(index!.contentBase64, 'base64').toString()).toBe(
      'export const answer = 42;\n',
    );
    const digest = treeDigest(pushedTree.files);
    expect(run!.candidate_tree_digest).toBe(digest);
    expect(run!.candidate.git.treeDigest).toBe(digest);
    const [push] = await adminQuery<{ tree_digest: string }>(
      api.db,
      'SELECT tree_digest FROM jinxed.git_pushes WHERE new_sha = $1',
      [work.headSha],
    );
    expect(push!.tree_digest).toBe(digest);
    // the protected baseline really ran in the trusted runner's sandbox against this candidate
    const reps = await adminQuery<{ termination: string; exit_code: number; check_name: string }>(
      api.db,
      `SELECT r.termination, r.exit_code, r.check_name FROM jinxed.runner_reports r
         JOIN jinxed.verification_runs v ON v.id = r.run_id WHERE v.subject_task_id = $1`,
      [taskId],
    );
    expect(reps).toEqual([{ termination: 'exited', exit_code: 0, check_name: 'unit' }]);

    // 5. CI + 6. human approval on the provider, delivered by signed webhooks
    await ciAndApproval(g, w, work);
    const elig = await api
      .as('alice')
      .get(`/api/v1/projects/${w.pid}/git/pull-requests/${work.pullRequestId}/merge-eligibility`);
    expect(elig.json().report, elig.body).toMatchObject({
      eligible: true,
      reasons: [],
      headSha: work.headSha,
      verification: { headSha: work.headSha, outcome: 'ACCEPTED', atHead: true, treeMatches: true },
    });
    expect(elig.json().report.approvals.valid).toEqual(['octo-reviewer']);

    // 7. merge: owner requests (approval bound to the head SHA), a second human approves, owner resubmits
    const { first, final } = await mergeWithApproval(g, w, work.pullRequestId, work.headSha);
    expect(first.statusCode, first.body).toBe(202);
    expect(final.statusCode, final.body).toBe(200);
    expect(final.json().mergeAttempt).toMatchObject({
      status: 'merged',
      expectedHeadSha: work.headSha,
    });
    expect(final.json().mergeAttempt.mergeSha).toMatch(/^[0-9a-f]{40}$/);
    expect(provider.calls.get('merge')).toBe(1);
    const after = await api
      .as('arno')
      .get(`/api/v1/projects/${w.pid}/git/pull-requests/${work.pullRequestId}`);
    expect(after.json()).toMatchObject({ state: 'merged', mergeState: 'merged' });

    // the provider agrees (merged at the expected head); the audit chain has intent + outcome
    const audits = await adminQuery<{ action: string; decision: string }>(
      api.db,
      `SELECT action, decision FROM jinxed.audit_events WHERE project_id = $1 AND action LIKE 'git.merge.%'
       ORDER BY sequence`,
      [w.pid],
    );
    expect(audits.map((a) => `${a.action}:${a.decision}`)).toEqual([
      'git.merge.intent:RECORDED',
      'git.merge.outcome:SUCCEEDED',
    ]);
    // a second (approved) merge request of the merged PR is refused by the gate: no second provider call
    const again = await mergeWithApproval(g, w, work.pullRequestId, work.headSha);
    expect(again.final.statusCode, again.final.body).toBe(403);
    expect(again.final.json().error.details.reasonCodes).toEqual(
      expect.arrayContaining(['MERGE_GATE_BLOCKED', 'ALREADY_MERGED']),
    );
    expect(provider.calls.get('merge')).toBe(1);
    // the task is done; the issue's task link and the merged PR are visible to every member
    const [t] = await adminQuery<{ state: string }>(
      api.db,
      'SELECT state FROM jinxed.tasks WHERE id = $1',
      [taskId],
    );
    expect(t!.state).toBe('COMPLETED');
  }, 300_000);
});
