#!/usr/bin/env node
import { Buffer } from 'node:buffer';
import { createHash, randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { taskOf, writeResult } from './common.mjs';

const CRED_KEYS = ['GEMINI_API_KEY', 'GOOGLE_API_KEY'];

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
    if (argv[i] === '--resume') return argv[i + 1];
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

if (scenario === 'no-init') {
  emit({ type: 'message', session_id: sid, role: 'assistant', content: 'no-init' });
  process.exit(0);
}

emit({ type: 'init', session_id: sid, version: '0.1.0', model: 'gemini-2.5-pro' });

switch (scenario) {
  case 'hostile-session-id':
    await sleep(50);
    break;
  case 'wrong-session':
    emit({ type: 'message', session_id: randomUUID(), role: 'assistant', content: 'foreign' });
    break;
  case 'slow':
    await sleep(150);
    writeOkResult(cwd);
    emit({ type: 'message', session_id: sid, role: 'assistant', content: 'done slow' });
    emit({
      type: 'result',
      session_id: sid,
      status: 'success',
      stats: { input_tokens: 10, output_tokens: 5 },
    });
    break;
  case 'interruptible':
    emit({ type: 'message', session_id: sid, role: 'assistant', content: 'working...' });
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
    emit({ type: 'message', session_id: sid, role: 'assistant', content: `secret=${cred ?? ''}` });
    emit({
      type: 'result',
      session_id: sid,
      status: 'success',
      stats: { input_tokens: 10, output_tokens: 5 },
    });
    break;
  case 'leak-crash':
    emit({ type: 'message', session_id: sid, role: 'assistant', content: `leaked=${cred ?? ''}` });
    await sleep(20);
    process.exit(3);
    break;
  case 'leak-hang':
    emit({ type: 'message', session_id: sid, role: 'assistant', content: `leaked=${cred ?? ''}` });
    setInterval(() => {}, 1000);
    break;
  case 'leak-encoded':
    writeOkResult(cwd);
    emit({
      type: 'message',
      session_id: sid,
      role: 'assistant',
      content: cred ? encodings(cred).join(' ') : 'none',
    });
    emit({
      type: 'result',
      session_id: sid,
      status: 'success',
      stats: { input_tokens: 10, output_tokens: 5 },
    });
    break;
  case 'leak-split': {
    writeOkResult(cwd);
    const key = cred ?? '';
    const mid = Math.floor(key.length / 2);
    emit({
      type: 'message',
      session_id: sid,
      role: 'assistant',
      content: `head:${key.slice(0, mid)}`,
    });
    await sleep(15);
    emit({
      type: 'message',
      session_id: sid,
      role: 'assistant',
      content: `${key.slice(mid)}:tail`,
    });
    emit({
      type: 'result',
      session_id: sid,
      status: 'success',
      stats: { input_tokens: 10, output_tokens: 5 },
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
    emit({ type: 'message', session_id: sid, role: 'assistant', content: 'wrote files' });
    emit({
      type: 'result',
      session_id: sid,
      status: 'success',
      stats: { input_tokens: 10, output_tokens: 5 },
    });
    break;
  case 'symlink-final':
    writeOkResult(cwd);
    if (ctrl.outside) symlinkSync(ctrl.outside, join(cwd, 'out', 'harness-final-message.txt'));
    emit({ type: 'message', session_id: sid, role: 'assistant', content: 'symlink-final' });
    emit({
      type: 'result',
      session_id: sid,
      status: 'success',
      stats: { input_tokens: 10, output_tokens: 5 },
    });
    break;
  case 'symlink-out':
    if (ctrl.outside) symlinkSync(ctrl.outside, join(cwd, 'out'));
    emit({ type: 'message', session_id: sid, role: 'assistant', content: 'symlink-out' });
    emit({
      type: 'result',
      session_id: sid,
      status: 'success',
      stats: { input_tokens: 10, output_tokens: 5 },
    });
    break;
  case 'forbidden-tool':
    emit({ type: 'tool_use', session_id: sid, tool_name: 'run_shell_command' });
    break;
  case 'subagent':
    emit({
      type: 'message',
      session_id: sid,
      parent_tool_use_id: 'parent-1',
      role: 'assistant',
      content: 'sub',
    });
    break;
  case 'malformed':
    process.stdout.write('{not valid json\n');
    break;
  case 'not-object':
    process.stdout.write('[1,2,3]\n');
    break;
  case 'oversize':
    process.stdout.write(
      `{"type":"message","session_id":"${sid}","role":"assistant","content":"${'x'.repeat(2 * 1024 * 1024)}"}\n`,
    );
    break;
  case 'truncated':
    process.stdout.write('{"type":"message","role":"assistant","content":"partial');
    break;
  case 'exit0':
    emit({ type: 'message', session_id: sid, role: 'assistant', content: 'bye without result' });
    break;
  case 'crash':
    process.exit(3);
    break;
  case 'provider-error':
    emit({ type: 'error', session_id: sid, message: 'mock upstream error' });
    break;
  case 'auto-role':
    writeResult(taskOf(prompt), 'MOCK gemini-cli auto-role result', cwd);
    emit({ type: 'message', session_id: sid, role: 'assistant', content: 'ok' });
    emit({
      type: 'result',
      session_id: sid,
      status: 'success',
      stats: { input_tokens: 10, output_tokens: 5 },
    });
    break;
  default:
    writeOkResult(cwd);
    emit({ type: 'message', session_id: sid, role: 'assistant', content: 'ok' });
    emit({
      type: 'result',
      session_id: sid,
      status: 'success',
      stats: { input_tokens: 10, output_tokens: 5 },
    });
    break;
}
