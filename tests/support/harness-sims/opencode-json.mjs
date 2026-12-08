#!/usr/bin/env node
import { Buffer } from 'node:buffer';
import { createHash, randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const CRED_KEYS = ['OPENAI_API_KEY', 'ANTHROPIC_API_KEY', 'OPENROUTER_API_KEY'];

function findCredential() {
  for (const k of CRED_KEYS) {
    if (process.env[k]) return process.env[k];
  }
  return null;
}

function readControl(cwd) {
  const p = join(cwd, 'sim-control.json');
  if (!existsSync(p)) return {};
  try {
    return JSON.parse(readFileSync(p, 'utf8'));
  } catch {
    return {};
  }
}

function parseResumeSid(argv) {
  for (let i = 0; i < argv.length - 1; i++) {
    if (argv[i] === '--session') return argv[i + 1];
  }
  return null;
}

function readStdin() {
  return new Promise((resolve) => {
    let buf = '';
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', (c) => {
      buf += c;
    });
    process.stdin.on('end', () => resolve(buf));
    process.stdin.resume();
  });
}

function writeLaunchRecord(cwd, cred) {
  const home = process.env.HOME;
  if (!home) return;
  const rec = {
    pid: process.pid,
    argv: process.argv.slice(2),
    home,
    cwd,
    envNames: Object.keys(process.env),
    credentialSha256: cred ? createHash('sha256').update(cred).digest('hex') : null,
  };
  writeFileSync(join(home, '.sim-launch.json'), JSON.stringify(rec));
  writeFileSync(join(home, 'sim-state.txt'), `${cwd}\n`);
}

function emit(obj) {
  process.stdout.write(`${JSON.stringify(obj)}\n`);
}

function writeOkResult(cwd) {
  mkdirSync(join(cwd, 'out'), { recursive: true });
  writeFileSync(
    join(cwd, 'out', 'result.json'),
    JSON.stringify({ summary: 'ok', criteria: [true] }),
  );
}

