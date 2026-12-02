// `pnpm audit:verify` — recomputes every audit hash chain and verifies the signed checkpoints in the separate audit
// bucket. Exit 0 = intact, 1 = tamper/inconsistency detected, 2 = could not verify (config/connectivity).
// Options: --require-checkpoints (every stream must be anchored by a valid checkpoint).
import { execFileSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { loadConfig, loadEnv } from '@jinxed/config';
import {
  DEFAULT_AUDIT_KEY_DIR,
  createAuditS3Client,
  createS3CheckpointSink,
  loadVerifierKeys,
  runAuditVerification,
} from '../index';

function gitSha(): string {
  try {
    return execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
  } catch {
    return 'unknown';
  }
}

let code = 2;
try {
  const env = await loadEnv();
  const cfg = loadConfig(env);
  if (!cfg.db.adminUrl) throw new Error('JINXED_DB_ADMIN_URL is required for audit verification');
  const keyDir = env.JINXED_AUDIT_KEY_DIR ?? DEFAULT_AUDIT_KEY_DIR;
  const sink = createS3CheckpointSink(createAuditS3Client(cfg), cfg.s3.auditBucket);
  const report = await runAuditVerification(cfg.db.adminUrl, sink, await loadVerifierKeys(keyDir), {
    requireCheckpoints: process.argv.includes('--require-checkpoints'),
  });
  const out = {
    kind: 'audit-verify',
    commit: gitSha(),
    finishedAt: new Date().toISOString(),
    database: report.scope,
    overall: report.ok ? 'PASSED' : 'FAILED',
    ...report,
  };
  const dir = env.JINXED_REPORT_DIR ?? join(process.cwd(), 'artifacts', 'test-reports');
  mkdirSync(dir, { recursive: true });
  const path = join(dir, `audit-verify-${out.commit.slice(0, 12)}.json`);
  writeFileSync(path, JSON.stringify(out, null, 2) + '\n');
  console.log(
    `audit:verify ${out.overall} — ${report.streams} streams, ${report.events} events, ` +
      `${report.checkpointsVerified} checkpoints verified, ${report.unanchoredStreams} unanchored; report: ${path}`,
  );
  for (const i of report.issues.slice(0, 50)) {
    console.log(`  ${i.code} ${i.stream}${i.sequence !== undefined ? `#${i.sequence}` : ''}`);
  }
  code = report.ok ? 0 : 1;
} catch (err) {
  console.error(`audit:verify could not run: ${(err as Error).message}`);
  code = 2;
}
process.exit(code);
