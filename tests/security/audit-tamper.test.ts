import { execFile } from 'node:child_process';
import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  AUDIT_ROW_COLUMNS,
  createAuditS3Client,
  createS3CheckpointSink,
  loadOrCreateDevSigner,
  loadVerifierKeys,
  rowToRecord,
  runAuditVerification,
  runCheckpoint,
  type AuditRow,
} from '@jinxed/audit';
import { AuditEvent, isValid } from '@jinxed/contracts';
import { withScope } from '@jinxed/persistence';
import { createTestApi, SEED, type TestApi } from '../support/api';
import { testConfig } from '../support/env';

// G03 "audit mutation is detectable" (ADR-0009/ADR-0017): append-only rights, chain linkage in the DB, recomputation
// and signed checkpoints in the separate audit bucket. Tampering is done the way an insider would: as the DB
// superuser with triggers disabled (session_replication_role = replica).
const run = promisify(execFile);
const root = join(import.meta.dirname, '..', '..');
let api: TestApi;
let keyDir: string;
let admin: pg.Client;
const P = SEED.projects.acmeResearch.id;
const A = SEED.orgs.acme.id;

async function verify(requireCheckpoints = false) {
  const { cfg } = await testConfig();
  const sink = createS3CheckpointSink(createAuditS3Client(cfg), cfg.s3.auditBucket);
  return runAuditVerification(api.db.adminUrl, sink, await loadVerifierKeys(keyDir), {
    requireCheckpoints,
  });
}

async function checkpoint() {
  const { cfg } = await testConfig();
  const sink = createS3CheckpointSink(createAuditS3Client(cfg), cfg.s3.auditBucket);
  return runCheckpoint(api.db.adminUrl, await loadOrCreateDevSigner(keyDir, 'test'), sink);
}

async function cli(): Promise<{ code: number; out: string }> {
  try {
    const r = await run(
      join(root, 'node_modules', '.bin', 'tsx'),
      [join(root, 'packages/audit/src/cli/verify.ts')],
      {
        cwd: root,
        env: {
          ...process.env,
          JINXED_PROFILE: 'test',
          JINXED_DB_ADMIN_URL: api.db.adminUrl,
          JINXED_AUDIT_KEY_DIR: keyDir,
          JINXED_REPORT_DIR: keyDir,
        },
      },
    );
    return { code: 0, out: r.stdout };
  } catch (e) {
    const err = e as { code: number; stdout: string };
    return { code: err.code, out: err.stdout };
  }
}

/** Runs fn as the superuser with triggers disabled (insider tamper). */
async function tamper(fn: (c: pg.Client) => Promise<unknown>) {
  await admin.query('SET session_replication_role = replica');
  try {
    await fn(admin);
  } finally {
    await admin.query('SET session_replication_role = origin');
  }
}

async function streamRows(stream: string): Promise<AuditRow[]> {
  return (
    await admin.query<AuditRow>(
      `SELECT ${AUDIT_ROW_COLUMNS} FROM jinxed.audit_events WHERE stream = $1 ORDER BY sequence`,
      [stream],
    )
  ).rows;
}

beforeAll(async () => {
  api = await createTestApi();
  keyDir = await mkdtemp(join(tmpdir(), 'jinxed-audit-keys-'));
  admin = new pg.Client({ connectionString: api.db.adminUrl });
  await admin.connect();
  const alice = api.as('alice');
  for (const goal of ['g1', 'g2', 'g3']) {
    const cur = (await alice.get(`/api/v1/projects/${P}`)).json();
    expect(
      (await alice.patch(`/api/v1/projects/${P}`, { goal }, { 'if-match': `${cur.version}` }))
        .statusCode,
    ).toBe(200);
  }
});
afterAll(async () => {
  await admin?.end();
  await api?.close();
  await rm(keyDir, { recursive: true, force: true });
});

