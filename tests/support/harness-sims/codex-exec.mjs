#!/usr/bin/env node
// MOCK Codex exec simulator (`codex exec --experimental-json`, ThreadEvent JSONL of @openai/codex-sdk 0.173.0).
import {
  HOSTILE_SESSION_ID,
  emit,
  forever,
  genericFault,
  leakIntoOutputs,
  leakTextFor,
  plantSymlinks,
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
// `exec … resume -- <thread id>`: the id follows `--`
const threadId = ri >= 0 ? argv[argv[ri + 1] === '--' ? ri + 2 : ri + 1] : newId();
const prompt = await readAllStdin();
const scenario = scenarioOf(prompt);
const task = taskOf(prompt);
const key = process.env.CODEX_API_KEY;
if (!(await genericFault(scenario))) {
  emit({
    type: 'thread.started',
    thread_id: scenario === 'hostile-session-id' ? HOSTILE_SESSION_ID : threadId,
  });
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
    const text = leakTextFor(scenario, key) ?? 'MOCK codex done';
    if (scenario === 'leak-split') {
      const half = Math.floor(key.length / 2);
      emit({
        type: 'item.completed',
        item: { id: 'i2a', type: 'agent_message', text: `split:${key.slice(0, half)}` },
      });
      emit({
        type: 'item.completed',
        item: { id: 'i2b', type: 'agent_message', text: key.slice(half) },
      });
    } else {
      emit({ type: 'item.completed', item: { id: 'i2', type: 'agent_message', text } });
    }
    if (scenario === 'leak-crash') process.exit(3);
    if (scenario === 'leak-hang') await forever();
    if (scenario === 'leak-file') leakIntoOutputs(key);
    plantSymlinks(scenario);
    writeResult(task, 'MOCK codex simulator result');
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
