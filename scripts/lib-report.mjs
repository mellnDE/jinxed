import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

export function gitSha() {
  try {
    return execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
  } catch {
    return 'unknown';
  }
}
export function gitDirty() {
  try {
    return execFileSync('git', ['status', '--porcelain'], { encoding: 'utf8' }).trim().length > 0;
  } catch {
    return true;
  }
}
/** Runs a command (argv, no shell) and returns a structured evidence record. */
export function runStep(name, cmd, args, opts = {}) {
  const started = new Date();
  const r = spawnSync(cmd, args, {
    stdio: 'inherit',
    env: { ...process.env, ...(opts.env ?? {}) },
  });
  const finished = new Date();
  return {
    name,
    command: [cmd, ...args].join(' '),
    exitCode: r.status ?? (r.signal ? 128 : 1),
    status: r.status === 0 ? 'PASSED' : 'FAILED',
    startedAt: started.toISOString(),
    durationMs: finished - started,
  };
}
export function writeReport(file, data) {
  const dir = join(process.cwd(), 'artifacts', 'test-reports');
  mkdirSync(dir, { recursive: true });
  const path = join(dir, file);
  writeFileSync(path, JSON.stringify(data, null, 2) + '\n');
  return path;
}
