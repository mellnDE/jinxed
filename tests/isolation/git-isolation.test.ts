import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { taskBranchName } from '@jinxed/git-provider';
import { withScope } from '@jinxed/persistence';
import { branchResource } from '@jinxed/software-lifecycle';
import { ACME, ALICE, adminQuery } from '../support/tasks';
import {
  agentWorks,
  agentSubmit,
  b64,
  createGitTestApi,
  gitWorld,
  issueTask,
  postDelivery,
  signFake,
  type AgentWork,
  type GitTestApi,
  type GitWorld,
} from '../support/git';

// WP-10 cross-project / cross-org isolation of the Git lifecycle (fake provider): ids of one project are 404 from
// another (identical to missing ids), agents of one project cannot touch another project's repository, a provider
// repository is registered in one project only, and one project's webhook secret cannot speak for another's
// repository. RLS re-checks every row.
let g: GitTestApi;
let A: GitWorld;
let B: GitWorld;
let workA: AgentWork;
let workB: AgentWork;
beforeAll(async () => {
  g = await createGitTestApi();
  A = await gitWorld(g);
  B = await gitWorld(g);
  workA = await agentWorks(g, A, (await issueTask(g, A, 'isolation A')).taskId, { report: false });
  workB = await agentWorks(g, B, (await issueTask(g, B, 'isolation B')).taskId, { report: false });
}, 180_000);
afterAll(async () => {
  await g?.api.close();
});

const objectUrls = (pid: string, w: GitWorld, work: AgentWork, issueId: string) => ({
  repo: `/api/v1/projects/${pid}/git/repositories/${w.repositoryId}`,
  pr: `/api/v1/projects/${pid}/git/pull-requests/${work.pullRequestId}`,
  eligibility: `/api/v1/projects/${pid}/git/pull-requests/${work.pullRequestId}/merge-eligibility`,
  attempts: `/api/v1/projects/${pid}/git/pull-requests/${work.pullRequestId}/merge-attempts`,
  issue: `/api/v1/projects/${pid}/git/issues/${issueId}`,
});

describe('API: ids of another project / org are indistinguishable from missing ids', () => {
  it("project B's routes never resolve project A's repository, PR or issue", async () => {
    const issues = await g.api.as('alice').get(`/api/v1/projects/${A.pid}/git/issues`);
    const issueA = issues.json().items[0].id as string;
    const alice = g.api.as('alice');
    for (const [name, url] of Object.entries(objectUrls(B.pid, A, workA, issueA))) {
      const r = await alice.get(url);
      expect(r.statusCode, name).toBe(404);
    }
    const writes = [
      alice.post(`/api/v1/projects/${B.pid}/git/repositories/${A.repositoryId}/issues`, {
        title: 'x',
      }),
      alice.post(`/api/v1/projects/${B.pid}/git/pull-requests/${workA.pullRequestId}/merge`, {
        expectedHeadSha: workA.headSha,
      }),
      alice.post(`/api/v1/projects/${B.pid}/git/pull-requests/${workA.pullRequestId}/comments`, {
        body: 'x',
      }),
      alice.post(`/api/v1/projects/${B.pid}/git/issues/${issueA}/task`),
      alice.post(`/api/v1/projects/${B.pid}/git/repositories/${A.repositoryId}/revoke`, undefined, {
        'if-match': '"1"',
      }),
    ];
    for (const r of await Promise.all(writes)) expect(r.statusCode, r.body).toBe(404);
    // lists of B never contain A's rows
    for (const path of ['repositories', 'issues', 'pull-requests', 'installations', 'releases']) {
      const r = await alice.get(`/api/v1/projects/${B.pid}/git/${path}`);
      expect(r.statusCode).toBe(200);
      expect(r.body).not.toContain(A.repositoryId);
      expect(r.body).not.toContain(workA.pullRequestId);
    }
  });

  it('a user of another organization gets 404 on every git endpoint of the project', async () => {
    const bob = g.api.as('bob');
    const issues = await g.api.as('alice').get(`/api/v1/projects/${A.pid}/git/issues`);
    for (const url of Object.values(objectUrls(A.pid, A, workA, issues.json().items[0].id))) {
      expect((await bob.get(url)).statusCode).toBe(404);
    }
    expect((await bob.post(`/api/v1/projects/${A.pid}/git/reconcile`)).statusCode).toBe(404);
    expect(
      (
        await bob.post(`/api/v1/projects/${A.pid}/git/pull-requests/${workA.pullRequestId}/merge`, {
          expectedHeadSha: workA.headSha,
        })
      ).statusCode,
    ).toBe(404);
  });
});

