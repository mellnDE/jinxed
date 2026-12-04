#!/usr/bin/env node
// MOCK Pi RPC simulator (`pi --mode rpc` wire format, docs/rpc.md of pi 0.73.1). Not a real harness.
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
const si = argv.indexOf('--session');
const sessionId = si >= 0 ? argv[si + 1] : newId();
let aborted = null;

async function runPrompt(id, message) {
  emit({ id, type: 'response', command: 'prompt', success: true });
  const scenario = scenarioOf(message);
  const task = taskOf(message);
  if (await genericFault(scenario)) return;
  emit({ type: 'agent_start' });
  if (scenario === 'unknown-response') {
    // a response to a request this client never sent (e.g. another session's): must not be routed
    emit({
      id: 'jx-get_state-999',
      type: 'response',
      command: 'get_state',
      success: true,
      data: {},
    });
    return;
  }
  if (scenario === 'provider-error') {
    emit({
      type: 'message_end',
      message: {
        role: 'assistant',
        content: [],
        stopReason: 'error',
        usage: { input: 1, output: 0 },
      },
    });
    emit({ type: 'agent_end', messages: [] });
    return;
  }
  const text =
    scenario === 'echo-secret' ? `leak:${process.env.ANTHROPIC_API_KEY}` : 'MOCK pi done';
  emit({
    type: 'message_update',
    message: {},
    assistantMessageEvent: { type: 'text_delta', contentIndex: 0, delta: text },
  });
  emit({
    type: 'tool_execution_start',
    toolCallId: 'c1',
    toolName: 'read',
    args: { path: 'task.json' },
  });
  emit({ type: 'tool_execution_end', toolCallId: 'c1', toolName: 'read', isError: false });
  if (scenario === 'slow' || scenario === 'interruptible') {
    for (let i = 0; i < (scenario === 'slow' ? 15 : 600) && !aborted; i++) await sleep(100);
  }
  if (aborted) {
    emit({
      type: 'message_end',
      message: {
        role: 'assistant',
        content: [],
        stopReason: 'aborted',
        usage: { input: 10, output: 1 },
      },
    });
    emit({ type: 'agent_end', messages: [] });
    return;
  }
  writeResult(task, 'MOCK pi simulator result');
  emit({
    type: 'message_end',
    message: {
      role: 'assistant',
      content: [{ type: 'text', text }],
      model: 'mock-model',
      stopReason: 'stop',
      usage: { input: 100, output: 50, cacheRead: 0, cacheWrite: 0, cost: { total: 0.0012 } },
    },
  });
  emit({ type: 'agent_end', messages: [] });
}

onStdinLines((cmd) => {
  switch (cmd.type) {
    case 'get_state':
      emit({
        id: cmd.id,
        type: 'response',
        command: 'get_state',
        success: true,
        data: { sessionId, model: { id: 'mock-model' }, isStreaming: false },
      });
      break;
    case 'prompt':
      void runPrompt(cmd.id, cmd.message);
      break;
    case 'abort':
      aborted = true;
      emit({ id: cmd.id, type: 'response', command: 'abort', success: true });
      break;
    case 'extension_ui_response':
      break;
    default:
      emit({
        id: cmd.id,
        type: 'response',
        command: cmd.type,
        success: false,
        error: 'unknown command',
      });
  }
});
