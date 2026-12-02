import type { KeyObject } from 'node:crypto';
import pg from 'pg';
import { S3Client } from '@aws-sdk/client-s3';
import type { JinxedConfig } from '@jinxed/config';
import { AUDIT_ROW_COLUMNS, rowToRecord, type AuditRow } from './chain';
import {
  createCheckpoints,
  type CheckpointSigner,
  type CheckpointSink,
  type SignedCheckpoint,
} from './checkpoint';
import { verifyAudit, type VerifyReport } from './verify';

/**
 * Operator paths (CLIs, tests): connect with the admin URL and immediately drop to the audit role
 * `jinxed_auditor` (read audit tables, append checkpoints). Nothing else is reachable through it.
 */
async function asAuditor<T>(adminUrl: string, fn: (c: pg.Client) => Promise<T>): Promise<T> {
  const c = new pg.Client({ connectionString: adminUrl });
  await c.connect();
  try {
    await c.query('BEGIN');
    await c.query('SET LOCAL ROLE jinxed_auditor');
    const out = await fn(c);
    await c.query('COMMIT');
    return out;
  } catch (e) {
    await c.query('ROLLBACK').catch(() => {});
    throw e;
  } finally {
    await c.end();
  }
}

export async function runAuditVerification(
  adminUrl: string,
  sink: CheckpointSink,
  keys: ReadonlyMap<string, KeyObject>,
  opts: { requireCheckpoints?: boolean } = {},
): Promise<VerifyReport & { scope: string }> {
  return asAuditor(adminUrl, async (c) => {
    const scope = (await c.query<{ db: string }>('SELECT current_database() AS db')).rows[0]!.db;
    const rows = await c.query<AuditRow>(
      `SELECT ${AUDIT_ROW_COLUMNS} FROM jinxed.audit_events ORDER BY stream, sequence`,
    );
    const index = await c.query<{ stream: string; sequence: string; object_key: string }>(
      'SELECT stream, sequence, object_key FROM jinxed.audit_checkpoints',
    );
    const report = await verifyAudit({
      records: rows.rows.map(rowToRecord),
      checkpointIndex: index.rows.map((r) => ({
        stream: r.stream,
        sequence: Number(r.sequence),
        objectKey: r.object_key,
      })),
      sink,
      keys,
      scope,
      requireCheckpoints: opts.requireCheckpoints ?? false,
    });
    return { ...report, scope };
  });
}

export function runCheckpoint(
  adminUrl: string,
  signer: CheckpointSigner,
  sink: CheckpointSink,
): Promise<SignedCheckpoint[]> {
  return asAuditor(adminUrl, (c) => createCheckpoints(c, signer, sink));
}

export function createAuditS3Client(cfg: JinxedConfig): S3Client {
  return new S3Client({
    endpoint: cfg.s3.endpoint,
    region: cfg.s3.region,
    forcePathStyle: true,
    credentials: { accessKeyId: cfg.s3.accessKeyId, secretAccessKey: cfg.s3.secretAccessKey },
  });
}

/** Default dev key directory (git-ignored `.data/`). */
export const DEFAULT_AUDIT_KEY_DIR = '.data/audit-keys';
