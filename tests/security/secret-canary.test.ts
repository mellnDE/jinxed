import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { GetObjectCommand, ListObjectsV2Command } from '@aws-sdk/client-s3';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  createAuditS3Client,
  createS3CheckpointSink,
  loadOrCreateDevSigner,
  runCheckpoint,
} from '@jinxed/audit';
import { createLogger } from '@jinxed/observability';
import { SEED, withScope } from '@jinxed/persistence';
import { createTestApi, type TestApi } from '../support/api';
import { testConfig } from '../support/env';
import { activeProject, addMember, setAutonomy, submit } from '../support/governance';

// G03 "no secret canary appears in logs or artifacts": the fake Secret Broker mints a fresh runtime canary inside
// every secret value. A full flow (successful and failing brokered writes, artifacts, memory, audit checkpoint) runs
// on the real API/DB/S3; afterwards every sink is scanned for every canary in several encodings. A positive control
// proves the scanner would find a planted canary in each sink kind.
let api: TestApi;
let admin: pg.Client;
let keyDir: string;
let P: string;
const startedAt = new Date(Date.now() - 5_000);
const responses: string[] = [];
/** Names of secret refs (not secret values). */
const DEPLOY_REF = 'deploy-token';
const MISSING_REF = 'no-such-secret';

const encodings = (c: string) => {
  const material = `${c}-fake-dev-only`;
  return [
    c,
    Buffer.from(c).toString('hex'),
    Buffer.from(c).toString('base64'),
    Buffer.from(material).toString('base64'),
    Buffer.from(c).toString('base64url'),
    encodeURIComponent(material),
  ];
};

/** Returns every (sink, encoding) pair in which a canary appears. */
function scan(sinks: Record<string, string>, canaries: readonly string[]) {
  const hits: string[] = [];
  for (const c of canaries) {
    encodings(c).forEach((enc, i) => {
      for (const [name, text] of Object.entries(sinks)) {
        if (text.includes(enc)) hits.push(`${name}#enc${i}`);
      }
    });
  }
  return hits;
}

async function dumpDatabase(): Promise<string> {
  const tables = await admin.query<{ table_name: string }>(
    `SELECT table_name FROM information_schema.tables
      WHERE table_schema = 'jinxed' AND table_type = 'BASE TABLE' ORDER BY table_name`,
  );
  expect(tables.rows.length).toBeGreaterThan(15);
  const parts: string[] = [];
  for (const { table_name } of tables.rows) {
    const r = await admin.query(
      `SELECT row_to_json(t)::text AS j FROM jinxed.${admin.escapeIdentifier(table_name)} t`,
    );
    parts.push(...r.rows.map((x: { j: string }) => `${table_name}:${x.j}`));
  }
  return parts.join('\n');
}

async function dumpBucket(bucket: string): Promise<{ text: string; count: number }> {
  const s3 = api.objects.s3;
  const parts: string[] = [];
  let token: string | undefined;
  let count = 0;
  do {
    const page = await s3.send(
      new ListObjectsV2Command({ Bucket: bucket, ContinuationToken: token }),
    );
    for (const o of page.Contents ?? []) {
      if (!o.Key || (o.LastModified && o.LastModified < startedAt)) continue;
      const obj = await s3.send(new GetObjectCommand({ Bucket: bucket, Key: o.Key }));
      parts.push(
        `${o.Key}:${Buffer.from(await obj.Body!.transformToByteArray()).toString('latin1')}`,
      );
      count++;
    }
    token = page.IsTruncated ? page.NextContinuationToken : undefined;
  } while (token);
  return { text: parts.join('\n'), count };
}

const record = <T extends { body: string }>(r: T) => {
  responses.push(r.body);
  return r;
};

beforeAll(async () => {
  api = await createTestApi();
  admin = new pg.Client({ connectionString: api.db.adminUrl });
  await admin.connect();
  keyDir = await mkdtemp(join(tmpdir(), 'jinxed-canary-keys-'));
  P = await activeProject(api, 'Canary flow');
  await addMember(api, P, 'vera', ['project_admin']);
  await setAutonomy(
    api,
    P,
    { preset: 'supervised', externalActionScope: { enabled: true, targets: ['fake:sink'] } },
    'vera',
  );
  for (const [name, ref] of [
    ['deploy-token', 'fake://acme/canary-deploy'],
    ['other-token', 'fake://acme/canary-other'],
  ] as const) {
    api.secrets.register(ref, {
      organizationId: SEED.orgs.acme.id,
      projectId: P,
      purposes: ['fake.external_write'],
    });
    await withScope(
      api.db.appPool,
      { principalId: SEED.users.alice.id, organizationId: SEED.orgs.acme.id, projectIds: [P] },
      (q) =>
        q.query(
          `INSERT INTO jinxed.secret_refs (organization_id, project_id, name, ref, purposes, created_by)
           VALUES ($1, $2, $3, $4, '{fake.external_write}', $5)`,
          [SEED.orgs.acme.id, P, name, ref, SEED.users.alice.id],
        ),
    );
  }
}, 90_000);
afterAll(async () => {
  await admin?.end();
  await api?.close();
  if (keyDir) await rm(keyDir, { recursive: true, force: true });
});

