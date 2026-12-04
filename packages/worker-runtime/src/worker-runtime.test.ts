import { link, mkdtemp, mkdir, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Type } from '@sinclair/typebox';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { EgressDenied, EgressPolicy, isBlockedAddress, type Resolver } from './egress';
import type { PathGuardError } from './path-guard';
import {
  openDirInRoot,
  openInRoot,
  resolveInRoot,
  validateRelativePath,
  writeFileInRoot,
} from './path-guard';
import {
  RecordingSandbox,
  SandboxSpecError,
  validateSandboxSpec,
  type SandboxSpec,
} from './sandbox';
import { ToolGateway, type ToolAuditRecord, type ToolManifest } from './tool-gateway';

const reasonOf = async (p: Promise<unknown>) => {
  try {
    await p;
    return 'NO_ERROR';
  } catch (e) {
    return (e as PathGuardError | EgressDenied).reason ?? (e as Error).message;
  }
};

describe('path guard (real filesystem)', () => {
  let base: string;
  let root: string;
  beforeAll(async () => {
    base = await mkdtemp(join(tmpdir(), 'jinxed-pathguard-'));
    root = join(base, 'root');
    await mkdir(join(root, 'src'), { recursive: true });
    await writeFile(join(root, 'src', 'a.txt'), 'inside');
    await writeFile(join(base, 'secret.txt'), 'outside');
    await symlink(join(base, 'secret.txt'), join(root, 'leak'));
    await symlink(base, join(root, 'up'));
    await symlink('/etc', join(root, 'etc'));
    await symlink(join(root, 'src', 'a.txt'), join(root, 'ok-link'));
    await symlink(join(base, 'missing'), join(root, 'dangling'));
  });
  afterAll(async () => {
    await rm(base, { recursive: true, force: true });
  });

  it.each([
    ['../secret.txt', 'TRAVERSAL'],
    ['src/../../secret.txt', 'TRAVERSAL'],
    ['/etc/passwd', 'ABSOLUTE'],
    ['C:\\Windows\\win.ini', 'BACKSLASH'],
    ['C:/Windows/win.ini', 'WINDOWS_DRIVE'],
    ['c:secret', 'WINDOWS_DRIVE'],
    ['\\\\server\\share\\x', 'BACKSLASH'],
    ['//server/share/x', 'ABSOLUTE'],
    ['src/a.txt\u0000.png', 'NUL_BYTE'],
    ['~/.ssh/id_rsa', 'HOME_EXPANSION'],
    ['', 'EMPTY'],
  ])('rejects %j (%s)', async (p, reason) => {
    expect(await reasonOf(resolveInRoot(root, p))).toBe(reason);
  });

  it('rejects symlinks escaping the root, directly or through a parent directory', async () => {
    expect(await reasonOf(resolveInRoot(root, 'leak'))).toBe('SYMLINK_ESCAPE');
    expect(await reasonOf(resolveInRoot(root, 'up/secret.txt'))).toBe('SYMLINK_ESCAPE');
    expect(await reasonOf(resolveInRoot(root, 'etc/passwd'))).toBe('SYMLINK_ESCAPE');
    expect(await reasonOf(resolveInRoot(root, 'dangling'))).toBe('DANGLING_SYMLINK');
    expect(await reasonOf(openInRoot(root, 'leak'))).toBe('SYMLINK_ESCAPE');
  });

  it('allows normal paths, in-root symlinks and not-yet-existing files inside the root', async () => {
    const real = await resolveInRoot(root, 'src/a.txt');
    expect(real.endsWith(join('root', 'src', 'a.txt'))).toBe(true);
    expect(await resolveInRoot(root, 'ok-link')).toBe(real);
    expect(
      (await resolveInRoot(root, 'src/new/file.txt')).endsWith(join('src', 'new', 'file.txt')),
    ).toBe(true);
    // percent-encoding is NOT decoded: it is a literal (harmless) name inside the root
    expect((await resolveInRoot(root, '%2e%2e/x')).includes(join('root', '%2e%2e'))).toBe(true);
    expect(validateRelativePath('./src//a.txt')).toBe('src/a.txt');
    const fh = await openInRoot(root, 'src/a.txt');
    expect((await fh.readFile()).toString()).toBe('inside');
    await fh.close();
    // in-root symlinks are resolved to their real in-root target first; O_NOFOLLOW guards that resolved path
    expect(await reasonOf(openInRoot(root, 'ok-link'))).toBe('NO_ERROR');
  });
});

