import { createHmac, createVerify, generateKeyPairSync } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  GITHUB_CAPABILITIES,
  GitHubProvider,
  githubWebhookVerifier,
  normalizeEvent,
  type KeyUse,
  type RepoRef,
} from './index';

// MOCK CONTRACT tests of the GitHub adapter (status: unverified). The mock transport answers with the documented
// shapes and status codes (docs/integrations/git-providers.md, G1/G2). No request leaves the process: the adapter only
// ever sees the injected fetch. A live run is G10b (BLOCKED, docs/runbooks/live-git-g10b.md).
const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const pem = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
const key: KeyUse = (fn) => fn(pem);
const REPO: RepoRef = { providerRepoId: '4242', fullName: 'acme-sandbox/widgets' };
const SHA = (c: string) => c.repeat(40);

interface Call {
  method: string;
  url: string;
  headers: Record<string, string>;
  body: unknown;
}
type Handler = (c: Call) => Response | Promise<Response>;

function mock(routes: Record<string, Handler>) {
  const calls: Call[] = [];
  const f = (async (url: string, init: RequestInit) => {
    const u = new URL(url);
    const call: Call = {
      method: String(init.method),
      url: `${u.pathname}${u.search}`,
      headers: init.headers as Record<string, string>,
      body: init.body ? JSON.parse(String(init.body)) : undefined,
    };
    calls.push(call);
    expect(u.origin).toBe('https://api.github.com');
    const h = routes[`${call.method} ${u.pathname}`];
    if (!h) return new Response(JSON.stringify({ message: 'Not Found' }), { status: 404 });
    return h(call);
  }) as unknown as typeof fetch;
  return { f, calls };
}

const json = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status, headers });

const ghToken = ['ghs', 'mockinstallationtoken', 'dev', 'only'].join('_');
const tokenRoute = {
  'POST /app/installations/99/access_tokens': () =>
    json({ token: ghToken, expires_at: '2999-01-01T00:00:00Z' }, 201),
};

async function provider(
  routes: Record<string, Handler>,
  permission: 'read' | 'write' | 'merge' = 'read',
) {
  const m = mock({ ...tokenRoute, ...routes });
  const gh = new GitHubProvider({ appId: '123', fetch: m.f });
  const token = await gh.mintToken({ installationId: '99', repositories: [REPO], permission }, key);
  return { gh, token, calls: m.calls };
}

