/**
 * Chaos child process (WP-07). Runs ONE orchestration loop tick (the production OrchestrationLoop/Service) against the
 * real Postgres and kills itself with SIGKILL at the requested fault point — no rollback call, no finally blocks.
 * The parent test (orchestration-crash.test.ts) recovers with a fresh loop and checks the canonical DB state.
 *
 * Inputs: argv[2] = JSON (non-secret: fault point); the DB URL only via env (JX_CHAOS_DB_URL).
 */
import pg from 'pg';
import { OrchestrationLoop, OrchestrationService } from '@jinxed/orchestration';
import { TaskEngine } from '@jinxed/task-engine';

interface Args {
  /** `materialize:step:<n>` (inside the review/materialisation transaction) or `after-tick` (after commit). */
  point: string;
}
const args = JSON.parse(process.argv[2] ?? '{}') as Args;
const die = (): never => {
  process.kill(process.pid, 'SIGKILL');
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 30_000);
  process.abort();
};
const pool = new pg.Pool({ connectionString: process.env.JX_CHAOS_DB_URL, max: 2 });
const service = new OrchestrationService({
  engine: new TaskEngine(),
  faultHook: (p) => {
    if (p === args.point) die();
  },
});
const r = await new OrchestrationLoop(pool, service).tickOnce();
process.stdout.write(JSON.stringify(r) + '\n');
if (args.point === 'after-tick') die();
throw new Error('no fault point reached');
