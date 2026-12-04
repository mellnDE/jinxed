/**
 * Chaos child process (WP-08). Runs the REAL trusted runner for one verification run — the protected checks execute in
 * the container sandbox — and SIGKILLs itself after the checks ran and BEFORE the reports are persisted (the
 * `beforePersist` fault point): no graceful shutdown, no finally blocks. The parent (verification-crash.test.ts) then
 * proves that nothing was persisted and that a fresh runner completes the run exactly once.
 *
 * Inputs: argv[2] = JSON (non-secret ids); the DB URL only via env (JX_CHAOS_DB_URL); object storage credentials are
 * read by the shared config loader from the local environment files, never from argv.
 */
import pg from 'pg';
import { createS3ObjectStore } from '@jinxed/artifact-gateway';
import { createAuditS3Client } from '@jinxed/audit';
import { TrustedRunner } from '@jinxed/verification';
import { testConfig } from '../support/env';

interface Args {
  organizationId: string;
  projectId: string;
  runId: string;
}
const args = JSON.parse(process.argv[2] ?? '{}') as Args;
const die = (): never => {
  process.kill(process.pid, 'SIGKILL');
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 30_000);
  process.abort();
};

async function main() {
  const { cfg } = await testConfig();
  const pool = new pg.Pool({ connectionString: process.env.JX_CHAOS_DB_URL, max: 2 });
  const runner = new TrustedRunner({
    pool,
    store: createS3ObjectStore(createAuditS3Client(cfg), cfg.s3.artifactBucket),
    beforePersist: () => {
      process.stdout.write('checks-ran\n');
      die();
    },
  });
  await runner.runOne(args.organizationId, args.projectId, args.runId);
  process.stdout.write('not-killed\n');
  process.exit(0);
}
void main().catch((err: unknown) => {
  process.stderr.write(`${String(err)}\n`);
  process.exit(2);
});