describe('GitHubProvider (mock contract; unverified)', () => {
  it('is declared unverified and never offers force push', () => {
    expect(GITHUB_CAPABILITIES).toMatchObject({
      status: 'unverified',
      forcePush: false,
      atomicExpectedHeadMerge: true,
    });
    expect(
      () => new GitHubProvider({ appId: '1', fetch, baseUrl: 'http://api.github.com' }),
    ).toThrow();
  });

  it('mints a down-scoped installation token with an RS256 App JWT', async () => {
    const { calls, token } = await provider({}, 'merge');
    const c = calls[0]!;
    expect(c.body).toEqual({
      repository_ids: [4242],
      permissions: {
        metadata: 'read',
        contents: 'write',
        pull_requests: 'write',
        checks: 'read',
        statuses: 'read',
      },
    });
    const jwt = c.headers['authorization']!.replace(/^Bearer /, '');
    const [h, b, s] = jwt.split('.');
    expect(JSON.parse(Buffer.from(b!, 'base64url').toString())).toMatchObject({ iss: '123' });
    expect(
      createVerify('RSA-SHA256')
        .update(`${h}.${b}`)
        .verify(publicKey, Buffer.from(s!, 'base64url')),
    ).toBe(true);
    expect(JSON.stringify(token)).not.toContain(ghToken);
  });

  it('merge always sends the expected head SHA, never bypass_rules; 409 → HEAD_MOVED, 405 → NOT_MERGEABLE', async () => {
    let status = 409;
    const { gh, token, calls } = await provider(
      { 'PUT /repos/acme-sandbox/widgets/pulls/7/merge': () => json({ message: 'x' }, status) },
      'merge',
    );
    const req = { expectedHeadSha: SHA('a'), method: 'squash' as const, commitTitle: 'm' };
    await expect(gh.merge({ token }, REPO, 7, req)).rejects.toMatchObject({
      code: 'HEAD_MOVED',
      uncertain: false,
    });
    status = 405;
    await expect(gh.merge({ token }, REPO, 7, req)).rejects.toMatchObject({
      code: 'NOT_MERGEABLE',
    });
    status = 502;
    await expect(gh.merge({ token }, REPO, 7, req)).rejects.toMatchObject({
      code: 'UNAVAILABLE',
      uncertain: true,
    });
    const body = calls.at(-1)!.body as Record<string, unknown>;
    expect(body).toEqual({ sha: SHA('a'), merge_method: 'squash', commit_title: 'm' });
    expect(body).not.toHaveProperty('bypass_rules');
    expect(calls.at(-1)!.headers['authorization']).toBe(`Bearer ${ghToken}`);
  });

  it('a merge token is required for merge; a read token is refused before any request', async () => {
    const { gh, token, calls } = await provider({}, 'read');
    const n = calls.length;
    await expect(
      gh.merge({ token }, REPO, 7, {
        expectedHeadSha: SHA('a'),
        method: 'merge',
        commitTitle: 't',
      }),
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
    expect(calls.length).toBe(n);
  });

  it('timeouts on mutations are uncertain; merge state is confirmed with GET …/merge', async () => {
    const { gh, token } = await provider(
      {
        'PUT /repos/acme-sandbox/widgets/pulls/7/merge': () =>
          new Promise<Response>((_r, rej) =>
            setTimeout(() => rej(Object.assign(new Error('t'), { name: 'TimeoutError' })), 5),
          ),
        'GET /repos/acme-sandbox/widgets/pulls/7': () =>
          json({
            number: 7,
            id: 1,
            state: 'closed',
            merged: true,
            merge_commit_sha: SHA('c'),
            head: { sha: SHA('a'), ref: 'jinxed/task-x', repo: { id: 4242 } },
            base: { sha: SHA('b'), ref: 'main', repo: { id: 4242 } },
            user: { login: 'app[bot]' },
          }),
        'GET /repos/acme-sandbox/widgets/pulls/7/merge': () => new Response(null, { status: 204 }),
      },
      'merge',
    );
    await expect(
      gh.merge({ token }, REPO, 7, {
        expectedHeadSha: SHA('a'),
        method: 'merge',
        commitTitle: 't',
      }),
    ).rejects.toMatchObject({ code: 'TIMEOUT', uncertain: true });
    await expect(gh.getMergeStatus({ token }, REPO, 7)).resolves.toEqual({
      merged: true,
      mergeSha: SHA('c'),
      headSha: SHA('a'),
      state: 'merged',
    });
  });

  it('primary and secondary rate limits become RATE_LIMITED with a retry time', async () => {
    let headers: Record<string, string> = {
      'x-ratelimit-remaining': '0',
      'x-ratelimit-reset': '4102444800',
    };
    const { gh, token } = await provider({
      'GET /repos/acme-sandbox/widgets': () => json({ message: 'rate' }, 403, headers),
    });
    const e1 = await gh.getRepository({ token }, REPO).catch((e: unknown) => e);
    expect(e1).toMatchObject({ code: 'RATE_LIMITED' });
    expect((e1 as { retryAt: Date }).retryAt.toISOString()).toBe('2100-01-01T00:00:00.000Z');
    headers = { 'retry-after': '30' };
    await expect(gh.getRepository({ token }, REPO)).rejects.toMatchObject({ code: 'RATE_LIMITED' });
  });

  it('refuses a repository whose canonical id changed (rename / transfer / replacement)', async () => {
    const { gh, token } = await provider({
      'GET /repos/acme-sandbox/widgets': () =>
        json({
          id: 999,
          full_name: 'acme-sandbox/widgets',
          default_branch: 'main',
          visibility: 'private',
        }),
    });
    await expect(gh.getRepository({ token }, REPO)).rejects.toMatchObject({ code: 'NOT_FOUND' });
  });

  it('push uses the Git Data API with force:false; a non-fast-forward is STALE_PARENT', async () => {
    const { gh, token, calls } = await provider(
      {
        'GET /repos/acme-sandbox/widgets/git/ref/heads/jinxed/task-a': () =>
          json({ object: { sha: SHA('1') } }),
        [`GET /repos/acme-sandbox/widgets/git/commits/${SHA('1')}`]: () =>
          json({ tree: { sha: SHA('2') } }),
        'POST /repos/acme-sandbox/widgets/git/blobs': () => json({ sha: SHA('3') }, 201),
        'POST /repos/acme-sandbox/widgets/git/trees': () => json({ sha: SHA('4') }, 201),
        'POST /repos/acme-sandbox/widgets/git/commits': () => json({ sha: SHA('5') }, 201),
        'PATCH /repos/acme-sandbox/widgets/git/refs/heads/jinxed/task-a': () =>
          json({ message: 'not ff' }, 422),
      },
      'write',
    );
    await expect(
      gh.push({ token }, REPO, {
        branch: 'jinxed/task-a',
        parentSha: SHA('1'),
        createBranch: false,
        changes: [{ path: 'src/a.ts', contentBase64: 'YQ==' }],
        message: 'm',
        author: { name: 'a', email: 'a@x' },
      }),
    ).rejects.toMatchObject({ code: 'STALE_PARENT' });
    expect(calls.at(-1)!.body).toEqual({ sha: SHA('5'), force: false });
  });

  it('webhooks: X-Hub-Signature-256 over the raw body, constant-time compare, delivery id for dedup', () => {
    const secret = ['gh', 'hook', 'secret', 'dev', 'only'].join('-');
    const body = Buffer.from(
      JSON.stringify({
        action: 'opened',
        issue: { number: 3, title: 'x' },
        repository: { id: 4242 },
        installation: { id: 99 },
      }),
    );
    const sig = `sha256=${createHmac('sha256', secret).update(body).digest('hex')}`;
    const h = githubWebhookVerifier.headers({
      'x-github-delivery': '72d3162e-cc78-11e3-81ab-4c9367dc0958',
      'x-github-event': 'issues',
      'x-hub-signature-256': sig,
    })!;
    expect(githubWebhookVerifier.verify(body, h, (fn) => fn(secret))).toBe(true);
    expect(
      githubWebhookVerifier.verify(body, { ...h, signature: `sha256=${'0'.repeat(64)}` }, (fn) =>
        fn(secret),
      ),
    ).toBe(false);
    expect(
      githubWebhookVerifier.headers({ 'x-github-event': 'issues', 'x-hub-signature-256': sig }),
    ).toBeNull();
    expect(normalizeEvent('issues', JSON.parse(body.toString()))).toMatchObject({
      kind: 'issue',
      number: 3,
      providerRepoId: '4242',
      installationExternalId: '99',
    });
  });

  it('check runs and legacy statuses are both reported as checks', async () => {
    const { gh, token } = await provider({
      [`GET /repos/acme-sandbox/widgets/commits/${SHA('a')}/check-runs`]: () =>
        json({
          check_runs: [
            {
              id: 1,
              name: 'build',
              status: 'completed',
              conclusion: 'success',
              head_sha: SHA('a'),
            },
          ],
        }),
      [`GET /repos/acme-sandbox/widgets/commits/${SHA('a')}/status`]: () =>
        json({ statuses: [{ id: 2, context: 'lint', state: 'failure' }] }),
    });
    const checks = await gh.listChecks({ token }, REPO, SHA('a'));
    expect(checks.map((c) => [c.name, c.conclusion])).toEqual([
      ['build', 'success'],
      ['lint', 'failure'],
    ]);
  });

  it('review round 1: check listings are paginated (filter=latest) and carry their source', async () => {
    const run = (id: number) => ({
      id,
      name: `job-${id}`,
      status: 'completed',
      conclusion: 'success',
      head_sha: SHA('a'),
      app: { id: 15368 },
    });
    const { gh, token, calls } = await provider({
      [`GET /repos/acme-sandbox/widgets/commits/${SHA('a')}/check-runs`]: (c) => {
        const page = Number(new URL(`https://x${c.url}`).searchParams.get('page'));
        const ids = page === 1 ? Array.from({ length: 100 }, (_, i) => i + 1) : [101, 102];
        return json({ check_runs: ids.map(run) });
      },
      [`GET /repos/acme-sandbox/widgets/commits/${SHA('a')}/status`]: () =>
        json({ statuses: [{ id: 2, context: 'job-1', state: 'failure' }] }),
    });
    const checks = await gh.listChecks({ token }, REPO, SHA('a'));
    expect(checks).toHaveLength(103);
    // a same-name status is a separate source (the gate requires every source of a name to be green)
    expect(checks.filter((c) => c.name === 'job-1').map((c) => [c.source, c.conclusion])).toEqual([
      ['run:15368', 'success'],
      ['status', 'failure'],
    ]);
    const urls = calls.map((c) => c.url).filter((u) => u.includes('check-runs'));
    expect(urls).toEqual([
      `/repos/acme-sandbox/widgets/commits/${SHA('a')}/check-runs?filter=latest&per_page=100&page=1`,
      `/repos/acme-sandbox/widgets/commits/${SHA('a')}/check-runs?filter=latest&per_page=100&page=2`,
    ]);
  });

  it('review round 1: a listing longer than the page cap is refused (never silently truncated)', async () => {
    const { gh, token } = await provider({
      'GET /repos/acme-sandbox/widgets/pulls/7/reviews': () =>
        json(
          Array.from({ length: 100 }, (_, i) => ({
            id: i,
            user: { login: `u${i}` },
            state: 'COMMENTED',
            commit_id: SHA('b'),
          })),
        ),
    });
    await expect(gh.listReviews({ token }, REPO, 7)).rejects.toMatchObject({ code: 'VALIDATION' });
  });

  it("review round 1 M1: reviews carry the reviewer's repository permission (role_name; 404 → none)", async () => {
    const { gh, token } = await provider({
      'GET /repos/acme-sandbox/widgets/pulls/7/reviews': () =>
        json([
          { id: 1, user: { login: 'maint' }, state: 'APPROVED', commit_id: SHA('b') },
          { id: 2, user: { login: 'drive-by-stranger' }, state: 'APPROVED', commit_id: SHA('b') },
          { id: 3, user: { login: 'writer' }, state: 'APPROVED', commit_id: SHA('b') },
        ]),
      'GET /repos/acme-sandbox/widgets/collaborators/maint/permission': () =>
        json({ permission: 'write', role_name: 'maintain' }),
      'GET /repos/acme-sandbox/widgets/collaborators/writer/permission': () =>
        json({ permission: 'write', role_name: 'custom-role' }),
    });
    const reviews = await gh.listReviews({ token }, REPO, 7);
    expect(reviews.map((r) => [r.reviewer, r.reviewerPermission])).toEqual([
      ['maint', 'maintain'],
      ['drive-by-stranger', 'none'],
      ['writer', 'write'],
    ]);
  });

  it('review round 1 minor 3: revokeToken deletes the installation token at GitHub', async () => {
    const { gh, token, calls } = await provider({
      'DELETE /installation/token': () => new Response(null, { status: 204 }),
    });
    await gh.revokeToken(token);
    const del = calls.find((c) => c.method === 'DELETE');
    expect(del?.url).toBe('/installation/token');
    expect(del?.headers['authorization'] ?? del?.headers['Authorization']).toBe(
      `Bearer ${ghToken}`,
    );
    // locally unusable afterwards; a second revoke sends nothing
    expect(() => token.use('github', (v) => v)).toThrow();
    await gh.revokeToken(token);
    expect(calls.filter((c) => c.method === 'DELETE')).toHaveLength(1);
  });
});
