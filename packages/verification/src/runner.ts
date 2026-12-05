import { createHash, randomUUID } from 'node:crypto';
import { chmod, lstat, mkdir, mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type pg from 'pg';
import { RunnerCheckReport, isValid, type RunnerCheckKind } from '@jinxed/contracts';
import { isSafeRepoPath, treeDigest, type TreeFile } from '@jinxed/git-provider';
import type { ObjectStore } from '@jinxed/artifact-gateway';
import { appendAuditEvent } from '@jinxed/audit';
import type { Logger } from '@jinxed/observability';
import { withScope } from '@jinxed/persistence';
import {
  ContainerSandbox,
  sandboxEnv,
  writeFileInRoot,
  type Sandbox,
  type SandboxResult,
} from '@jinxed/worker-runtime';

export const RUNNER_PRINCIPAL_ID = '00000000-0000-4000-8000-00000000f003';

const sha256 = (b: Uint8Array | string) => createHash('sha256').update(b).digest('hex');

export interface TrustedRunnerOptions {
  pool: pg.Pool;
  store: ObjectStore;
  /** Root for the per-run scratch directories (default: OS temp dir). */
  workRoot?: string;
  /** Sandbox factory per pinned image (default: ContainerSandbox, tier `container`, `--network none`). */
  sandboxFor?: (image: string) => Sandbox;
  /**
   * Is the run's PINNED baseline image (test_baselines.runner_image) present? A run whose image is missing is left
   * due (no report: it waits and is never accepted — fail closed); default: always (the sandbox factory decides).
   */
  imageAvailable?: (image: string) => boolean;
  limits?: { wallMs?: number; cpuMs?: number; memoryMb?: number };
  logger?: Logger;
  /** Chaos hook: called after the checks ran and before the reports are persisted. */
  beforePersist?: (runId: string) => Promise<void> | void;
  /**
   * WP-10 (review round 1 B1): reads the repository tree of a Git candidate at its head from the provider (system read
   * token; `GitLifecycleService.candidateTree`). The runner re-hashes it against the run's frozen
   * candidate_tree_digest and runs the baseline against THAT tree. Without a reader (or while the provider is
   * unreadable) a Git candidate is left due — never executed against anything else, never accepted (fail closed).
   */
  gitTrees?: (o: {
    organizationId: string;
    projectId: string;
    repositoryId: string;
    headSha: string;
  }) => Promise<{ files: TreeFile[]; truncated: boolean }>;
}

export interface GitCandidateRef {
  repositoryId: string;
  headSha: string;
  treeDigest: string | null;
}

interface Check {
  name: string;
  kind: RunnerCheckKind;
  argv: string[];
}
interface BaselineFile {
  path: string;
  contentBase64: string;
  sha256: string;
}
interface Work {
  organizationId: string;
  projectId: string;
  runId: string;
  candidateDigest: string;
  baselineHash: string;
  image: string;
  checks: Check[];
  files: BaselineFile[];
  tampered: boolean;
  /** The Git commit of the candidate (server-derived at freeze), or null for an artifact-only candidate. */
  git: GitCandidateRef | null;
  done: Set<string>;
  artifacts: {
    ref: string;
    versionId: string;
    sha256: string;
    name: string;
    objectKey: string | null;
  }[];
}

/**
 * Trusted deterministic runner (WP-08, spec §9.4). The ONLY producer of test/build/lint/security/license/policy
 * results: it runs the PROTECTED baseline checks (immutable `test_baselines`, frozen by hash in the run) against the
 * EXACT candidate bytes (re-hashed from object storage) inside the container sandbox (`--network none`, read-only
 * root, unprivileged). The candidate is mounted read-write at `/workspace/candidate`, the baseline read-only at
 * `/opt/jinxed` — a candidate can neither replace nor edit the tests. Each report carries the ACTUAL exit code, the
 * candidate digest, the artifact hashes and the baseline hash; the database refuses any other binding and any
 * writer but the runner principal. Worker-reported results are never consulted.
 *
 * Crash safety: the checks of one run are persisted in ONE transaction with insert-if-absent semantics; a crash before
 * the commit loses nothing but time (the run is still due and is re-run), a crash after it is a no-op re-run.
 */
export class TrustedRunner {
  readonly #id = randomUUID();
  constructor(private readonly o: TrustedRunnerOptions) {}

  async dueRuns(
    limit = 10,
  ): Promise<{ organizationId: string; projectId: string; runId: string }[]> {
    return withScope(this.o.pool, { principalId: RUNNER_PRINCIPAL_ID }, async (q) =>
      (
        await q.query<{ o_organization_id: string; o_project_id: string; o_run_id: string }>(
          'SELECT o_organization_id, o_project_id, o_run_id FROM jinxed.runner_due_runs($1)',
          [limit],
        )
      ).rows.map((r) => ({
        organizationId: r.o_organization_id,
        projectId: r.o_project_id,
        runId: r.o_run_id,
      })),
    );
  }

  /** One pass over the due runs; returns the number of runs whose reports were persisted. */
  async runOnce(limit = 10): Promise<number> {
    let n = 0;
    for (const d of await this.dueRuns(limit)) {
      try {
        if (await this.runOne(d.organizationId, d.projectId, d.runId)) n++;
      } catch (err) {
        this.o.logger?.warn('runner.run_failed', { runId: d.runId, err });
      }
    }
    return n;
  }

  #scope(organizationId: string, projectId: string) {
    return { principalId: RUNNER_PRINCIPAL_ID, organizationId, projectIds: [projectId] };
  }

  async #load(organizationId: string, projectId: string, runId: string): Promise<Work | null> {
    return withScope(this.o.pool, this.#scope(organizationId, projectId), async (q) => {
      const r = await q.query<{
        candidate_digest: string | null;
        candidate_attempt_id: string | null;
        test_baseline_hash: string | null;
        candidate: {
          artifacts?: { ref: string; versionId: string; sha256: string; name: string }[];
          git?: unknown;
        } | null;
        candidate_repository_id: string | null;
        candidate_head_sha: string | null;
        candidate_tree_digest: string | null;
        status: string;
        checks: Check[];
        files: BaselineFile[];
        runner_image: string;
        recomputed: string;
      }>(
        `SELECT v.candidate_digest, v.candidate_attempt_id, v.test_baseline_hash, v.candidate, v.status, b.checks, b.files, b.runner_image,
           v.candidate_repository_id, v.candidate_head_sha, v.candidate_tree_digest,
           jinxed.test_baseline_digest(b.checks, b.files, b.runner_image) AS recomputed
         FROM jinxed.verification_runs v JOIN jinxed.test_baselines b ON b.id = v.test_baseline_id
         WHERE v.organization_id = $1 AND v.project_id = $2 AND v.id = $3`,
        [organizationId, projectId, runId],
      );
      const row = r.rows[0];
      if (!row || row.status !== 'OPEN' || !row.candidate_digest || !row.test_baseline_hash)
        return null;
      // Protected baseline: the stored rows must still hash to the value frozen in the run, file by file too.
      const tampered =
        row.recomputed !== row.test_baseline_hash ||
        row.files.some((f) => sha256(Buffer.from(f.contentBase64, 'base64')) !== f.sha256);
      const arts = row.candidate?.artifacts ?? [];
      const objs = await q.query<{
        o_version_id: string;
        o_sha256: string;
        o_object_key: string;
        o_state: string;
      }>(
        `SELECT o_version_id, o_sha256, o_object_key, o_state
         FROM jinxed.verification_artifact_objects($1, $2, $3, $4::uuid[])`,
        [organizationId, projectId, row.candidate_attempt_id, arts.map((a) => a.versionId)],
      );
      const byId = new Map(objs.rows.map((o) => [o.o_version_id, o]));
      const done = await q.query<{ check_name: string }>(
        'SELECT check_name FROM jinxed.runner_reports WHERE run_id = $1 AND candidate_digest = $2',
        [runId, row.candidate_digest],
      );
      return {
        organizationId,
        projectId,
        runId,
        candidateDigest: row.candidate_digest,
        baselineHash: row.test_baseline_hash,
        image: row.runner_image,
        checks: row.checks,
        files: row.files,
        tampered,
        // the DB-derived binding decides (never the candidate JSON); a candidate that names a Git commit without the
        // DB binding is treated as a Git candidate with no digest → integrity failure
        git:
          row.candidate_head_sha && row.candidate_repository_id
            ? {
                repositoryId: row.candidate_repository_id,
                headSha: row.candidate_head_sha,
                treeDigest: row.candidate_tree_digest,
              }
            : row.candidate?.git
              ? { repositoryId: '', headSha: '', treeDigest: null }
              : null,
        done: new Set(done.rows.map((d) => d.check_name)),
        artifacts: arts.map((a) => {
          const o = byId.get(a.versionId);
          return {
            ...a,
            objectKey:
              o && o.o_state === 'released' && o.o_sha256 === a.sha256 ? o.o_object_key : null,
          };
        }),
      };
    });
  }

  async runOne(organizationId: string, projectId: string, runId: string): Promise<boolean> {
    const w = await this.#load(organizationId, projectId, runId);
    if (!w) return false;
    const pending = w.checks.filter((c) => !w.done.has(c.name));
    if (pending.length === 0) return false;
    if (this.o.imageAvailable && !this.o.imageAvailable(w.image)) {
      this.o.logger?.warn('runner.image_unavailable', { runId, image: w.image });
      return false;
    }
    const reports: RunnerCheckReport[] = [];
    const base = {
      schemaVersion: 1 as const,
      runId,
      candidateDigest: w.candidateDigest,
      artifactHashes: w.artifacts.map((a) => ({ ref: a.ref, sha256: a.sha256 })),
      baselineHash: w.baselineHash,
      runnerImage: w.image,
    };
    const refused = (termination: string) =>
      pending.map((c) => ({
        ...base,
        check: { name: c.name, kind: c.kind },
        exitCode: null,
        termination,
        durationMs: 0,
        outputDigest: sha256(''),
      }));
    // B1: a Git candidate is the TREE at the pushed head — read from the provider, re-hashed against the frozen digest
    let tree: TreeFile[] | null = null;
    let gitFailure = false;
    if (w.git && !w.tampered) {
      if (!w.git.treeDigest) gitFailure = true;
      else if (!this.o.gitTrees) {
        this.o.logger?.warn('runner.git_tree_reader_missing', { runId });
        return false;
      } else {
        let t: { files: TreeFile[]; truncated: boolean };
        try {
          t = await this.o.gitTrees({
            organizationId,
            projectId,
            repositoryId: w.git.repositoryId,
            headSha: w.git.headSha,
          });
        } catch (err) {
          this.o.logger?.warn('runner.git_tree_unavailable', { runId, err });
          return false; // provider unreadable: the run stays due (never accepted meanwhile)
        }
        let digest: string | null = null;
        try {
          digest = t.truncated ? null : treeDigest(t.files);
        } catch {
          digest = null;
        }
        if (digest !== w.git.treeDigest || t.files.some((f) => !isSafeRepoPath(f.path))) {
          gitFailure = true;
        } else {
          tree = t.files;
        }
      }
    }
    if (w.tampered) {
      reports.push(...refused('baseline_tampered'));
    } else if (gitFailure) {
      reports.push(...refused('candidate_integrity_failure'));
    } else {
      // exact candidate bytes, re-hashed (never the worker's word)
      const bytes = new Map<string, Uint8Array>();
      let integrity = true;
      for (const a of w.artifacts) {
        const b = a.objectKey ? await this.o.store.get(a.objectKey) : null;
        if (!b || sha256(b) !== a.sha256) {
          integrity = false;
          break;
        }
        bytes.set(a.versionId, b);
      }
      const baselineNames = new Set(w.files.map((f) => f.path.split('/').pop()!));
      const shadowing = w.artifacts.some((a) => baselineNames.has(a.name));
      // two candidate artifacts with one name would overwrite each other in `candidate/` (the service refuses such
      // a candidate at freeze — review round 1, minor a; this is the runner's own fail-closed check)
      const duplicate = new Set(w.artifacts.map((a) => a.name)).size !== w.artifacts.length;
      if (!integrity || duplicate) reports.push(...refused('candidate_integrity_failure'));
      else if (shadowing) reports.push(...refused('protected_path_modified'));
      else reports.push(...(await this.#execute(w, pending, bytes, base, tree)));
    }
    for (const r of reports) {
      if (!isValid(RunnerCheckReport, r)) throw new Error('runner produced an invalid report');
    }
    await this.o.beforePersist?.(runId);
    return withScope(this.o.pool, this.#scope(organizationId, projectId), async (q) => {
      let inserted = 0;
      for (const r of reports) {
        const x = await q.query(
          `INSERT INTO jinxed.runner_reports (organization_id, project_id, run_id, report, report_hash, check_name,
             check_kind, termination, candidate_digest, baseline_hash, created_by)
           VALUES ($1, $2, $3, $4, '', '', '', '', '', '', $5)
           ON CONFLICT (run_id, candidate_digest, check_name) DO NOTHING`,
          [organizationId, projectId, runId, JSON.stringify(r), RUNNER_PRINCIPAL_ID],
        );
        inserted += x.rowCount ?? 0;
      }
      await appendAuditEvent(q, {
        stream: { kind: 'project', organizationId, projectId },
        actorId: RUNNER_PRINCIPAL_ID,
        action: 'verification.runner_report',
        resourceId: `verification_run:${runId}`,
        decision: reports.some((r) => r.termination !== 'exited') ? 'DENY' : 'SUCCEEDED',
        reasonCodes: [...new Set(reports.map((r) => r.termination.toUpperCase()))].slice(0, 10),
        correlationId: null,
        payload: {
          checks: reports.map((r) => ({
            name: r.check.name,
            exitCode: r.exitCode,
            termination: r.termination,
          })),
          candidateDigest: w.candidateDigest,
          baselineHash: w.baselineHash,
          ...(w.git ? { headSha: w.git.headSha, treeDigest: w.git.treeDigest } : {}),
        },
      });
      return inserted > 0;
    });
  }

  async #execute(
    w: Work,
    checks: Check[],
    bytes: Map<string, Uint8Array>,
    base: Omit<
      RunnerCheckReport,
      'check' | 'exitCode' | 'termination' | 'durationMs' | 'outputDigest'
    >,
    tree: TreeFile[] | null,
  ): Promise<RunnerCheckReport[]> {
    const sandbox = this.o.sandboxFor
      ? this.o.sandboxFor(w.image)
      : new ContainerSandbox({ image: w.image, group: 'jinxed-runner' });
    sandbox.bind?.(this.#id);
    const out: RunnerCheckReport[] = [];
    for (const c of checks) {
      // fresh workspace per check: no state leaks between checks; baseline in the READ-ONLY tools mount
      const root = await mkdtemp(join(this.o.workRoot ?? tmpdir(), 'jx-runner-'));
      try {
        const ws = join(root, 'ws');
        const tools = join(root, 'baseline');
        await mkdir(ws, { mode: 0o777 });
        await mkdir(tools, { mode: 0o755 });
        // Git candidate (B1): the verified tree IS the candidate (`/workspace/candidate`), the attempt's artifacts sit
        // beside it (`/workspace/artifacts`). Artifact-only candidates keep the WP-08 layout.
        if (tree) {
          await mkdir(join(ws, 'candidate'), { mode: 0o777 });
          for (const f of tree) {
            await writeFileInRoot(
              ws,
              `candidate/${f.path}`,
              Buffer.from(f.contentBase64, 'base64'),
              {
                mkdirs: true,
                mode: 0o644,
              },
            );
          }
        }
        for (const a of w.artifacts) {
          await writeFileInRoot(
            ws,
            `${tree ? 'artifacts' : 'candidate'}/${a.name}`,
            Buffer.from(bytes.get(a.versionId)!),
            { mkdirs: true, mode: 0o644 },
          );
        }
        for (const f of w.files) {
          await writeFileInRoot(tools, f.path, Buffer.from(f.contentBase64, 'base64'), {
            mkdirs: true,
            mode: 0o644,
          });
        }
        // readable by the unprivileged sandbox user (we created every entry; links are never followed)
        await openTree(ws);
        await openTree(tools);
        const started = Date.now();
        let r: SandboxResult;
        try {
          r = await sandbox.run(
            {
              argv: c.argv,
              cwd: '',
              env: sandboxEnv({
                JINXED_AGENT_CANDIDATE_DIR: '/workspace/candidate',
                ...(tree ? { JINXED_AGENT_ARTIFACTS_DIR: '/workspace/artifacts' } : {}),
              }),
              network: { mode: 'none' },
              limits: {
                wallMs: this.o.limits?.wallMs ?? 60_000,
                cpuMs: this.o.limits?.cpuMs ?? 30_000,
                memoryMb: this.o.limits?.memoryMb ?? 256,
                outputBytes: 65_536,
              },
            },
            { workspaceDir: ws, toolsDir: tools },
          );
        } catch (err) {
          this.o.logger?.warn('runner.sandbox_failed', { runId: w.runId, check: c.name, err });
          r = {
            exitCode: -1,
            stdout: '',
            stderr: '',
            trust: 'untrusted',
            termination: 'failed_to_start',
          };
        }
        const termination = r.termination ?? 'exited';
        out.push({
          ...base,
          check: { name: c.name, kind: c.kind },
          exitCode:
            termination === 'exited' &&
            Number.isInteger(r.exitCode) &&
            r.exitCode >= 0 &&
            r.exitCode <= 255
              ? r.exitCode
              : null,
          termination,
          durationMs: Math.max(0, Date.now() - started),
          outputDigest: sha256(`${r.stdout}\u0000${r.stderr}`),
        });
      } finally {
        await rm(root, { recursive: true, force: true });
      }
    }
    return out;
  }
}

async function openTree(dir: string): Promise<void> {
  await chmod(dir, 0o755);
  for (const e of await readdir(dir)) {
    const p = join(dir, e);
    const st = await lstat(p);
    if (st.isSymbolicLink()) continue;
    if (st.isDirectory()) await openTree(p);
    else if (st.isFile()) await chmod(p, 0o644);
  }
}

/** Runner control loop (scheduler process or a dedicated runner host). State lives in Postgres only. */
export class RunnerLoop {
  #timer: NodeJS.Timeout | null = null;
  #busy = false;
  constructor(
    private readonly runner: TrustedRunner,
    private readonly opts: { logger?: Logger } = {},
  ) {}

  start(intervalMs: number): void {
    if (this.#timer) return;
    this.#timer = setInterval(() => {
      if (this.#busy) return;
      this.#busy = true;
      this.runner
        .runOnce()
        .catch((err) => this.opts.logger?.error('runner.tick_failed', { err }))
        .finally(() => {
          this.#busy = false;
        });
    }, intervalMs);
  }

  async stop(): Promise<void> {
    if (this.#timer) clearInterval(this.#timer);
    this.#timer = null;
    while (this.#busy) await new Promise((r) => setTimeout(r, 20));
  }
}