describe('agents and provider credentials stay in their project', () => {
  it("project B's agent cannot push to project A's repository (scope, registry and task binding)", async () => {
    const pushes = g.provider.calls.get('push') ?? 0;
    const r = await agentSubmit(g, workB.agent, B.pid, workB.lease, {
      action: 'git.branch.push',
      resourceId: branchResource(A.repositoryId, taskBranchName(workB.taskId)),
      payload: { parentSha: workB.headSha, changes: [{ path: 'x', contentBase64: b64('x') }] },
    });
    expect(r.status).toBe('denied');
    expect(r.decision.reasonCodes).toContain('RESOURCE_OUTSIDE_EXTERNAL_SCOPE');
    expect(g.provider.calls.get('push') ?? 0).toBe(pushes);
  });

  it('a provider repository is registered in one project only; a foreign installation cannot read it', async () => {
    const inst = await g.api.as('alice').get(`/api/v1/projects/${B.pid}/git/installations`);
    const r = await g.api.as('alice').post(`/api/v1/projects/${B.pid}/git/repositories`, {
      installationId: inst.json().items[0].id,
      providerRepoId: A.providerRepoId,
      fullName: A.fullName,
    });
    expect(r.statusCode).toBeGreaterThanOrEqual(400);
    expect(r.statusCode).toBeLessThan(500);
    const rows = await adminQuery<{ n: number }>(
      g.api.db,
      `SELECT count(*)::int AS n FROM jinxed.git_repositories WHERE provider_repo_id = $1`,
      [A.providerRepoId],
    );
    expect(rows[0]!.n).toBe(1);
  });

  it("an installation cannot reference another project's secret", async () => {
    const r = await g.api.as('alice').post(`/api/v1/projects/${B.pid}/git/installations`, {
      provider: 'fake',
      externalId: A.externalId,
      keySecretName: 'git-app-key-of-a', // secret-scan:allow secret ref NAME, no value
      webhookSecretName: 'git-webhook', // secret-scan:allow secret ref NAME, no value
      permissions: ['read'],
    });
    expect(r.statusCode).toBeGreaterThanOrEqual(400);
    expect(r.statusCode).toBeLessThan(500);
  });

  it("project B's webhook secret cannot speak for project A's repository", async () => {
    const body = Buffer.from(
      JSON.stringify({
        action: 'opened',
        issue: { number: 1 },
        repository: { id: Number(A.providerRepoId) },
      }),
    );
    const forged = await signFake(g, B, body);
    expect(await postDelivery(g, forged)).toEqual({
      status: 401,
      body: { status: 'rejected', reason: 'WEBHOOK_REJECTED' },
    });
  });

  it("RLS: a principal scoped to project B reads none of project A's git rows", async () => {
    const counts = await withScope(
      g.api.db.appPool,
      { principalId: ALICE, organizationId: ACME, projectIds: [B.pid] },
      async (q) => {
        const out: Record<string, number> = {};
        for (const t of [
          'git_installations',
          'git_repositories',
          'git_task_branches',
          'git_pushes',
          'git_issues',
          'git_pull_requests',
          'git_webhook_receipts',
        ]) {
          out[t] = (
            await q.query<{ n: number }>(
              `SELECT count(*)::int AS n FROM jinxed.${t} WHERE project_id = $1`,
              [A.pid],
            )
          ).rows[0]!.n;
        }
        return out;
      },
    );
    expect(Object.values(counts).every((n) => n === 0)).toBe(true);
  });
});
