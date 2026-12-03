import { createHash } from 'node:crypto';
import { readdir, readFile } from 'node:fs/promises';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';

// Overridable for bundled deployments where import.meta.url no longer points into the package.
export const MIGRATIONS_DIR =
  process.env.JINXED_MIGRATIONS_DIR ??
  join(dirname(fileURLToPath(import.meta.url)), '..', 'migrations');
const LOCK_KEY = 0x6a696e78; // "jinx"

export interface MigrationFile {
  id: string;
  file: string;
  sql: string;
  checksum: string;
}

export async function listMigrations(dir = MIGRATIONS_DIR): Promise<MigrationFile[]> {
  const files = (await readdir(dir)).filter((f) => /^\d{4}_[a-z0-9_]+\.sql$/.test(f)).sort();
  const out: MigrationFile[] = [];
  for (const file of files) {
    const sql = await readFile(join(dir, file), 'utf8');
    out.push({
      id: file.slice(0, 4),
      file,
      sql,
      checksum: createHash('sha256').update(sql).digest('hex'),
    });
  }
  return out;
}

export interface MigrateResult {
  applied: string[];
  skipped: string[];
}

/**
 * Applies pending SQL migrations transactionally under an advisory lock.
 * Already-applied migrations whose checksum changed abort the run (immutable history).
 */
export async function migrate(
  adminUrl: string,
  opts: { appPassword?: string; dir?: string; log?: (m: string) => void } = {},
): Promise<MigrateResult> {
  const log = opts.log ?? (() => {});
  const client = new pg.Client({ connectionString: adminUrl });
  await client.connect();
  const result: MigrateResult = { applied: [], skipped: [] };
  try {
    await client.query('SELECT pg_advisory_lock($1)', [LOCK_KEY]);
    await client.query(`CREATE TABLE IF NOT EXISTS public.jinxed_schema_migrations (
      id text PRIMARY KEY, file text NOT NULL, checksum text NOT NULL,
      applied_at timestamptz NOT NULL DEFAULT now())`);
    await client.query('REVOKE ALL ON public.jinxed_schema_migrations FROM PUBLIC');
    const done = new Map<string, string>(
      (
        await client.query<{ id: string; checksum: string }>(
          'SELECT id, checksum FROM public.jinxed_schema_migrations',
        )
      ).rows.map((r) => [r.id, r.checksum]),
    );
    const files = await listMigrations(opts.dir);
    const ids = files.map((f) => f.id);
    const dup = ids.find((id, i) => ids.indexOf(id) !== i);
    if (dup) throw new Error(`duplicate migration id ${dup}`);
    const unknown = [...done.keys()].filter((id) => !ids.includes(id));
    if (unknown.length > 0) {
      throw new Error(`applied migrations missing on disk: ${unknown.join(', ')}`);
    }
    for (const m of files) {
      const prev = done.get(m.id);
      if (prev !== undefined) {
        if (prev !== m.checksum) {
          throw new Error(
            `migration ${m.file} was modified after being applied (checksum mismatch)`,
          );
        }
        result.skipped.push(m.file);
        continue;
      }
      log(`applying ${m.file}`);
      await client.query('BEGIN');
      try {
        await client.query(m.sql);
        await client.query(
          'INSERT INTO public.jinxed_schema_migrations (id, file, checksum) VALUES ($1, $2, $3)',
          [m.id, m.file, m.checksum],
        );
        await client.query('COMMIT');
        // Session settings changed by a migration must not leak into the next one.
        await client.query('RESET ROLE; RESET search_path');
        result.applied.push(m.file);
      } catch (err) {
        await client.query('ROLLBACK');
        throw new Error(`migration ${m.file} failed: ${(err as Error).message}`);
      }
    }
    if (opts.appPassword) {
      // Roles are cluster-wide while the advisory lock above is per database: migrators of two databases in the same
      // cluster (parallel test databases) can race here ("tuple concurrently updated", XX000) — retry a few times.
      for (let i = 0; ; i++) {
        try {
          await client.query(
            `ALTER ROLE jinxed_app PASSWORD ${client.escapeLiteral(opts.appPassword)}`,
          );
          break;
        } catch (err) {
          if (i >= 4 || !/tuple concurrently updated/.test((err as Error).message)) throw err;
          await new Promise((r) => setTimeout(r, 50 * (i + 1)));
        }
      }
    }
  } finally {
    await client.query('SELECT pg_advisory_unlock($1)', [LOCK_KEY]).catch(() => {});
    await client.end();
  }
  return result;
}