describe('symlink-safe runtime writes into agent-writable trees (WP-06 round 1, MAJOR 2)', () => {
  let base: string;
  let ws: string;
  let outsideFile: string;
  let outsideDir: string;
  beforeAll(async () => {
    base = await mkdtemp(join(tmpdir(), 'jinxed-safewrite-'));
    ws = join(base, 'ws');
    outsideDir = join(base, 'outside');
    outsideFile = join(base, 'outside.txt');
    await mkdir(ws);
    await mkdir(outsideDir);
    await writeFile(outsideFile, 'ORIGINAL');
  });
  afterAll(async () => {
    await rm(base, { recursive: true, force: true });
  });

  it('writes a regular file (creating parents with mkdirs) and replaces an existing regular file', async () => {
    await writeFileInRoot(ws, 'out/a.txt', 'one', { mkdirs: true });
    expect(await readFile(join(ws, 'out', 'a.txt'), 'utf8')).toBe('one');
    await writeFileInRoot(ws, 'out/a.txt', 'two');
    expect(await readFile(join(ws, 'out', 'a.txt'), 'utf8')).toBe('two');
    // no temp file is left behind
    expect((await readdir(join(ws, 'out'))).filter((n) => n.includes('jinxed-write'))).toEqual([]);
  });

  it('a symlink at the target file is refused, never followed (the outside file is untouched)', async () => {
    await symlink(outsideFile, join(ws, 'task.json'));
    expect(await reasonOf(writeFileInRoot(ws, 'task.json', 'ATTACK'))).toBe('SYMLINK_REFUSED');
    expect(await readFile(outsideFile, 'utf8')).toBe('ORIGINAL');
    // a dangling link too
    await symlink(join(base, 'nowhere.txt'), join(ws, 'dangling.txt'));
    expect(await reasonOf(writeFileInRoot(ws, 'dangling.txt', 'x'))).toBe('SYMLINK_REFUSED');
    expect(await readdir(base)).not.toContain('nowhere.txt');
  });

  it('a symlinked parent directory (in or out of the root) is refused at any depth, also with mkdirs', async () => {
    await symlink(outsideDir, join(ws, 'linkdir'));
    expect(await reasonOf(writeFileInRoot(ws, 'linkdir/x.txt', 'ATTACK', { mkdirs: true }))).toBe(
      'SYMLINK_REFUSED',
    );
    await mkdir(join(ws, 'real'));
    await symlink(join(ws, 'real'), join(ws, 'inroot'));
    expect(await reasonOf(writeFileInRoot(ws, 'inroot/x.txt', 'x'))).toBe('SYMLINK_REFUSED');
    expect(await readdir(outsideDir)).toEqual([]);
    // the root itself being a symlink is refused as well
    await symlink(ws, join(base, 'ws-link'));
    expect(await reasonOf(writeFileInRoot(join(base, 'ws-link'), 'y.txt', 'x'))).toBe(
      'SYMLINK_REFUSED',
    );
    expect(await reasonOf(openDirInRoot(ws, 'linkdir'))).toBe('SYMLINK_REFUSED');
  });

  it('a hard link at the target is replaced, not written through; FIFOs and directories are refused', async () => {
    const victim = join(base, 'victim.txt');
    await writeFile(victim, 'ORIGINAL');
    await link(victim, join(ws, 'hard.txt'));
    await writeFileInRoot(ws, 'hard.txt', 'NEW');
    expect(await readFile(victim, 'utf8')).toBe('ORIGINAL');
    expect(await readFile(join(ws, 'hard.txt'), 'utf8')).toBe('NEW');
    execFileSync('mkfifo', [join(ws, 'fifo')]);
    expect(await reasonOf(writeFileInRoot(ws, 'fifo', 'x'))).toBe('NOT_A_REGULAR_FILE');
    await mkdir(join(ws, 'adir'));
    expect(await reasonOf(writeFileInRoot(ws, 'adir', 'x'))).toBe('NOT_A_REGULAR_FILE');
    expect(await reasonOf(writeFileInRoot(ws, '../escape.txt', 'x'))).toBe('TRAVERSAL');
  });
});

