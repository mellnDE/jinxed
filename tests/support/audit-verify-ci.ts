// `pnpm audit:verify:ci` (ci:check step `audit:verify`, review WP-03 #4): a NON-VACUOUS verifier run. A fresh, migrated
// and seeded test database receives a real audit flow through the API (project mutations in two project streams,
// denials in a principal stream, a brokered action), every stream is checkpointed with a temporary dev key, and the
// verifier CLI then runs against that database with --require-checkpoints --min-streams=3. Exit code = the CLI's.
import { execFile } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  createAuditS3Client,
  createS3CheckpointSink,
  loadOrCreateDevSigner,
  runCheckpoint,
} from '@jinxed/audit';
import { createTestApi, SEED, type TestApi } from './api';
import { testConfig } from './env';
import { validProfile } from './profiles';

const root = join(import.meta.dirname, '..', '..');

function must(ok: boolean, what: string): void {
  if (!ok) throw new Error(`audit flow step failed: ${what}`);
}

async function flow(api: TestApi): Promise<void> {
  const alice = api.as('alice');
  for (const name of ['Audit evidence A', 'Audit evidence B']) {
    const r = await alice.post(`/api/v1/workspaces/${SEED.workspaces.acme.id}/projects`, {
      name,
      goal: 'audit evidence',
    });
    must(r.statusCode === 201, `create ${name}: ${r.statusCode}`);
    const id = r.json().id as string;
    const o = await alice.patch(`/api/v1/projects/${id}/orchestration`, validProfile, {
      'if-match': '0',
    });
    must(o.statusCode === 200, `orchestration ${name}: ${o.statusCode}`);
    const act = await alice.post(`/api/v1/projects/${id}/activate`, undefined, {
      'if-match': `"${(await alice.get(`/api/v1/projects/${id}`)).json().version}"`,
    });
    must(act.statusCode === 200, `activate ${name}: ${act.statusCode}`);
    const noop = await alice.post(`/api/v1/projects/${id}/actions`, {
      action: 'internal.noop',
      resourceId: 'internal:evidence',
      payload: {},
    });
    must(noop.statusCode === 200, `internal.noop ${name}: ${noop.statusCode}`);
    // a non-member probing the project → denial in vera's principal stream
    must((await api.as('vera').get(`/api/v1/projects/${id}`)).statusCode === 404, 'vera probe');
  }
}

async function main(): Promise<number> {
  const api = await createTestApi();
  const keyDir = await mkdtemp(join(tmpdir(), 'jinxed-audit-ci-'));
  try {
    await flow(api);
    const { cfg } = await testConfig();
    const sink = createS3CheckpointSink(createAuditS3Client(cfg), cfg.s3.auditBucket);
    const made = await runCheckpoint(
      api.db.adminUrl,
      await loadOrCreateDevSigner(keyDir, 'test'),
      sink,
    );
    must(made.length >= 3, `checkpoints: ${made.length}`);
    return await new Promise<number>((resolve) => {
      const child = execFile(
        join(root, 'node_modules', '.bin', 'tsx'),
        [
          join(root, 'packages/audit/src/cli/verify.ts'),
          '--require-checkpoints',
          '--min-streams=3',
        ],
        {
          cwd: root,
          env: {
            ...process.env,
            JINXED_PROFILE: 'test',
            JINXED_DB_ADMIN_URL: api.db.adminUrl,
            JINXED_AUDIT_KEY_DIR: keyDir,
          },
        },
        (err) => resolve(err ? ((err as { code?: number }).code ?? 1) : 0),
      );
      child.stdout?.pipe(process.stdout);
      child.stderr?.pipe(process.stderr);
    });
  } finally {
    await api.close();
    await rm(keyDir, { recursive: true, force: true });
  }
}

main().then(
  (code) => process.exit(typeof code === 'number' ? code : 1),
  (err: unknown) => {
    console.error(`audit:verify:ci could not run: ${(err as Error).message}`);
    process.exit(2);
  },
);
