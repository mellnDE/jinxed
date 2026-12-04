// MOCK protocol simulator support (WP-06 contract suite). NOT a real harness, model or provider: deterministic
// programs that speak the documented wire formats of Pi RPC, Codex exec JSONL and Claude Code stream-json so the
// REAL adapters and the REAL process transport can be exercised without provider accounts. No network access.
import { spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';

export const SIM_LABEL = 'jinxed-mock-harness-simulator';

export function emit(obj) {
  process.stdout.write(`${JSON.stringify(obj)}\n`);
}

/** Records how the simulator was launched (argv, env NAMES, cwd, home) — never env values except a hash. */
export function recordLaunch(credentialEnv) {
  const cred = process.env[credentialEnv];
  const rec = {
    label: SIM_LABEL,
    argv: process.argv.slice(2),
    envNames: Object.keys(process.env).sort(),
    cwd: process.cwd(),
    home: process.env.HOME ?? null,
    credentialSha256: cred ? createHash('sha256').update(cred).digest('hex') : null,
    pid: process.pid,
    pgid: process.pid,
  };
  if (process.env.HOME) {
    fs.writeFileSync(`${process.env.HOME}/.sim-launch.json`, JSON.stringify(rec));
    // state written into the private home: must never be visible to another session/project
    fs.writeFileSync(`${process.env.HOME}/sim-state.txt`, `${process.cwd()}\n`);
  }
  return rec;
}

/** Optional control file the TEST writes into the workspace before start (cwd = workspace). */
export function control() {
  try {
    return JSON.parse(fs.readFileSync('sim-control.json', 'utf8'));
  } catch {
    return {};
  }
}

export function scenarioOf(prompt) {
  const m = /sim-scenario:([a-z0-9-]{1,40})/.exec(prompt ?? '');
  return m ? m[1] : (control().scenario ?? 'success');
}

export function taskOf(prompt) {
  const m = /JINXED_TASK_JSON_BEGIN\n([\s\S]*?)\nJINXED_TASK_JSON_END/.exec(prompt ?? '');
  try {
    return m ? JSON.parse(m[1]) : null;
  } catch {
    return null;
  }
}

export function writeResult(task, summary) {
  const n = Array.isArray(task?.acceptanceCriteria) ? task.acceptanceCriteria.length : 0;
  fs.mkdirSync('out', { recursive: true });
  fs.writeFileSync('out/result.json', JSON.stringify({ summary, criteria: Array(n).fill(true) }));
}

/** Spawns a child in the SAME process group that idles; its pid is written to the workspace. */
export function spawnGrandchild() {
  const c = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
  fs.writeFileSync('grandchild.pid', String(c.pid));
}

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
export const newId = () => randomUUID();

/** Reads LF-delimited JSON records from stdin. */
export function onStdinLines(cb, onEnd) {
  let buf = '';
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', (d) => {
    buf += d;
    let i;
    while ((i = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, i);
      buf = buf.slice(i + 1);
      if (line.trim()) cb(JSON.parse(line));
    }
  });
  process.stdin.on('end', () => onEnd?.());
}

export function readAllStdin() {
  return new Promise((resolve) => {
    let s = '';
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', (d) => (s += d));
    process.stdin.on('end', () => resolve(s));
  });
}

export const hang = () => setInterval(() => {}, 1000);
/** Keeps the process alive and never settles (so a caller waiting on the scenario never proceeds). */
export const forever = () => {
  hang();
  return new Promise(() => {});
};

/** Protocol-agnostic faults. Returns true when the scenario was handled (the caller stops). */
export async function genericFault(scenario) {
  switch (scenario) {
    case 'malformed':
      process.stdout.write('this is not json\n');
      return forever();
    case 'not-object':
      process.stdout.write('[1,2,3]\n');
      return forever();
    case 'oversize':
      process.stdout.write(`{"type":"x","pad":"${'a'.repeat(3 * 1024 * 1024)}"}\n`);
      return forever();
    case 'truncated':
      process.stdout.write('{"type":"partial"', () => process.exit(0));
      return true;
    case 'crash':
      process.exit(3);
      return true;
    case 'exit0':
      process.exit(0);
      return true;
    case 'grandchild':
      spawnGrandchild();
      return forever();
    case 'hang':
      return forever();
    default:
      return false;
  }
}
