// Starts api, scheduler, worker and web for local development (argv spawn, no shell).
import { spawn } from 'node:child_process';

const procs = [
  ['api', ['--filter', '@jinxed/api', 'dev']],
  ['scheduler', ['--filter', '@jinxed/scheduler', 'dev']],
  ['worker', ['--filter', '@jinxed/worker', 'dev']],
  ['web', ['--filter', '@jinxed/web', 'dev']],
].map(([name, args]) => {
  // `pnpm dev` is explicitly local development; production entrypoints (`start`) never default.
  const env = { JINXED_PROFILE: 'development', ...process.env };
  if (name === 'worker')
    for (const k of Object.keys(env))
      if (/^JINXED_(DB|NATS_USER|NATS_PASSWORD|S3_ACCESS|S3_SECRET)/.test(k)) delete env[k];
  const p = spawn('pnpm', args, { stdio: 'inherit', env });
  p.on('exit', (code) => console.log(`[dev] ${name} exited with ${code}`));
  return p;
});
const stop = () => procs.forEach((p) => p.kill('SIGTERM'));
process.on('SIGINT', stop);
process.on('SIGTERM', stop);
