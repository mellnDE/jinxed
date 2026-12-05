import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { inspect } from 'node:util';
import { describe, expect, it } from 'vitest';
import {
  blobSha,
  commitSha,
  FakeGitProvider,
  fakeWebhookVerifier,
  GitProviderError,
  isSafeBranchName,
  isSafeRepoPath,
  normalizeEvent,
  protectedPathHits,
  taskBranchName,
  treeSha,
  type KeyUse,
} from './index';

const KEY = ['fake', 'installation', 'key', 'dev-only'].join('-');
const HOOK = ['fake', 'webhook', 'secret', 'dev-only'].join('-');
const key: KeyUse = (fn) => fn(KEY);

function setup() {
  const p = new FakeGitProvider({ seed: 'unit', repoIdBase: 500_000 });
  p.addInstallation({
    externalId: '77',
    keyFingerprint: FakeGitProvider.fingerprint(KEY),
    webhookSecret: HOOK,
  });
  const repo = p.createRepository({
    installationId: '77',
    fullName: 'acme/widgets',
    files: { 'README.md': '# widgets\n', 'src/a.ts': 'export const a = 1;\n' },
  });
  p.setProtection(repo.providerRepoId, 'main', { requiredChecks: ['ci'], requiredApprovals: 1 });
  return { p, repo };
}

const token = (
  p: FakeGitProvider,
  repo: { providerRepoId: string; fullName: string },
  perm: 'read' | 'write' | 'merge',
) => p.mintToken({ installationId: '77', repositories: [repo], permission: perm }, key);

const b64 = (s: string) => Buffer.from(s).toString('base64');