describe('audit store rights (append-only)', () => {
  it('WP-02 mutations are in the project chain and conform to the AuditEvent contract', async () => {
    const rows = await streamRows(`project:${P}`);
    expect(rows.length).toBeGreaterThanOrEqual(3);
    expect(rows.map((r) => Number(r.sequence))).toEqual(rows.map((_, i) => i + 1));
    for (const r of rows) {
      expect(r.action).toBe('project.update');
      expect(isValid(AuditEvent, rowToRecord(r))).toBe(true);
    }
  });

  it('the runtime role can neither UPDATE nor DELETE nor TRUNCATE audit events', async () => {
    const scope = { principalId: SEED.users.alice.id, organizationId: A, projectIds: [P] };
    for (const sql of [
      `UPDATE jinxed.audit_events SET decision = 'ALLOW'`,
      'DELETE FROM jinxed.audit_events',
      'TRUNCATE jinxed.audit_events',
    ]) {
      await expect(withScope(api.db.appPool, scope, (q) => q.query(sql))).rejects.toMatchObject({
        code: '42501',
      });
    }
  });

  it('even the owner/superuser is blocked by the append-only trigger', async () => {
    await expect(admin.query(`UPDATE jinxed.audit_events SET decision = 'ALLOW'`)).rejects.toThrow(
      /append-only/,
    );
    await expect(admin.query('DELETE FROM jinxed.audit_events')).rejects.toThrow(/append-only/);
    await expect(admin.query('TRUNCATE jinxed.audit_events')).rejects.toThrow(/append-only/);
  });

  it('a forged link (wrong prev_hash or sequence) is rejected by the database', async () => {
    const scope = { principalId: SEED.users.alice.id, organizationId: A, projectIds: [P] };
    await expect(
      withScope(api.db.appPool, scope, (q) =>
        q.query(
          `INSERT INTO jinxed.audit_events (id, stream, sequence, organization_id, project_id, occurred_at, actor_id,
             action, resource_id, decision, prev_hash, event_hash)
           VALUES (gen_random_uuid(), $1, 1, $2, $3, now(), $4, 'project.update', 'x:1', 'ALLOW', $5, $5)`,
          [`project:${P}`, A, P, SEED.users.alice.id, '0'.repeat(64)],
        ),
      ),
    ).rejects.toThrow(/linkage/);
  });

  it('a principal cannot write into a foreign project stream or as another actor', async () => {
    const own = { principalId: SEED.users.bob.id, organizationId: A, projectIds: [P] };
    // bob is not a member: the head function refuses and RLS refuses the insert
    await expect(
      withScope(api.db.appPool, { principalId: SEED.users.bob.id }, (q) =>
        q.query('SELECT * FROM jinxed.audit_stream_head($1)', [`project:${P}`]),
      ),
    ).rejects.toThrow(/not found/);
    // even with a correct link (so the linkage trigger passes) and a forged scope, RLS refuses another actor
    const head = (await streamRows(`project:${P}`)).at(-1)!;
    await expect(
      withScope(api.db.appPool, own, (q) =>
        q.query(
          `INSERT INTO jinxed.audit_events (id, stream, sequence, organization_id, project_id, occurred_at, actor_id,
             action, resource_id, decision, prev_hash, event_hash)
           VALUES (gen_random_uuid(), $1, $5, $2, $3, now(), $4, 'project.update', 'x:1', 'ALLOW', $6, $6)`,
          [`project:${P}`, A, P, SEED.users.alice.id, Number(head.sequence) + 1, head.event_hash],
        ),
      ),
    ).rejects.toMatchObject({ code: '42501' });
  });
});