describe('egress policy', () => {
  const policy = new EgressPolicy([
    { host: 'api.example.com' },
    { host: 'git.example.org', ports: [443, 8443] },
  ]);

  it.each([
    '127.0.0.1',
    '10.1.2.3',
    '172.16.0.1',
    '192.168.1.1',
    '169.254.169.254',
    '100.64.0.1',
    '0.0.0.0',
    '224.0.0.1',
    '255.255.255.255',
    '::1',
    '::',
    'fd00::1',
    'fc00::1',
    'fe80::1',
    '::ffff:127.0.0.1',
    '::ffff:8.8.8.8',
    '::ffff:7f00:1',
    '64:ff9b::808:808',
    '2002:7f00:1::',
    'ff02::1',
    'not-an-ip',
    // review WP-03 #7: IPv4-translated, NAT64 with embedded private v4, discard, documentation, special-purpose
    '::ffff:0:a00:1',
    '::ffff:0:7f00:1',
    '::ffff:0:0:808:808',
    '64:ff9b::a00:1',
    '64:ff9b::7f00:1',
    '64:ff9b::c0a8:101',
    '64:ff9b:1::a00:1',
    '100::',
    '100::1',
    '100::ffff:ffff:ffff:ffff',
    '2001:db8::1',
    '2001:db8:ffff::1',
    '2001::1',
    '2001:10::1',
    '2001:20::1',
    '2001:1ff::1',
    '3fff::1',
    '5f00::1',
    '4000::1',
    'fec0::1',
    '192.31.196.1',
    '192.52.193.1',
    '192.175.48.1',
    '198.18.0.1',
  ])('blocks %s', (ip) => {
    expect(isBlockedAddress(ip)).toBe(true);
  });
  it.each([
    '8.8.8.8',
    '1.1.1.1',
    '2606:4700:4700::1111',
    '2a00:1450:4001:81c::200e',
    '2001:4860:4860::8888',
  ])('allows public %s', (ip) => {
    expect(isBlockedAddress(ip)).toBe(false);
  });

  it.each([
    ['https://evil.example.net/x', 'HOST_NOT_ALLOWLISTED'],
    ['http://api.example.com/', 'SCHEME_NOT_ALLOWED'],
    ['https://user:pw@api.example.com/', 'CREDENTIALS_IN_URL'],
    ['https://api.example.com:8443/', 'PORT_NOT_ALLOWED'],
    ['https://169.254.169.254/latest/meta-data/', 'BLOCKED_ADDRESS'],
    ['https://2130706433/', 'BLOCKED_ADDRESS'], // decimal 127.0.0.1
    ['https://0177.0.0.1/', 'BLOCKED_ADDRESS'], // octal
    ['https://0x7f.1/', 'BLOCKED_ADDRESS'], // hex + short form
    ['https://127.1/', 'BLOCKED_ADDRESS'],
    ['https://[::1]/', 'BLOCKED_ADDRESS'],
    ['https://[::ffff:169.254.169.254]/', 'BLOCKED_ADDRESS'],
    ['https://[fd00::1]/', 'BLOCKED_ADDRESS'],
    ['https://0.0.0.0/', 'BLOCKED_ADDRESS'],
    ['file:///etc/passwd', 'SCHEME_NOT_ALLOWED'],
    ['gopher://api.example.com/', 'SCHEME_NOT_ALLOWED'],
    ['not a url', 'INVALID_URL'],
  ])('denies %s (%s)', (url, reason) => {
    expect(() => policy.checkUrl(url)).toThrow(expect.objectContaining({ reason }));
  });

  it('accepts an allowlisted host on an allowed port (trailing dot / case normalized)', () => {
    expect(policy.checkUrl('https://API.example.com./v1')).toEqual({
      host: 'api.example.com',
      port: 443,
    });
    expect(policy.checkUrl('https://git.example.org:8443/')).toEqual({
      host: 'git.example.org',
      port: 8443,
    });
  });

  it('denies when ANY resolved address is private (mixed answers)', async () => {
    const r: Resolver = async () => [
      { address: '93.184.216.34', family: 4 },
      { address: '10.0.0.5', family: 4 },
    ];
    expect(await reasonOf(policy.resolveChecked('api.example.com', r))).toBe('BLOCKED_ADDRESS');
    expect(await reasonOf(policy.resolveChecked('evil.example.net', r))).toBe(
      'HOST_NOT_ALLOWLISTED',
    );
  });

  it('DNS rebinding: the connect-time lookup re-resolves and blocks a later private answer', async () => {
    let calls = 0;
    const rebinding: Resolver = async () =>
      ++calls === 1
        ? [{ address: '93.184.216.34', family: 4 }]
        : [{ address: '169.254.169.254', family: 4 }];
    // pre-flight check sees a public address ...
    await expect(policy.resolveChecked('api.example.com', rebinding)).resolves.toHaveLength(1);
    // ... but the socket's lookup at connect time gets the rebinding answer and fails
    const lookup = policy.guardedLookup(rebinding);
    const err = await new Promise<Error | null>((res) =>
      lookup('api.example.com', {}, (e) => res(e)),
    );
    expect(err).toBeInstanceOf(EgressDenied);
    expect((err as EgressDenied).reason).toBe('BLOCKED_ADDRESS');
    expect(calls).toBe(2);
  });

  it('the guarded lookup returns pinned public addresses for an allowlisted host', async () => {
    const pub: Resolver = async () => [{ address: '93.184.216.34', family: 4 }];
    const lookup = policy.guardedLookup(pub);
    const out = await new Promise<unknown>((res) =>
      lookup('api.example.com', { all: true }, (e, a) => res(e ?? a)),
    );
    expect(out).toEqual([{ address: '93.184.216.34', family: 4 }]);
  });
});

