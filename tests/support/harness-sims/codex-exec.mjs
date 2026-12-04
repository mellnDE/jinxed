#!/usr/bin/env node
// MOCK Codex exec simulator (`codex exec --experimental-json`, ThreadEvent JSONL of @openai/codex-sdk 0.173.0).
import {
  emit,
  genericFault,
  newId,
  readAllStdin,
  recordLaunch,
  scenarioOf,
  sleep,
  taskOf,
  writeResult,
} from './common.mjs';

const argv = process.argv.slice(2);
recordLaunch('CODEX_API_KEY');
const ri = argv.indexOf('resume');
const threadId = ri >= 0 ? argv[ri + 1] : newId();
const prompt = await readAllStdin();
const scenario = scenarioOf(prompt);
const task = taskOf(prompt);
if (!(await genericFault(scenario))) {
  emit({ type: 'thread.started', thread_id: threadId });
  emit({ type: 'turn.started' });
  if (scenario === 'wrong-session') {
    emit({ type: 'thread.started', thread_id: newId() });
  } else if (scenario === 'web-search') {
    emit({ type: 'item.started', item: { id: 'w1', type: 'web_search', query: 'x' } });
  } else if (scenario === 'provider-error') {
    emit({ type: 'turn.failed', error: { message: 'MOCK failure' } });
  } else {
    emit({
      type: 'item.started',
      item: {
        id: 'i1',
        type: 'command_execution',
        command: 'ls',
        aggregated_output: '',
        status: 'in_progress',
      },
    });
    emit({
      type: 'item.completed',
      item: {
        id: 'i1',
        type: 'command_execution',
        command: 'ls',
        aggregated_output: 'task.json',
        exit_code: 0,
        status: 'completed',
      },
    });
    if (scenario === 'slow' || scenario === 'interruptible')
      await sleep(scenario === 'slow' ? 1500 : 60_000);
    const text =
      scenario === 'echo-secret' ? `leak:${process.env.CODEX_API_KEY}` : 'MOCK codex done';
    writeResult(task, 'MOCK codex simulator result');
    emit({ type: 'item.completed', item: { id: 'i2', type: 'agent_message', text } });
    emit({
      type: 'turn.completed',
      usage: {
        input_tokens: 200,
        cached_input_tokens: 0,
        cache_write_input_tokens: 0,
        output_tokens: 40,
        reasoning_output_tokens: 0,
      },
    });
  }
}