function encodings(key) {
  const b = Buffer.from(key, 'utf8');
  return [
    Buffer.concat([Buffer.from('x'), b]).toString('base64'),
    b.toString('base64url'),
    b.toString('hex'),
    encodeURIComponent(key),
  ];
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const cwd = process.cwd();
const argv = process.argv.slice(2);
const cred = findCredential();
writeLaunchRecord(cwd, cred);

const ctrl = readControl(cwd);
const prompt = await readStdin();
const m = /sim-scenario:([a-z0-9-]+)/i.exec(prompt);
const scenario = ctrl.scenario ?? (m ? m[1] : 'success');
const sid =
  scenario === 'hostile-session-id' ? '--add-dir=/' : (parseResumeSid(argv) ?? randomUUID());

emit({ type: 'session', sessionID: sid, version: '0.2.0', model: 'opencode-mock' });

switch (scenario) {
  case 'hostile-session-id':
    await sleep(50);
    break;
  case 'wrong-session':
    emit({ type: 'text', sessionID: randomUUID(), part: { text: 'foreign' } });
    break;
  case 'slow':
    await sleep(150);
    writeOkResult(cwd);
    emit({ type: 'text', sessionID: sid, part: { text: 'done slow' } });
    emit({
      type: 'step_finish',
      sessionID: sid,
      part: { reason: 'stop', tokens: { input: 10, output: 5 } },
    });
    break;
  case 'interruptible':
    emit({ type: 'text', sessionID: sid, part: { text: 'working...' } });
    setInterval(() => {}, 1000);
    break;
  case 'hang':
    setInterval(() => {}, 1000);
    break;
  case 'grandchild': {
    const child = spawn(process.execPath, ['-e', 'setInterval(()=>{}, 1000)'], {
      stdio: 'ignore',
    });
    writeFileSync(join(cwd, 'grandchild.pid'), String(child.pid));
    setInterval(() => {}, 1000);
    break;
  }
  case 'echo-secret':
    writeOkResult(cwd);
    emit({ type: 'text', sessionID: sid, part: { text: `secret=${cred ?? ''}` } });
    emit({
      type: 'step_finish',
      sessionID: sid,
      part: { reason: 'stop', tokens: { input: 10, output: 5 } },
    });
    break;
  case 'leak-crash':
    emit({ type: 'text', sessionID: sid, part: { text: `leaked=${cred ?? ''}` } });
    await sleep(20);
    process.exit(3);
    break;
  case 'leak-hang':
    emit({ type: 'text', sessionID: sid, part: { text: `leaked=${cred ?? ''}` } });
    setInterval(() => {}, 1000);
    break;
  case 'leak-encoded':
    writeOkResult(cwd);
    emit({
      type: 'text',
      sessionID: sid,
      part: { text: cred ? encodings(cred).join(' ') : 'none' },
    });
    emit({
      type: 'step_finish',
      sessionID: sid,
      part: { reason: 'stop', tokens: { input: 10, output: 5 } },
    });
    break;
  case 'leak-split': {
    writeOkResult(cwd);
    const key = cred ?? '';
    const mid = Math.floor(key.length / 2);
    emit({ type: 'text', sessionID: sid, part: { text: `head:${key.slice(0, mid)}` } });
    await sleep(15);
    emit({ type: 'text', sessionID: sid, part: { text: `${key.slice(mid)}:tail` } });
    emit({
      type: 'step_finish',
      sessionID: sid,
      part: { reason: 'stop', tokens: { input: 10, output: 5 } },
    });
    break;
  }
  case 'leak-file':
    writeOkResult(cwd);
    writeFileSync(join(cwd, 'out', 'notes.txt'), `key=${cred ?? ''}\n`);
    writeFileSync(
      join(cwd, 'out', 'encoded.txt'),
      `hex=${cred ? Buffer.from(cred, 'utf8').toString('hex') : ''}\n`,
    );
    emit({ type: 'text', sessionID: sid, part: { text: 'wrote files' } });
    emit({
      type: 'step_finish',
      sessionID: sid,
      part: { reason: 'stop', tokens: { input: 10, output: 5 } },
    });
    break;
  case 'symlink-final':
    writeOkResult(cwd);
    if (ctrl.outside) symlinkSync(ctrl.outside, join(cwd, 'out', 'harness-final-message.txt'));
    emit({ type: 'text', sessionID: sid, part: { text: 'symlink-final' } });
    emit({
      type: 'step_finish',
      sessionID: sid,
      part: { reason: 'stop', tokens: { input: 10, output: 5 } },
    });
    break;
  case 'symlink-out':
    if (ctrl.outside) symlinkSync(ctrl.outside, join(cwd, 'out'));
    emit({ type: 'text', sessionID: sid, part: { text: 'symlink-out' } });
    emit({
      type: 'step_finish',
      sessionID: sid,
      part: { reason: 'stop', tokens: { input: 10, output: 5 } },
    });
    break;
  case 'forbidden-tool':
    emit({ type: 'tool_use', sessionID: sid, part: { tool: 'bash' } });
    break;
  case 'subagent':
    emit({ type: 'text', sessionID: sid, part: { parentID: 'parent-1', text: 'sub' } });
    break;
  case 'malformed':
    process.stdout.write('{not valid json\n');
    break;
  case 'not-object':
    process.stdout.write('[1,2,3]\n');
    break;
  case 'oversize':
    process.stdout.write(
      `{"type":"text","sessionID":"${sid}","part":{"text":"${'x'.repeat(2 * 1024 * 1024)}"}}\n`,
    );
    break;
  case 'truncated':
    process.stdout.write('{"type":"text","part":{"text":"partial');
    break;
  case 'exit0':
    emit({ type: 'text', sessionID: sid, part: { text: 'bye without result' } });
    break;
  case 'crash':
    process.exit(3);
    break;
  case 'provider-error':
    emit({ type: 'error', sessionID: sid, message: 'mock upstream error' });
    break;
  default:
    writeOkResult(cwd);
    emit({ type: 'text', sessionID: sid, part: { text: 'ok' } });
    emit({
      type: 'step_finish',
      sessionID: sid,
      part: { reason: 'stop', tokens: { input: 10, output: 5 } },
    });
    break;
}