describe('tool gateway', () => {
  const manifest: ToolManifest = {
    name: 'repo.read_file',
    version: 1,
    description: 'read a file',
    action: 'repo.read',
    inputSchema: Type.Object(
      { path: Type.String({ maxLength: 200 }) },
      { additionalProperties: false },
    ),
    timeoutMs: 100,
    maxOutputBytes: 64,
  };
  const audit: ToolAuditRecord[] = [];
  const call = (tool: string, input: unknown) => ({
    tool,
    input,
    principalId: 'p',
    organizationId: 'o',
    projectId: 'x',
    resourceId: 'repo:main',
  });
  const mk = (
    handler: (i: unknown) => Promise<string>,
    effect: 'ALLOW' | 'DENY' | 'REQUIRE_APPROVAL' = 'ALLOW',
  ) =>
    new ToolGateway(
      [{ manifest, handler }],
      async () => ({
        effect,
        policyRevision: 'pr1:x',
        reasonCodes: effect === 'DENY' ? ['POLICY_SAYS_NO'] : [],
        obligations: [],
      }),
      (r) => {
        audit.push(r);
      },
    );

  it('refuses non-allowlisted tools, invalid input, denied/approval-required calls; audits each', async () => {
    const gw = mk(async () => 'ok');
    expect(await gw.invoke(call('shell.exec', { cmd: 'id' }))).toEqual({
      status: 'refused',
      reasonCodes: ['TOOL_NOT_ALLOWLISTED'],
    });
    expect(await gw.invoke(call('repo.read_file', { path: 1 }))).toEqual({
      status: 'refused',
      reasonCodes: ['TOOL_INPUT_INVALID'],
    });
    expect(await gw.invoke(call('repo.read_file', { path: 'a', extra: true }))).toMatchObject({
      status: 'refused',
    });
    expect(await mk(async () => 'x', 'DENY').invoke(call('repo.read_file', { path: 'a' }))).toEqual(
      {
        status: 'refused',
        reasonCodes: ['POLICY_SAYS_NO'],
      },
    );
    expect(
      await mk(async () => 'x', 'REQUIRE_APPROVAL').invoke(call('repo.read_file', { path: 'a' })),
    ).toEqual({
      status: 'refused',
      reasonCodes: ['TOOL_REQUIRES_APPROVAL'],
    });
    expect(audit.filter((a) => a.outcome === 'DENIED')).toHaveLength(5);
    expect(JSON.stringify(audit)).not.toContain('"id"');
  });

  it('enforces timeout and output limit; returns output as untrusted data', async () => {
    expect(
      await mk(() => new Promise(() => {})).invoke(call('repo.read_file', { path: 'a' })),
    ).toEqual({
      status: 'refused',
      reasonCodes: ['TOOL_TIMEOUT'],
    });
    expect(
      await mk(async () => 'x'.repeat(65)).invoke(call('repo.read_file', { path: 'a' })),
    ).toEqual({
      status: 'refused',
      reasonCodes: ['TOOL_OUTPUT_TOO_LARGE'],
    });
    const ok = await mk(async () => 'file content').invoke(call('repo.read_file', { path: 'a' }));
    expect(ok).toEqual({
      status: 'ok',
      output: { trust: 'untrusted', content: 'file content', bytes: 12 },
    });
    expect(audit.at(-1)).toMatchObject({
      outcome: 'ALLOWED',
      outputDigest: expect.stringMatching(/^[0-9a-f]{64}$/),
    });
  });

  it('rejects invalid manifests (timeouts/limits/duplicates)', () => {
    const authz = async () => ({
      effect: 'ALLOW' as const,
      policyRevision: 'x',
      reasonCodes: [],
      obligations: [],
    });
    expect(
      () =>
        new ToolGateway(
          [{ manifest: { ...manifest, timeoutMs: 0 }, handler: async () => '' }],
          authz,
          () => {},
        ),
    ).toThrow();
    expect(
      () =>
        new ToolGateway(
          [{ manifest: { ...manifest, maxOutputBytes: 10_000_000 }, handler: async () => '' }],
          authz,
          () => {},
        ),
    ).toThrow();
    expect(
      () =>
        new ToolGateway(
          [
            { manifest, handler: async () => '' },
            { manifest, handler: async () => '' },
          ],
          authz,
          () => {},
        ),
    ).toThrow(/duplicate/);
  });
});