describe('git object ids (fake provider = real git format)', () => {
  it('matches well-known git ids', () => {
    expect(blobSha(Buffer.from('hello\n'))).toBe('ce013625030ba8dba906f756967f9e9ca394464a');
    expect(treeSha(new Map())).toBe('4b825dc642cb6eb9a060e54bf8d69288fbee4904');
  });

  it('matches `git` for a nested tree and a commit', () => {
    const dir = mkdtempSync(join(tmpdir(), 'jx-git-'));
    try {
      const run = (...args: string[]) =>
        execFileSync('git', args, {
          cwd: dir,
          env: {
            ...process.env,
            GIT_AUTHOR_DATE: '1767225600 +0000',
            GIT_COMMITTER_DATE: '1767225600 +0000',
            GIT_CONFIG_GLOBAL: '/dev/null',
            GIT_CONFIG_SYSTEM: '/dev/null',
          },
        })
          .toString()
          .trim();
      run('init', '-q');
      mkdirSync(join(dir, 'src', 'deep'), { recursive: true });
      writeFileSync(join(dir, 'README.md'), '# x\n');
      writeFileSync(join(dir, 'src', 'a.ts'), 'a\n');
      writeFileSync(join(dir, 'src', 'deep', 'b.ts'), 'b\n');
      writeFileSync(join(dir, 'src-x'), 'sort order\n');
      run('add', '.');
      run('-c', 'user.name=t', '-c', 'user.email=t@x', 'commit', '-q', '-m', 'msg');
      const files = new Map(
        [
          ['README.md', '# x\n'],
          ['src/a.ts', 'a\n'],
          ['src/deep/b.ts', 'b\n'],
          ['src-x', 'sort order\n'],
        ].map(([p, c]) => [p!, { sha: blobSha(Buffer.from(c!)), mode: '100644' }]),
      );
      const tree = treeSha(files);
      expect(tree).toBe(run('rev-parse', 'HEAD^{tree}'));
      expect(
        commitSha({
          tree,
          parents: [],
          author: { name: 't', email: 't@x' },
          time: 1767225600,
          message: 'msg',
        }),
      ).toBe(run('rev-parse', 'HEAD'));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('paths and branch names', () => {
  it.each([
    ['../etc/passwd', false],
    ['a/../b', false],
    ['/abs', false],
    ['a//b', false],
    ['.git/config', false],
    ['x/.GIT/hooks/pre-commit', false],
    ['a\\b', false],
    ['ok\u0000', false],
    ['src/ok.ts', true],
    ['.github/workflows/ci.yml', true],
  ])('isSafeRepoPath(%j) = %s', (p, ok) => expect(isSafeRepoPath(p)).toBe(ok));

  it('branch names', () => {
    expect(isSafeBranchName(taskBranchName('0A6e3f55-0000-4000-8000-000000000001'))).toBe(true);
    for (const b of ['main..x', '-x', 'a/.b', 'x.lock', 'HEAD', 'a b', 'a@{1}', '/x'])
      expect(isSafeBranchName(b)).toBe(false);
  });

  it('protected path patterns (case-insensitive, directories protect their contents)', () => {
    const pats = ['.github/workflows/**', 'policies', '*.pem', '**/CODEOWNERS'];
    expect(protectedPathHits(['src/a.ts'], pats)).toEqual([]);
    expect(protectedPathHits(['.github/workflows/ci.yml'], pats)).toEqual(['.github/workflows/**']);
    expect(protectedPathHits(['policies/p.json'], pats)).toEqual(['policies']);
    expect(protectedPathHits(['key.PEM', 'docs/codeowners'], pats)).toEqual([
      '**/CODEOWNERS',
      '*.pem',
    ]);
    expect(protectedPathHits(['dir/key.pem'], pats)).toEqual([]); // `*` never crosses '/'
  });
});

describe('FakeGitProvider', () => {
  it('mints only scoped tokens with the installation key; the token value never serializes', async () => {
    const { p, repo } = setup();
    await expect(
      p.mintToken({ installationId: '77', repositories: [repo], permission: 'read' }, (fn) =>
        fn('wrong-key-dev-only'),
      ),
    ).rejects.toMatchObject({ code: 'UNAUTHORIZED' });
    const t = await token(p, repo, 'read');
    expect(JSON.stringify(t)).not.toMatch(/fake-unit-/);
    expect(inspect(t)).toContain('[REDACTED]');
    // a read token cannot write
    await expect(
      p.createIssue({ token: t }, repo, { title: 'x', body: 'y' }),
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
    // a write token cannot merge
    const w = await token(p, repo, 'write');
    await expect(
      p.merge({ token: w }, repo, 1, {
        expectedHeadSha: 'a'.repeat(40),
        method: 'merge',
        commitTitle: 't',
      }),
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
    // revoking the installation kills every token
    p.revokeInstallation('77');
    await expect(p.getRepository({ token: t }, repo)).rejects.toMatchObject({
      code: 'UNAUTHORIZED',
    });
  });

  it('push never forces; protected branches refuse direct pushes', async () => {
    const { p, repo } = setup();
    const w = await token(p, repo, 'write');
    const branch = taskBranchName('11111111-1111-4111-8111-111111111111');
    const c1 = await p.push({ token: w }, repo, {
      branch,
      parentSha: repo.headSha,
      createBranch: true,
      changes: [{ path: 'src/a.ts', contentBase64: b64('export const a = 2;\n') }],
      message: 'change',
      author: { name: 'agent', email: 'agent@jinxed.invalid' },
    });
    // stale parent (another commit landed) → refused, never forced
    await expect(
      p.push({ token: w }, repo, {
        branch,
        parentSha: repo.headSha,
        createBranch: false,
        changes: [],
        message: 'x',
        author: { name: 'a', email: 'a@x' },
      }),
    ).rejects.toMatchObject({ code: 'STALE_PARENT' });
    await expect(
      p.push({ token: w }, repo, {
        branch: 'main',
        parentSha: repo.headSha,
        createBranch: false,
        changes: [],
        message: 'x',
        author: { name: 'a', email: 'a@x' },
      }),
    ).rejects.toMatchObject({ code: 'PROTECTED_BRANCH' });
    await expect(
      p.push({ token: w }, repo, {
        branch,
        parentSha: c1.sha,
        createBranch: false,
        changes: [{ path: '../escape', contentBase64: b64('x') }],
        message: 'x',
        author: { name: 'a', email: 'a@x' },
      }),
    ).rejects.toMatchObject({ code: 'VALIDATION' });
    const r = await p.readTree({ token: w }, repo, c1.sha, { maxFiles: 10, maxBytes: 10_000 });
    expect(r.files.map((f) => f.path)).toEqual(['README.md', 'src/a.ts']);
    const cmp = await p.compare({ token: w }, repo, repo.headSha, c1.sha);
    expect(cmp).toMatchObject({ changedPaths: ['src/a.ts'], aheadBy: 1, behindBy: 0 });
  });

  it('merge: expected head, checks and approvals at the head SHA, conflicts; uncertain timeouts', async () => {
    const { p, repo } = setup();
    const w = await token(p, repo, 'write');
    const m = await token(p, repo, 'merge');
    const branch = taskBranchName('22222222-2222-4222-8222-222222222222');
    const c1 = await p.push({ token: w }, repo, {
      branch,
      parentSha: repo.headSha,
      createBranch: true,
      changes: [{ path: 'src/b.ts', contentBase64: b64('b\n') }],
      message: 'b',
      author: { name: 'a', email: 'a@x' },
    });
    const pr = await p.createPull({ token: w }, repo, {
      title: 't',
      body: 'b',
      head: branch,
      base: 'main',
    });
    expect(pr).toMatchObject({ state: 'open', headSha: c1.sha, mergeable: true });
    const merge = (sha: string) =>
      p.merge({ token: m }, repo, pr.number, {
        expectedHeadSha: sha,
        method: 'merge',
        commitTitle: 'm',
      });
    await expect(merge('f'.repeat(40))).rejects.toMatchObject({ code: 'HEAD_MOVED' });
    await expect(merge(c1.sha)).rejects.toMatchObject({ code: 'NOT_MERGEABLE' }); // no CI, no approval
    p.setCollaborator(repo.providerRepoId, 'human-reviewer', 'write');
    p.simulateCheck(repo.providerRepoId, c1.sha, 'ci', 'success');
    p.simulateReview(repo.providerRepoId, pr.number, 'human-reviewer', 'APPROVED');
    // a new commit moves the head: old check and approval no longer count
    const c2 = p.simulatePush(repo.providerRepoId, branch, { 'src/b.ts': 'b2\n' });
    await expect(merge(c1.sha)).rejects.toMatchObject({ code: 'HEAD_MOVED' });
    await expect(merge(c2)).rejects.toMatchObject({ code: 'NOT_MERGEABLE' });
    p.simulateCheck(repo.providerRepoId, c2, 'ci', 'success');
    // review round 1 M1: an approval without write access does not satisfy the protection
    p.simulateReview(repo.providerRepoId, pr.number, 'drive-by-stranger', 'APPROVED');
    await expect(merge(c2)).rejects.toMatchObject({ code: 'NOT_MERGEABLE' });
    p.simulateReview(repo.providerRepoId, pr.number, 'human-reviewer', 'APPROVED');
    // timeout AFTER the provider accepted: uncertain → read back, never merge again blindly
    p.injectFault('merge', 'timeout-after');
    const err = await merge(c2).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(GitProviderError);
    expect(err).toMatchObject({ code: 'TIMEOUT', uncertain: true });
    const st = await p.getMergeStatus({ token: m }, repo, pr.number);
    expect(st).toMatchObject({ merged: true, headSha: c2, state: 'merged' });
    expect(p.calls.get('merge')).toBe(6);
  });

  it('conflicting base changes make the PR unmergeable', async () => {
    const { p, repo } = setup();
    const w = await token(p, repo, 'write');
    const branch = taskBranchName('33333333-3333-4333-8333-333333333333');
    await p.push({ token: w }, repo, {
      branch,
      parentSha: repo.headSha,
      createBranch: true,
      changes: [{ path: 'README.md', contentBase64: b64('ours\n') }],
      message: 'x',
      author: { name: 'a', email: 'a@x' },
    });
    const pr = await p.createPull({ token: w }, repo, {
      title: 't',
      body: '',
      head: branch,
      base: 'main',
    });
    p.simulatePush(repo.providerRepoId, 'main', { 'README.md': 'theirs\n' });
    expect((await p.getPull({ token: w }, repo, pr.number))?.mergeable).toBe(false);
  });

  it('webhook deliveries are signed over timestamp + body and verify; tampering fails', async () => {
    const { p, repo } = setup();
    const issue = p.simulateIssue(repo.providerRepoId, { title: 'bug', body: 'it breaks' });
    const d = p.deliveries.at(-1)!;
    const h = fakeWebhookVerifier.headers(d.headers)!;
    expect(h).toMatchObject({ deliveryId: d.deliveryId, event: 'issues' });
    expect(fakeWebhookVerifier.verify(d.body, h, (fn) => fn(HOOK))).toBe(true);
    expect(fakeWebhookVerifier.verify(Buffer.from(`${d.body} `), h, (fn) => fn(HOOK))).toBe(false);
    expect(fakeWebhookVerifier.verify(d.body, h, (fn) => fn('other-secret-dev-only'))).toBe(false);
    const ev = normalizeEvent(h.event, JSON.parse(d.body.toString()));
    expect(ev).toMatchObject({
      kind: 'issue',
      number: issue.number,
      providerRepoId: repo.providerRepoId,
      installationExternalId: '77',
    });
    // the payload carries no title/body: the receiver re-reads them from the provider
    expect(d.body.toString()).not.toContain('it breaks');
  });

  it('is deterministic for the same seed and inputs', () => {
    const shas = [0, 1].map(() => setup().repo.headSha);
    expect(shas[0]).toBe(shas[1]);
  });
});
