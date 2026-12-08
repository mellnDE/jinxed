// MOCK protocol simulator support (WP-06 contract suite). NOT a real harness, model or provider: deterministic
// programs that speak the documented wire formats of Pi RPC, Codex exec JSONL and Claude Code stream-json so the
// REAL adapters and the REAL process transport can be exercised without provider accounts. No network access.
import { Buffer } from 'node:buffer';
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

export function writeResult(task, summary, cwd = '.') {
  const n = Array.isArray(task?.acceptanceCriteria) ? task.acceptanceCriteria.length : 0;
  const outDir = cwd === '.' ? 'out' : `${cwd}/out`;
  fs.mkdirSync(outDir, { recursive: true });
  const raw = JSON.stringify(task ?? {});
  if (raw.includes('sim-scenario:auto-role')) {
    let details = {};
    try {
      details = typeof task?.details === 'string' ? JSON.parse(task.details) : {};
    } catch {
      details = {};
    }
    const role = String(task?.verificationRole ?? task?.role ?? 'executor');
    const critCount = Math.max(1, n);
    let payload;
    if (role === 'primary_orchestrator') {
      payload = {
        summary: 'Subscription primary orchestrator plan',
        criteria: Array(critCount).fill(true),
        proposal: {
          schemaVersion: 1,
          kind: 'plan',
          summary: 'Subscription plan',
          steps: [
            {
              key: 'sub-exec',
              role: 'executor',
              title: 'Subscription delegated step',
              kind: 'general',
              goal: 'sim-scenario:auto-role Execute delegated subscription task',
              acceptanceCriteria: ['subscription step complete'],
              budget: { tokens: 10000, costMicros: 0 },
            },
          ],
        },
      };
    } else if (role === 'co_orchestrator') {
      payload = {
        summary: 'Subscription co-orchestrator APPROVE',
        criteria: Array(critCount).fill(true),
        proposal: {
          schemaVersion: 1,
          kind: 'co_review',
          planId: String(details.planId ?? ''),
          planHash: String(details.planHash ?? ''),
          decision: 'APPROVE',
          reasonCodes: ['SUBSCRIPTION_CO_APPROVED'],
        },
      };
    } else if (role === 'blind_reviewer') {
      payload = {
        summary: 'Subscription blind checks ready',
        criteria: Array(critCount).fill(true),
        proposal: {
          schemaVersion: 1,
          kind: 'blind_review',
          runId: String(details.runId ?? ''),
          snapshotHash: String(details.snapshotHash ?? ''),
          criteriaChecks: Array.from({ length: critCount }, (_, i) => ({
            criterion: i,
            check: `Verify criterion ${i}`,
          })),
          counterexamples: ['Edge case'],
          testPlan: 'Inspect subscription artifact',
          verdict: 'CHECKS_READY',
          reasonCodes: [],
        },
      };
    } else if (role === 'adversarial_reviewer') {
      const refs = ((details.candidate ?? {}).artifacts ?? [])
        .map((a) => String(a.ref))
        .slice(0, 8);
      payload = {
        summary: 'Subscription adversarial review PASS',
        criteria: Array(critCount).fill(true),
        proposal: {
          schemaVersion: 1,
          kind: 'adversarial_review',
          runId: String(details.runId ?? ''),
          candidateDigest: String(details.candidateDigest ?? ''),
          blindLockHash: details.blindLockHash ?? null,
          findings: Array.from({ length: critCount }, (_, i) => ({
            criterion: i,
            verdict: refs.length > 0 ? 'supported' : 'insufficient',
            evidenceRefs: refs,
            comment: 'Verified by subscription CLI reviewer',
          })),
          overall: refs.length > 0 ? 'PASS' : 'FAIL',
          reasonCodes: [],
        },
      };
    } else if (role === 'arbiter') {
      payload = {
        summary: 'Subscription arbiter ACCEPT',
        criteria: Array(critCount).fill(true),
        proposal: {
          schemaVersion: 1,
          kind: 'arbitration',
          runId: String(details.runId ?? ''),
          bundleHash: String(details.bundleHash ?? ''),
          decision: 'ACCEPT',
          reasonCodes: ['SUBSCRIPTION_ARBITER_ACCEPT'],
        },
      };
    } else {
      fs.writeFileSync(`${outDir}/deliverable.txt`, 'subscription-cli-deliverable\n');
      payload = { summary, criteria: Array(n).fill(true) };
    }
    fs.writeFileSync(`${outDir}/result.json`, JSON.stringify(payload));
    return;
  }
  fs.writeFileSync(
    `${outDir}/result.json`,
    JSON.stringify({ summary, criteria: Array(n).fill(true) }),
  );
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

// ---- round-1 review scenarios (MAJOR 1/2, MINOR 5/7) ----------------------------------------------------------

/** The credential in common encodings (base64 at an odd offset, base64url, hex, URL-encoded). */
export function encodedLeaks(key) {
  const b = Buffer.from(key, 'utf8');
  return [
    `b64:${Buffer.concat([Buffer.from('x'), b]).toString('base64')}`,
    `b64url:${b.toString('base64url')}`,
    `hex:${b.toString('hex')}`,
    `url:${encodeURIComponent(key)}`,
  ].join(' ');
}

/** Text the agent "prints" for a leak scenario (null: not a leak scenario). */
export function leakTextFor(scenario, key) {
  if (scenario === 'echo-secret' || scenario === 'leak-crash' || scenario === 'leak-hang')
    return `leak:${key}`;
  if (scenario === 'leak-encoded') return `encoded ${encodedLeaks(key)}`;
  return null;
}

/** Writes the key (raw and encoded) into out/ like an agent exfiltrating through an output file. */
export function leakIntoOutputs(key) {
  fs.mkdirSync('out', { recursive: true });
  fs.writeFileSync('out/notes.txt', `token=${key}\n`);
  fs.writeFileSync('out/encoded.txt', encodedLeaks(key));
}

/**
 * Plants a symlink where the ADAPTER will write (the test names the outside target in sim-control.json):
 * `symlink-final` → out/harness-final-message.txt is a link; `symlink-out` → out/ itself is a link.
 */
export function plantSymlinks(scenario) {
  const target = control().outside;
  if (!target) return;
  if (scenario === 'symlink-final') {
    fs.mkdirSync('out', { recursive: true });
    fs.rmSync('out/harness-final-message.txt', { force: true });
    fs.symlinkSync(target, 'out/harness-final-message.txt');
  } else if (scenario === 'symlink-out') {
    fs.rmSync('out', { recursive: true, force: true });
    fs.symlinkSync(target, 'out');
  }
}

/** A provider session id that would be an option if placed in argv unvalidated. */
export const HOSTILE_SESSION_ID = '--add-dir=/';