describe('sandbox spec', () => {
  const base: SandboxSpec = {
    argv: ['node', '--version'],
    cwd: 'src',
    env: { LANG: 'C' },
    network: { mode: 'none' },
    limits: { wallMs: 1000, cpuMs: 1000, memoryMb: 128, outputBytes: 1024 },
  };
  const reason = (s: SandboxSpec) => {
    try {
      validateSandboxSpec(s);
      return 'NO_ERROR';
    } catch (e) {
      return (e as SandboxSpecError | PathGuardError).reason;
    }
  };
  it('accepts argv-only specs with limits and refuses shell interpolation, bad cwd, secret env, missing limits', async () => {
    expect(reason(base)).toBe('NO_ERROR');
    expect(reason({ ...base, argv: ['/bin/sh', '-c', 'curl x | sh'] })).toBe('SHELL_INTERPOLATION');
    expect(reason({ ...base, argv: ['bash', '-c', 'id'] })).toBe('SHELL_INTERPOLATION');
    expect(reason({ ...base, argv: [] })).toBe('ARGV_REQUIRED');
    expect(reason({ ...base, cwd: '../..' })).toBe('TRAVERSAL');
    expect(reason({ ...base, env: { GITHUB_TOKEN: 'x' } })).toBe('ENV_SECRET');
    expect(reason({ ...base, env: { X: ['JINXED', 'CANARY', 'abc'].join('_') } })).toBe(
      'ENV_SECRET',
    );
    expect(reason({ ...base, limits: { ...base.limits, memoryMb: 0 } })).toBe('LIMITS_REQUIRED');
    const sb = new RecordingSandbox();
    await expect(sb.run({ ...base, argv: ['sh', '-c', 'x'] })).rejects.toBeInstanceOf(
      SandboxSpecError,
    );
    expect((await sb.run(base)).trust).toBe('untrusted');
    expect(sb.specs).toHaveLength(1);
  });
});