describe('verification and tamper detection', () => {
  it('intact store verifies; CLI exits 0', async () => {
    const r = await verify();
    expect(r.issues).toEqual([]);
    expect(r.ok).toBe(true);
    const c = await cli();
    expect(c.code, c.out).toBe(0);
    const file = (await readdir(keyDir)).find((f) => f.startsWith('audit-verify'))!;
    const report = JSON.parse(await readFile(join(keyDir, file), 'utf8'));
    expect(report.overall).toBe('PASSED');
  });

  it('UPDATE of a hashed field is detected (library + CLI exit 1)', async () => {
    const [row] = await streamRows(`project:${P}`);
    await tamper((c) =>
      c.query(`UPDATE jinxed.audit_events SET payload_digest = $2 WHERE id = $1`, [
        row!.id,
        'f'.repeat(64),
      ]),
    );
    const r = await verify();
    expect(r.issues).toContainEqual({ code: 'HASH_MISMATCH', stream: `project:${P}`, sequence: 1 });
    const c = await cli();
    expect(c.code).toBe(1);
    expect(c.out).toContain('HASH_MISMATCH');
    await tamper((c2) =>
      c2.query(`UPDATE jinxed.audit_events SET payload_digest = $2 WHERE id = $1`, [
        row!.id,
        row!.payload_digest,
      ]),
    );
    expect((await verify()).ok).toBe(true);
  });

  it('a deleted middle row is detected', async () => {
    const rows = await streamRows(`project:${P}`);
    const victim = rows[1]!;
    await tamper((c) => c.query('DELETE FROM jinxed.audit_events WHERE id = $1', [victim.id]));
    const codes = (await verify()).issues.map((i) => i.code);
    expect(codes).toContain('SEQUENCE_GAP');
    expect(codes).toContain('PREV_HASH_MISMATCH');
    expect((await cli()).code).toBe(1);
    await tamper((c) =>
      c.query(
        `INSERT INTO jinxed.audit_events (${AUDIT_ROW_COLUMNS}) SELECT ${AUDIT_ROW_COLUMNS} FROM json_populate_record(NULL::jinxed.audit_events, $1)`,
        [JSON.stringify(victim)],
      ),
    );
    expect((await verify()).ok).toBe(true);
  });

  it('reordering events (swapped sequence numbers) is detected', async () => {
    const rows = await streamRows(`project:${P}`);
    const [a, b] = [rows[0]!, rows[1]!];
    await tamper(async (c) => {
      await c.query('UPDATE jinxed.audit_events SET sequence = 999999999 WHERE id = $1', [a.id]);
      await c.query('UPDATE jinxed.audit_events SET sequence = $2 WHERE id = $1', [
        b.id,
        a.sequence,
      ]);
      await c.query('UPDATE jinxed.audit_events SET sequence = $2 WHERE id = $1', [
        a.id,
        b.sequence,
      ]);
    });
    expect((await verify()).ok).toBe(false);
    expect((await cli()).code).toBe(1);
    await tamper(async (c) => {
      await c.query('UPDATE jinxed.audit_events SET sequence = 999999999 WHERE id = $1', [a.id]);
      await c.query('UPDATE jinxed.audit_events SET sequence = $2 WHERE id = $1', [
        b.id,
        b.sequence,
      ]);
      await c.query('UPDATE jinxed.audit_events SET sequence = $2 WHERE id = $1', [
        a.id,
        a.sequence,
      ]);
    });
    expect((await verify()).ok).toBe(true);
  });

  it('a truncated tail or a fully recomputed history is detected through the signed checkpoint', async () => {
    const made = await checkpoint();
    expect(made.length).toBeGreaterThan(0);
    const anchored = await verify(true);
    expect(anchored.issues).toEqual([]);
    expect(anchored.checkpointsVerified).toBeGreaterThanOrEqual(made.length);
    // checkpoint objects are write-once
    expect((await checkpoint()).length).toBe(0);

    const rows = await streamRows(`project:${P}`);
    const tail = rows[rows.length - 1]!;
    await tamper((c) => c.query('DELETE FROM jinxed.audit_events WHERE id = $1', [tail.id]));
    // the remaining chain is internally consistent — only the checkpoint reveals the truncation
    const r = await verify();
    expect(r.issues.map((i) => i.code)).toEqual(['CHECKPOINT_BEYOND_CHAIN']);
    expect((await cli()).code).toBe(1);
    await tamper((c) =>
      c.query(
        `INSERT INTO jinxed.audit_events (${AUDIT_ROW_COLUMNS}) SELECT ${AUDIT_ROW_COLUMNS} FROM json_populate_record(NULL::jinxed.audit_events, $1)`,
        [JSON.stringify(tail)],
      ),
    );
    expect((await verify(true)).ok).toBe(true);
  });
});

describe('denials are audited (WP-02 left them in logs only)', () => {
  it('NOT_VISIBLE goes to the principal stream, ROLE_REQUIRED to the project stream', async () => {
    const vera = api.as('vera');
    expect((await vera.get(`/api/v1/projects/${P}`)).statusCode).toBe(404);
    const arno = api.as('arno');
    expect(
      (await arno.patch(`/api/v1/projects/${P}`, { goal: 'x' }, { 'if-match': '1' })).statusCode,
    ).toBe(403);
    const veraRows = await streamRows(`principal:${SEED.users.vera.id}`);
    expect(veraRows.at(-1)).toMatchObject({
      decision: 'DENY',
      reason_codes: ['AUTHZ_NOT_VISIBLE'],
      organization_id: null,
      project_id: null,
    });
    const projectRows = await streamRows(`project:${P}`);
    expect(projectRows.at(-1)).toMatchObject({
      decision: 'DENY',
      actor_id: SEED.users.arno.id,
      reason_codes: ['AUTHZ_ROLE_REQUIRED'],
    });
    expect((await verify()).ok).toBe(true);
  });
});
