import { spawn, spawnSync } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { afterAll, describe, expect, it } from 'vitest';
import { ContainerSandbox, currentOwner, DEFAULT_SANDBOX_IMAGE } from '@jinxed/worker-runtime';

// Review round 1, MINOR 7: orphan reaping must key on a unique per-process instance identity and remove ONLY
// containers of provably dead worker processes — never another live instance's containers (real Docker).

const tag = randomBytes(4).toString('hex');
const created: string[] = [];
const GROUP = `reap-${tag}`;

function container(name: string, labels: Record<string, string>): string {
  const n = `jx-reap-${tag}-${name}`;
  const args = ['run', '-d', '--pull', 'never', '--network', 'none', '--name', n];
  for (const [k, v] of Object.entries(labels)) args.push('--label', `${k}=${v}`);
  args.push('--entrypoint', 'sleep', DEFAULT_SANDBOX_IMAGE, '120');
  const r = spawnSync('docker', args, { encoding: 'utf8' });
  expect(r.status, r.stderr).toBe(0);
  created.push(n);
  return n;
}
const exists = (n: string) =>
  spawnSync('docker', ['container', 'inspect', n], { stdio: 'ignore' }).status === 0;

afterAll(() => {
  // Only the containers this file created, by name.
  if (created.length) spawnSync('docker', ['rm', '--force', ...created], { stdio: 'ignore' });
});

describe('ContainerSandbox.reapOrphans (MINOR 7)', () => {
  it('removes only dead-owner containers of its group / worker id; live, unverifiable and foreign ones stay', async () => {
    const me = currentOwner()!;
    const parts = me.split('.');
    // A process that has exited: its identity is provably dead.
    const gone = spawnSync(process.execPath, ['-e', 'process.stdout.write(String(process.pid))'], {
      encoding: 'utf8',
    });
    const deadOwner = [parts[0], parts[1], gone.stdout, '1', ...parts.slice(4)].join('.');
    // A different LIVE worker process (another instance on this host).
    const live = spawn('/usr/bin/sleep', ['60'], { stdio: 'ignore' });
    await new Promise((r) => setTimeout(r, 100));
    const liveOwner = currentOwner(live.pid!)!;
    expect(liveOwner).toBeTruthy();
    const otherBoot = ['00000000-0000-4000-8000-000000000000', ...parts.slice(1)].join('.');

    const workerId = randomUUID();
    const sbx = new ContainerSandbox({ group: GROUP });
    sbx.bind(workerId);
    const L = (owner: string, over: Record<string, string> = {}) => ({
      'jinxed.sandbox': '1',
      'jinxed.sandbox.group': GROUP,
      'jinxed.sandbox.worker': randomUUID(),
      'jinxed.sandbox.instance': randomBytes(16).toString('hex'),
      'jinxed.sandbox.owner': owner,
      ...over,
    });
    try {
      const deadSameGroup = container('dead-group', L(deadOwner));
      const deadSameWorker = container(
        'dead-worker',
        L(deadOwner, { 'jinxed.sandbox.group': `other-${tag}`, 'jinxed.sandbox.worker': workerId }),
      );
      const liveOther = container('live', L(liveOwner));
      const liveSameWorker = container(
        'live-worker',
        L(liveOwner, { 'jinxed.sandbox.worker': workerId }),
      );
      const unverifiable = container('unknown', L(otherBoot));
      const garbage = container('garbage', L('unknown'));
      const own = container('own', sbx.labels()); // this instance's own (live) container
      const foreign = container(
        'foreign',
        L(deadOwner, { 'jinxed.sandbox.group': `other-${tag}` }),
      );
      const notSandbox = container('not-sandbox', { ...L(deadOwner), 'jinxed.sandbox': '0' });

      expect(sbx.reapOrphans()).toBe(2);
      expect(exists(deadSameGroup)).toBe(false);
      expect(exists(deadSameWorker)).toBe(false);
      for (const n of [liveOther, liveSameWorker, unverifiable, garbage, own, foreign, notSandbox])
        expect(exists(n), n).toBe(true);
    } finally {
      live.kill('SIGKILL');
    }
  }, 60_000);
});