describe('secret canary leak scan (logs, API responses, DB, audit, S3)', () => {
  it('runs the full brokered flow including failure paths', async () => {
    // successful brokered writes (two different secrets)
    for (const secretName of ['deploy-token', 'other-token']) {
      const r = record(
        await submit(api, 'alice', P, {
          action: 'fake.external_write',
          resourceId: `fake:sink/${secretName}`,
          payload: { body: 'release notes', secretName },
        }),
      );
      expect(r.statusCode, r.body).toBe(200);
    }
    // failure paths: unknown secret, out-of-scope target, idempotent replay with a different payload
    record(
      await submit(api, 'alice', P, {
        action: 'fake.external_write',
        resourceId: 'fake:sink/missing',
        payload: { body: 'x', secretName: MISSING_REF },
      }),
    );
    expect(
      record(
        await submit(api, 'alice', P, {
          action: 'fake.external_write',
          resourceId: 'fake:attacker/x',
          payload: { body: 'x', secretName: DEPLOY_REF },
        }),
      ).statusCode,
    ).toBe(403);
    const key = randomUUID();
    const body = (b: string) => ({
      action: 'fake.external_write',
      resourceId: 'fake:sink/replay',
      payload: { body: b, secretName: DEPLOY_REF },
    });
    expect(record(await submit(api, 'alice', P, body('a'), key)).statusCode).toBe(200);
    expect(record(await submit(api, 'alice', P, body('b'), key)).statusCode).toBe(409);
    // artifacts + memory written in the same project
    const up = record(
      await api.as('alice').post(`/api/v1/projects/${P}/artifacts`, {
        name: 'report.txt',
        mimeType: 'text/plain',
        classification: 'internal',
        contentBase64: Buffer.from('build finished').toString('base64'),
      }),
    );
    expect(up.statusCode, up.body).toBe(201);
    const S = randomUUID();
    const ctx = record(
      await api.as('alice').post(`/api/v1/projects/${P}/contexts`, {
        agentInstanceId: 'agent-1',
        sessionId: S,
        zone: 'A_EXECUTION',
        name: 'exec',
      }),
    );
    expect(ctx.statusCode, ctx.body).toBe(201);
    record(
      await api.as('alice').post(`/api/v1/projects/${P}/contexts/${ctx.json().id}/permissions`, {
        principalId: SEED.users.alice.id,
        access: 'read_write',
      }),
    );
    expect(
      record(
        await api.as('alice').post(`/api/v1/projects/${P}/contexts/${ctx.json().id}/entries`, {
          sessionId: S,
          zone: 'A_EXECUTION',
          content: 'deployment used the brokered token',
          provenance: { source: 'agent_output' },
        }),
      ).statusCode,
    ).toBe(201);
    record(await api.as('alice').get(`/api/v1/projects/${P}/approvals`));
    record(await api.as('alice').get(`/api/v1/projects/${P}/policy`));
    // signed checkpoints land in the audit bucket
    const { cfg } = await testConfig();
    const sink = createS3CheckpointSink(createAuditS3Client(cfg), cfg.s3.auditBucket);
    const cps = await runCheckpoint(
      api.db.adminUrl,
      await loadOrCreateDevSigner(keyDir, 'test'),
      sink,
    );
    expect(cps.length).toBeGreaterThan(0);
    // the secrets really were materialized (canaries exist) and used (HMAC proofs stored)
    // one canary per registered secret ref (material is minted at registration)
    expect(api.secrets.canariesForLeakTests().length).toBe(2);
    const proofs = await admin.query(
      'SELECT credential_proof FROM jinxed.fake_external_writes WHERE project_id = $1',
      [P],
    );
    expect(proofs.rows.length).toBe(3);
  });

  it('no canary (raw, hex, base64, base64url, url-encoded) appears in any sink', async () => {
    const canaries = api.secrets.canariesForLeakTests();
    const artifacts = await dumpBucket(api.objects.bucket);
    const audit = await dumpBucket(api.objects.auditBucket);
    expect(artifacts.count).toBeGreaterThan(0);
    expect(audit.count).toBeGreaterThan(0);
    const sinks = {
      logs: api.rawLogs.join('\n'),
      responses: responses.join('\n'),
      database: await dumpDatabase(),
      artifactBucket: artifacts.text,
      auditBucket: audit.text,
    };
    expect(sinks.logs.length).toBeGreaterThan(1000);
    expect(sinks.database).toContain('fake_external_writes:');
    expect(scan(sinks, canaries)).toEqual([]);
  });

  it('positive control: the scanner finds a planted canary in every sink kind and encoding', async () => {
    const c = api.secrets.canariesForLeakTests()[0]!;
    // DB: plant for real, through the API, into a row of this test database (project goal)
    const proj = (await api.as('alice').get(`/api/v1/projects/${P}`)).json();
    const patched = await api
      .as('alice')
      .patch(
        `/api/v1/projects/${P}`,
        { goal: `planted ${c}` },
        { 'if-match': `"${proj.version}"` },
      );
    expect(patched.statusCode, patched.body).toBe(200);
    // log sink: the real structured logger redacts the raw canary (defence in depth) but an encoded form survives
    // redaction, so the scan must look for encodings too
    const planted: string[] = [];
    const log = createLogger({ sink: (l) => planted.push(l) });
    log.info('planted', { raw: c, hex: Buffer.from(c).toString('hex') });
    expect(planted.join('')).not.toContain(c);
    const real = scan({ logs: planted.join('\n'), database: await dumpDatabase() }, [c]);
    expect(real.sort()).toEqual(['database#enc0', 'logs#enc1']);
    // and every encoding is detected in every sink kind
    const enc = encodings(c);
    for (const [i, e] of enc.entries()) {
      const hits = scan({ s3: `key:${e}`, responses: `{"x":"${e}"}` }, [c]);
      expect(hits).toEqual(expect.arrayContaining([`s3#enc${i}`, `responses#enc${i}`]));
    }
  });
});
