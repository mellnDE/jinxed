import { spawn, spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { chmod, mkdtemp, mkdir, rm, symlink, writeFile, link } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { parseAgentResult } from './agent';
import {
  ContainerSandbox,
  currentOwner,
  DEFAULT_SANDBOX_IMAGE,
  ownerLiveness,
  pidsOfUid,
  ProcessSandbox,
} from './sandbox-backends';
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
  const c = new ContainerSandbox({ group: 'unit' });
  c.bind('22222222-2222-4222-8222-222222222222');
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

describe('ContainerSandbox identity labels and workspace limits (review round 1, MINOR 7/8)', () => {
  const ws = { workspaceDir: '/srv/ws/1' };
  it('labels: worker id, unique random instance, owner process identity, group', () => {
    const a = new ContainerSandbox({ group: 'unit' });
    const b = new ContainerSandbox({ group: 'unit' });
    a.bind('33333333-3333-4333-8333-333333333333');
    const l = a.labels();
    expect(l['jinxed.sandbox.worker']).toBe('33333333-3333-4333-8333-333333333333');
    expect(l['jinxed.sandbox.instance']).toMatch(/^[0-9a-f]{32}$/);
    expect(l['jinxed.sandbox.instance']).not.toBe(b.labels()['jinxed.sandbox.instance']);
    expect(l['jinxed.sandbox.owner']).toBe(currentOwner());
    expect(l['jinxed.sandbox.group']).toBe('unit');
    const argv = a.argv(spec(), ws, 'jx-sbx-l');
    expect(argv).toContain(`jinxed.sandbox.instance=${a.instanceId}`);
    expect(() => a.bind('44444444-4444-4444-8444-444444444444')).toThrow(SandboxSpecError);
    expect(() => a.bind('not-a-uuid')).toThrow(SandboxSpecError);
  });
  it('refuses to run before it is bound to a worker id (unattributable containers)', async () => {
    await expect(new ContainerSandbox().run(spec(), ws)).rejects.toMatchObject({
      reason: 'SANDBOX_NOT_BOUND',
    });
  });
  it('every written file is bounded (--ulimit fsize)', () => {
    const s = new ContainerSandbox({ maxFileBytes: 1 << 20 });
    s.bind('33333333-3333-4333-8333-333333333333');
    const argv = s.argv(spec(), ws, 'jx-sbx-f');
    const i = argv.findIndex((x, j) => x === '--ulimit' && argv[j + 1] === 'fsize=1048576:1048576');
    expect(i).toBeGreaterThan(-1);
    expect(() => new ContainerSandbox({ maxFileBytes: 10 })).toThrow(SandboxSpecError);
  });
});

describe('worker process liveness (orphan reaping only for provably dead owners)', () => {
  it('own process is alive; an exited pid is dead; other boot / namespace / host / garbage is unknown', () => {
    const me = currentOwner()!;
    expect(me).toMatch(/^[0-9a-f-]{36}\.\d+\.\d+\.\d+\./);
    expect(ownerLiveness(me)).toBe('alive');
    const child = spawnSync(process.execPath, ['-e', 'process.stdout.write(String(process.pid))'], {
      encoding: 'utf8',
    });
    const parts = me.split('.');
    const deadPid = Number(child.stdout);
    expect(
      ownerLiveness([parts[0], parts[1], String(deadPid), '1', ...parts.slice(4)].join('.')),
    ).toBe('dead');
    // pid reused by a different process (start time differs) → dead
    expect(ownerLiveness([parts[0], parts[1], parts[2], '1', ...parts.slice(4)].join('.'))).toBe(
      'dead',
    );
    const otherBoot = ['00000000-0000-4000-8000-000000000000', ...parts.slice(1)].join('.');
    expect(ownerLiveness(otherBoot)).toBe('unknown');
    expect(ownerLiveness([parts[0], '1', String(deadPid), '1', ...parts.slice(4)].join('.'))).toBe(
      'unknown',
    );
    expect(ownerLiveness([...parts.slice(0, 4), 'other-host'].join('.'))).toBe('unknown');
    expect(ownerLiveness('unknown')).toBe('unknown');
  });
  it('an unreadable /proc/<pid>/stat (EACCES / hidepid, EPERM, EIO, garbage) is unknown, never dead (review round 2)', () => {
    const me = currentOwner()!;
    const fail = (code: string) => () => {
      throw Object.assign(new Error(code), { code });
    };
    for (const code of ['EACCES', 'EPERM', 'EIO', 'EMFILE']) {
      expect(ownerLiveness(me, fail(code)), code).toBe('unknown');
    }
    expect(ownerLiveness(me, () => 'garbage')).toBe('unknown');
    expect(ownerLiveness(me, fail('ENOENT'))).toBe('dead');
    expect(ownerLiveness(me, fail('ESRCH'))).toBe('dead');
    const parts = me.split('.');
    const stat = (start: string) => () =>
      `${parts[2]} (node (x) y) S ${Array.from({ length: 18 }, () => '0').join(' ')} ${start} 0 0`;
    expect(ownerLiveness(me, stat(parts[3]!))).toBe('alive');
    expect(ownerLiveness(me, stat('1'))).toBe('dead');
    expect(ownerLiveness('')).toBe('unknown');
  });
});

describe('ProcessSandbox argv', () => {
  it('new netns → setpriv (fresh per-run uid, no_new_privs) → prlimit (incl. nproc) → timeout → command', () => {
    if (!ProcessSandbox.available())
      throw new Error('process tier unavailable in this test environment');
    const p = new ProcessSandbox({ nodePath: '/usr/bin/node' });
    const a = p.argv(
      spec(),
      {
        workspaceDir: '/srv/ws/1',
        toolsDir: '/srv/tools',
      },
      612345,
    );
    expect(a.slice(0, 2)).toEqual(['--net', '--']);
    expect(a).toEqual(
      expect.arrayContaining([
        '--reuid=612345',
        '--regid=612345',
        '--clear-groups',
        '--no-new-privs',
        '--nproc=64',
      ]),
    );
    const uids = new Set(Array.from({ length: 8 }, () => p.pickUid()));
    expect(uids.size).toBeGreaterThan(1);
    for (const u of uids) expect(u >= 600_000 && u < 665_536).toBe(true);
    expect(() => new ProcessSandbox({ uidBase: 0 })).toThrow(SandboxSpecError);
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
  it('a FIFO in out/ is refused without blocking; a workspace dir swapped for a symlink is refused', async () => {
    const m = new WorkspaceManager(join(base, 'root3'));
    await m.init();
    const ws = await m.create('33333333-3333-4333-8333-333333333333');
    expect(spawnSync('mkfifo', [join(ws.dir, 'out', 'pipe')]).status).toBe(0);
    const r = await m.collectOutputs(ws, { maxFiles: 8, maxBytes: 100 });
    expect(r.rejected).toEqual([{ name: 'pipe', reason: 'NOT_A_REGULAR_FILE' }]);
    await rm(ws.dir, { recursive: true });
    await mkdir(join(base, 'elsewhere', 'out'), { recursive: true });
    await writeFile(join(base, 'elsewhere', 'out', 'x.txt'), 'outside');
    await symlink(join(base, 'elsewhere'), ws.dir);
    const r2 = await m.collectOutputs(ws, { maxFiles: 8, maxBytes: 100 });
    expect(r2.files).toEqual([]);
    expect(r2.rejected).toEqual([{ name: 'out', reason: 'OUTPUT_DIR_UNAVAILABLE' }]);
  });
  it('TOCTOU: out/ swapped for a symlink to a foreign directory DURING collection never leaks (fd-anchored walk)', async () => {
    const m = new WorkspaceManager(join(base, 'root4'));
    await m.init();
    const ws = await m.create('44444444-4444-4444-8444-444444444444');
    const out = join(ws.dir, 'out');
    for (let i = 0; i < 20; i++) await writeFile(join(out, `f${i}.txt`), 'fine');
    const foreign = join(base, 'foreign');
    await mkdir(foreign, { recursive: true });
    for (let i = 0; i < 20; i++) await writeFile(join(foreign, `f${i}.txt`), 'SECRET');
    // A separate process flips out/ <-> symlink(foreign) as fast as it can while the worker collects.
    const swapper = spawn(
      process.execPath,
      [
        '-e',
        `const fs=require('fs');const [o,f]=process.argv.slice(1);const real=o+'.real';
         for(;;){try{fs.renameSync(o,real);fs.symlinkSync(f,o);fs.unlinkSync(o);fs.renameSync(real,o);}catch{}}`,
        out,
        foreign,
      ],
      { stdio: 'ignore' },
    );
    try {
      let collectedSome = 0;
      for (let i = 0; i < 300; i++) {
        const r = await m.collectOutputs(ws, { maxFiles: 32, maxBytes: 100 });
        for (const f of r.files) expect(f.bytes.toString()).toBe('fine');
        collectedSome += r.files.length;
      }
      expect(collectedSome).toBeGreaterThan(0);
    } finally {
      swapper.kill('SIGKILL');
    }
  });
  it('an out/ directory replaced by a symlink is refused as a whole', async () => {
    const m = new WorkspaceManager(join(base, 'root2'));
    await m.init();
    const ws = await m.create('22222222-2222-4222-8222-222222222222');
    await rm(join(ws.dir, 'out'), { recursive: true });
    await symlink(base, join(ws.dir, 'out'));
    const r = await m.collectOutputs(ws, { maxFiles: 8, maxBytes: 100 });
    expect(r.files).toEqual([]);
    expect(r.rejected).toEqual([{ name: 'out', reason: 'SYMLINK_REFUSED' }]);
  });
});

const isRoot = process.platform === 'linux' && process.getuid?.() === 0;

describe('workspace size limit: per-attempt size-limited tmpfs (review round 1, MINOR 8)', () => {
  let base: string;
  beforeAll(async () => {
    base = await mkdtemp(join(tmpdir(), 'jinxed-ws-quota-'));
  });
  afterAll(async () => {
    await new WorkspaceManager(join(base, 'root')).init();
    await rm(base, { recursive: true, force: true });
  });
  it('writes beyond the quota fail (ENOSPC); the mount is nosuid,nodev,noexec and goes away on remove', async () => {
    if (!isRoot) throw new Error('this test environment runs as root on Linux');
    const m = new WorkspaceManager(join(base, 'root'), { quotaBytes: 1024 * 1024 });
    await m.init();
    const ws = await m.create('55555555-5555-4555-8555-555555555555');
    const mounts = () =>
      readFileSync('/proc/self/mountinfo', 'utf8')
        .split('\n')
        .filter((l) => l.split(' ')[4] === ws.dir);
    expect(mounts()).toHaveLength(1);
    expect(mounts()[0]).toMatch(/nosuid,nodev,noexec/);
    await expect(
      writeFile(join(ws.dir, 'out', 'big'), Buffer.alloc(2 * 1024 * 1024)),
    ).rejects.toMatchObject({
      code: 'ENOSPC',
    });
    await m.remove(ws);
    expect(mounts()).toHaveLength(0);
  });
  it('a stale mount of a crashed worker is unmounted by init()', async () => {
    const m = new WorkspaceManager(join(base, 'root'), { quotaBytes: 1024 * 1024 });
    const ws = await m.create('66666666-6666-4666-8666-666666666666');
    await new WorkspaceManager(join(base, 'root')).init();
    expect(readFileSync('/proc/self/mountinfo', 'utf8')).not.toContain(ws.dir);
  });
  it('rejects quotas below 1 MiB', () => {
    expect(() => new WorkspaceManager('/x', { quotaBytes: 10 })).toThrow();
  });
});

describe('ProcessSandbox: nothing of a run survives it (setsid escapees killed by uid) (review round 1, MINOR 9)', () => {
  it('a background child that escaped the process group with setsid is killed; per-run uid owns the workspace', async () => {
    if (!ProcessSandbox.available())
      throw new Error('process tier unavailable in this test environment');
    const base = await mkdtemp(join(tmpdir(), 'jinxed-ps-'));
    try {
      await chmod(base, 0o711);
      const tools = join(base, 'tools');
      await mkdir(tools, { mode: 0o755 });
      await writeFile(
        join(tools, 'escape.mjs'),
        `import { spawn } from 'node:child_process';
         const c = spawn('/usr/bin/setsid', ['/usr/bin/sleep', '300'], { detached: true, stdio: 'ignore' });
         c.unref();
         process.stdout.write(JSON.stringify({ uid: process.getuid(), child: c.pid }));`,
        { mode: 0o644 },
      );
      const m = new WorkspaceManager(join(base, 'ws'));
      await m.init();
      const ws = await m.create('77777777-7777-4777-8777-777777777777');
      let uid = -1;
      class Fixed extends ProcessSandbox {
        override pickUid(): number {
          uid = super.pickUid();
          return uid;
        }
      }
      const r = await new Fixed().run(
        spec({ argv: ['node', '/opt/jinxed/escape.mjs'], env: sandboxEnv() }),
        {
          workspaceDir: ws.dir,
          toolsDir: tools,
        },
      );
      expect(r.termination).toBe('exited');
      const out = JSON.parse(r.stdout) as { uid: number; child: number };
      expect(out.uid).toBe(uid);
      expect(uid).toBeGreaterThanOrEqual(600_000);
      expect(pidsOfUid(uid)).toEqual([]);
      await m.remove(ws);
    } finally {
      await rm(base, { recursive: true, force: true });
    }
  });
});
