#!/usr/bin/env node
// MOCK Claude Code simulator (`claude -p --input-format/--output-format stream-json`, SDKMessage shapes of
// @anthropic-ai/claude-agent-sdk 0.3.334). Not a real harness.
import {
  emit,
  genericFault,
  newId,
  onStdinLines,
  recordLaunch,
  scenarioOf,
  sleep,
  taskOf,
  writeResult,
} from './common.mjs';

const argv = process.argv.slice(2);
recordLaunch('ANTHROPIC_API_KEY');
const arg = (n) => (argv.indexOf(n) >= 0 ? argv[argv.indexOf(n) + 1] : null);
const sessionId = arg('--session-id') ?? arg('--resume') ?? newId();
const mode = arg('--permission-mode');
const disallowed = (arg('--disallowedTools') ?? '').split(',');
let interrupted = false;
process.on('SIGINT', () => {
  interrupted = true;
});

async function run(msg) {
  const prompt = msg.message?.content ?? '';
  const scenario = scenarioOf(prompt);
  const task = taskOf(prompt);
  if (await genericFault(scenario)) return;
  const sid = scenario === 'wrong-session' ? newId() : sessionId;
  const tools = [
    'Read',
    'Grep',
    'Glob',
    'Edit',
    'Write',
    ...(scenario === 'forbidden-tool' ? ['Bash'] : []),
  ].filter((t) => scenario === 'forbidden-tool' || !disallowed.includes(t));
  emit({
    type: 'system',
    subtype: 'init',
    session_id: sid,
    permissionMode: scenario === 'permission-mismatch' ? 'bypassPermissions' : mode,
    tools,
    model: 'mock-model',
    claude_code_version: 'mock-2.1.334',
    cwd: process.cwd(),
    apiKeySource: 'ANTHROPIC_API_KEY', // secret-scan:allow env variable NAME reported by the CLI, not a value
  });
  const text =
    scenario === 'echo-secret' ? `leak:${process.env.ANTHROPIC_API_KEY}` : 'MOCK claude done';
  emit({
    type: 'assistant',
    session_id: sid,
    parent_tool_use_id: scenario === 'subagent' ? 'toolu_parent' : null,
    message: {
      content: [
        { type: 'text', text },
        { type: 'tool_use', id: 't1', name: 'Read', input: { file_path: 'task.json' } },
      ],
    },
  });
  emit({
    type: 'user',
    session_id: sid,
    parent_tool_use_id: null,
    message: { role: 'user', content: [] },
  });
  if (scenario === 'slow' || scenario === 'interruptible') {
    for (let i = 0; i < (scenario === 'slow' ? 15 : 600) && !interrupted; i++) await sleep(100);
  }
  if (interrupted) {
    emit({
      type: 'result',
      subtype: 'error_during_execution',
      is_error: true,
      session_id: sid,
      usage: { input_tokens: 5, output_tokens: 1 },
      total_cost_usd: 0,
      permission_denials: [],
      errors: ['interrupted'],
    });
    process.exit(130);
  }
  if (scenario === 'provider-error') {
    emit({
      type: 'result',
      subtype: 'error_during_execution',
      is_error: true,
      session_id: sid,
      usage: { input_tokens: 1, output_tokens: 0 },
      total_cost_usd: 0,
      permission_denials: [],
      errors: ['mock'],
    });
    return;
  }
  writeResult(task, 'MOCK claude simulator result');
  emit({
    type: 'result',
    subtype: 'success',
    is_error: false,
    result: text,
    session_id: sid,
    num_turns: 1,
    usage: { input_tokens: 120, output_tokens: 60 },
    total_cost_usd: 0.0021,
    permission_denials: [],
  });
}

let pending = Promise.resolve();
onStdinLines(
  (m) => {
    if (m.type === 'user') pending = pending.then(() => run(m));
  },
  () => {
    void pending.then(() => setTimeout(() => process.exit(0), 20));
  },
);
