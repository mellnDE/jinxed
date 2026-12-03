import { mkdtemp, mkdir, rm, symlink, writeFile, link } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { parseAgentResult } from './agent';
import { ContainerSandbox, DEFAULT_SANDBOX_IMAGE, ProcessSandbox } from './sandbox-backends';
import { SandboxSpecError, type SandboxSpec } from './sandbox';
import { sandboxEnv, WorkspaceManager } from './workspace';

const spec = (over: Partial<SandboxSpec> = {}): SandboxSpec => ({
  argv: ['node', '/opt/jinxed/x.mjs', 'a b; rm -rf /'],
  cwd: '',
  env: sandboxEnv({ JINXED_AGENT_SCENARIO: 'success' }),
  network: { mode: 'none' },
  limits: { wallMs: 5000, cpuMs: 3000, memoryMb: 128, outputBytes: 1024 },
  ...over,
});

describe('ContainerSandbox argv (hardening flags; argv only, no shell)', () => {
  const c = new ContainerSandbox({ hostLabel: 'unit' });
  const a = c.argv(spec(), { workspaceDir: '/srv/ws/1', toolsDir: '/srv/tools' }, 'jx-sbx-test');
  it.each([
    ['--network', 'none'],
    ['--user', '65534:65534'],
    ['--cap-drop', 'ALL'],
    ['--security-opt', 'no-new-privileges'],
    ['--pids-limit', '64'],
    ['--memory', '128m'],
    ['--memory-swap', '128m'],
    ['--pull', 'never'],
    ['--ulimit', 'cpu=3:3'],
    ['--ipc', 'none'],
  ])('%s %s', (flag, value) => {
    const i = a.findIndex((x, j) => x === flag && a[j + 1] === value);
    expect(i).toBeGreaterThan(-1);
  });
  it('read-only root, init, pinned image, ro tools mount, in-container kill timer, untouched argv', () => {
    expect(a).toContain('--read-only');
    expect(a).toContain('--init');
    expect(a).toContain(`type=bind,src=/srv/tools,dst=/opt/jinxed,readonly`);
    const img = a.indexOf(DEFAULT_SANDBOX_IMAGE);
    expect(a.slice(img + 1)).toEqual([
      '-s',
      'KILL',
      '6',
      'node',
      '/opt/jinxed/x.mjs',
      'a b; rm -rf /',
    ]);
    expect(a[img - 1]).toBe('timeout');
  });
  it('refuses unpinned images, egress specs and missing workspaces (fail closed)', async () => {
    expect(() => new ContainerSandbox({ image: 'node:22' })).toThrow(SandboxSpecError);
    await expect(
      c.run(spec({ network: { mode: 'egress', policy: {} as never } }), {
        workspaceDir: '/srv/ws/1',
      }),
    ).rejects.toMatchObject({ reason: 'SANDBOX_EGRESS_UNSUPPORTED' });
    await expect(c.run(spec())).rejects.toMatchObject({ reason: 'WORKSPACE_REQUIRED' });
    await expect(
      c.run(spec({ argv: ['sh', '-c', 'id'] }), { workspaceDir: '/srv/ws' }),
    ).rejects.toMatchObject({
      reason: 'SHELL_INTERPOLATION',
    });
  });
});

describe('ProcessSandbox argv', () => {
  it('new netns → setpriv (uid 65534, no_new_privs) → prlimit → timeout → command (virtual paths mapped)', () => {
    if (!ProcessSandbox.available())
      throw new Error('process tier unavailable in this test environment');
    const a = new ProcessSandbox({ nodePath: '/usr/bin/node' }).argv(spec(), {
      workspaceDir: '/srv/ws/1',
      toolsDir: '/srv/tools',
    });
    expect(a.slice(0, 2)).toEqual(['--net', '--']);
    expect(a).toEqual(
      expect.arrayContaining([
        '--reuid=65534',
        '--regid=65534',
        '--clear-groups',
        '--no-new-privs',
      ]),
    );
    expect(a).toEqual(expect.arrayContaining(['--cpu=3', '--core=0', '--signal=KILL']));
    expect(a.slice(-3)).toEqual(['/usr/bin/node', '/srv/tools/x.mjs', 'a b; rm -rf /']);
  });
});

