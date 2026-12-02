// `pnpm audit:checkpoint` — signs the current head of every audit stream and writes the checkpoint to the separate
// audit bucket (+ index row). Dev/test key custody only; the production profile refuses (ADR-0017).
import { loadConfig, loadEnv } from '@jinxed/config';
import {
  DEFAULT_AUDIT_KEY_DIR,
  createAuditS3Client,
  createS3CheckpointSink,
  loadOrCreateDevSigner,
  runCheckpoint,
} from '../index';

try {
  const env = await loadEnv();
  const cfg = loadConfig(env);
  if (!cfg.db.adminUrl) throw new Error('JINXED_DB_ADMIN_URL is required');
  const signer = await loadOrCreateDevSigner(
    env.JINXED_AUDIT_KEY_DIR ?? DEFAULT_AUDIT_KEY_DIR,
    cfg.profile,
  );
  const sink = createS3CheckpointSink(createAuditS3Client(cfg), cfg.s3.auditBucket);
  const made = await runCheckpoint(cfg.db.adminUrl, signer, sink);
  console.log(`audit:checkpoint wrote ${made.length} checkpoint(s) with key ${signer.keyId}`);
  process.exit(0);
} catch (err) {
  console.error(`audit:checkpoint failed: ${(err as Error).message}`);
  process.exit(1);
}
