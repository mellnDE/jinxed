// Starts each BUILT app (dist/main.js) and checks it actually runs (review finding N1).
import { spawn } from 'node:child_process';
import { setTimeout as sleep } from 'node:timers/promises';
import { gitSha, writeReport } from './lib-report.mjs';

const base = {
  PATH: process.env.PATH,
  HOME: process.env.HOME,
  JINXED_PROFILE: process.env.JINXED_PROFILE ?? 'test',
};
const controlEnv = Object.fromEntries(
  Object.entries(process.env).filter(([k]) => k.startsWith('JINXED_')),
);
const apiPort = 4099;
const apps = [
  {
    name: 'api',
    env: { ...controlEnv, ...base, JINXED_API_PORT: String(apiPort) },
    check: async () => (await fetch(`http://127.0.0.1:${apiPort}/health/live`)).status === 200,
  },
  { name: 'scheduler', env: { ...controlEnv, ...base }, check: async () => true },
  // Worker gets a clean env (no control-plane credentials), as in deployment.
  {
    name: 'worker',
    env: { ...base, JINXED_WORKER_GATEWAY_URL: `http://127.0.0.1:${apiPort}` },
    check: async () => true,
  },
];
const procs = [];
const results = [];
for (const a of apps) {
  const out = [];
  const p = spawn('node', [`apps/${a.name}/dist/main.js`], {
    env: a.env,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  p.stdout.on('data', (d) => out.push(String(d)));
  p.stderr.on('data', (d) => out.push(String(d)));
  procs.push({ a, p, out });
}
const deadline = Date.now() + 8000;
await sleep(2500);
for (const { a, p, out } of procs) {
  let ok = false;
  while (p.exitCode === null) {
    ok = await a.check().catch(() => false);
    if (ok || Date.now() >= deadline) break;
    await sleep(200);
  }
  results.push({
    name: a.name,
    status: p.exitCode === null && ok ? 'PASSED' : 'FAILED',
    ...(p.exitCode === null && ok ? {} : { output: out.join('').slice(-2000) }),
  });
  p.kill('SIGTERM');
}
const overall = results.every((r) => r.status === 'PASSED') ? 'PASSED' : 'FAILED';
writeReport(`smoke-dist-${gitSha().slice(0, 12)}.json`, {
  kind: 'smoke-dist',
  commit: gitSha(),
  overall,
  results,
});
for (const r of results) console.log(`${r.status} ${r.name}${r.output ? `\n${r.output}` : ''}`);
process.exit(overall === 'PASSED' ? 0 : 1);