describe('sandboxEnv', () => {
  it('only the fixed base plus JINXED_AGENT_* extras', () => {
    expect(Object.keys(sandboxEnv()).sort()).toEqual(['HOME', 'LANG', 'NODE_ENV', 'PATH', 'TZ']);
    expect(() => sandboxEnv({ DATABASE_URL: 'x' })).toThrow();
  });
});

describe('parseAgentResult (untrusted result.json)', () => {
  const b = (v: unknown) => Buffer.from(typeof v === 'string' ? v : JSON.stringify(v));
  it('accepts exactly {summary, criteria[n]}', () => {
    expect(parseAgentResult(b({ summary: 's', criteria: [true, false] }), 2)).toEqual({
      summary: 's',
      criteria: [true, false],
    });
  });
  it.each([
    ['not json', '{'],
    ['extra field', { summary: 's', criteria: [true], state: 'COMPLETED' }],
    ['wrong count', { summary: 's', criteria: [true, true] }],
    ['non-boolean', { summary: 's', criteria: ['yes'] }],
    ['array', [1]],
  ])('rejects %s', (_n, v) => {
    expect(parseAgentResult(b(v), 1)).toBeNull();
  });
});

describe('WorkspaceManager.collectOutputs (real filesystem)', () => {
  let base: string;
  beforeAll(async () => {
    base = await mkdtemp(join(tmpdir(), 'jinxed-ws-unit-'));
  });
  afterAll(async () => {
    await rm(base, { recursive: true, force: true });
  });
  it('reads regular files only; refuses symlinks, hardlinks, directories, bad names, oversize', async () => {
    const m = new WorkspaceManager(join(base, 'root'));
    await m.init();
    const ws = await m.create('11111111-1111-4111-8111-111111111111');
    const out = join(ws.dir, 'out');
    await writeFile(join(base, 'secret'), 'outside');
    await writeFile(join(out, 'ok.txt'), 'fine');
    await writeFile(join(out, 'big.txt'), 'x'.repeat(200));
    await symlink(join(base, 'secret'), join(out, 'leak.txt'));
    await writeFile(join(ws.dir, 'task.json'), '{}');
    await link(join(ws.dir, 'task.json'), join(out, 'hard.json'));
    await mkdir(join(out, 'sub'));
    await writeFile(join(out, '.hidden'), 'h');
    const r = await m.collectOutputs(ws, { maxFiles: 8, maxBytes: 100 });
    expect(r.files.map((f) => f.name)).toEqual(['ok.txt']);
    expect(r.rejected).toEqual(
      expect.arrayContaining([
        { name: 'leak.txt', reason: 'SYMLINK_REFUSED' },
        { name: 'hard.json', reason: 'NOT_A_REGULAR_FILE' },
        { name: 'sub', reason: 'NOT_A_REGULAR_FILE' },
        { name: 'big.txt', reason: 'TOO_LARGE' },
        { name: '.hidden', reason: 'INVALID_NAME' },
      ]),
    );
  });
  it('an out/ directory replaced by a symlink is refused as a whole', async () => {
    const m = new WorkspaceManager(join(base, 'root2'));
    await m.init();
    const ws = await m.create('22222222-2222-4222-8222-222222222222');
    await rm(join(ws.dir, 'out'), { recursive: true });
    await symlink(base, join(ws.dir, 'out'));
    const r = await m.collectOutputs(ws, { maxFiles: 8, maxBytes: 100 });
    expect(r.files).toEqual([]);
    expect(r.rejected[0]!.name).toBe('out');
  });
});
