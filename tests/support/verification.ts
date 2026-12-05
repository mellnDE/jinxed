import type pg from 'pg';
import { withScope } from '@jinxed/persistence';
import { ArtifactGateway, FakeScanner } from '@jinxed/artifact-gateway';
import type { Lease, LeaseRef, TaskEngine, TaskRow } from '@jinxed/task-engine';
import { VerificationService } from '@jinxed/verification';
import type { TestApi } from './api';
import { ACME, adminQuery, asSystem, createAgent, inScope, testWorkerOf } from './tasks';

/**
 * WP-08 test helpers for the ENGINE-level suites (no HTTP worker): a subject's output artifact is uploaded through the
 * real ArtifactGateway bound to the attempt session, and the independent reviewers are in-process FAKE agents (test
 * principals) that lease the verification tasks through the real engine and report a proposal exactly like the
 * gateway stores it (`result.output.proposal`). The verification service, the DB guards and the blind lock are the
 * production code; only the reviewers' "reasoning" is a deterministic fixture.
 */
export async function uploadOutput(
  api: TestApi,
  principalId: string,
  projectId: string,
  lease: LeaseRef,
  name = 'result.txt',
  content = 'deterministic output',
): Promise<string> {
  const gw = new ArtifactGateway(api.objects.store, new FakeScanner());
  // the gateway's lease scope: the attempt session (zone A) + the worker session of the test worker
  const w = testWorkerOf(principalId);
  const v = await withScope(
    api.db.appPool,
    {
      principalId,
      organizationId: ACME,
      projectIds: [projectId],
      session: { sessionId: lease.attemptId, zone: 'A_EXECUTION' },
      ...(w ? { workerSessionId: w.sessionId } : {}),
    },
    (q) =>
      gw.upload(
        { q, organizationId: ACME, projectId, principalId, correlationId: null },
        {
          name,
          mimeType: 'text/plain',
          classification: 'internal',
          bytes: new Uint8Array(Buffer.from(content)),
          attempt: { taskId: lease.taskId, attemptId: lease.attemptId },
        },
      ),
  );
  return v.ref;
}

/** Runs an executor attempt to VERIFYING with one real output artifact (engine path). */
export async function executeWithOutput(
  api: TestApi,
  engine: TaskEngine,
  principalId: string,
  projectId: string,
  lease: Lease,
  summary = 'done',
): Promise<string> {
  const pool = api.db.appPool;
  await inScope(pool, principalId, projectId, (s) => engine.start(s, lease));
  const ref = await uploadOutput(api, principalId, projectId, lease);
  const r = await inScope(pool, principalId, projectId, (s) =>
    engine.reportSuccess(s, lease, {
      output: { summary, artifacts: [ref] },
      criteria: [true, true],
    }),
  );
  if (r.status !== 'applied') throw new Error(`report not applied: ${r.status}`);
  return ref;
}

export type ReviewerBehaviour = {
  /** adversarial verdict for every criterion (default: supported with the candidate's artifact refs) */
  adversarial?: 'supported' | 'contradicted' | 'insufficient';
  /** only these criteria get an adversarial finding (default: every criterion) */
  adversarialCriteria?: number[];
  /** arbiter decision (default: ACCEPT iff the bundle's gates passed) */
  arbiter?: 'ACCEPT' | 'CHANGES_REQUESTED' | 'REJECT' | 'ESCALATE';
  /** called with the started verification task and its lease (own transactions), before the proposal is reported */
  onLease?: (task: TaskRow, lease: Lease, principalId: string) => Promise<void>;
};

type Details = {
  runId?: string;
  snapshotHash?: string;
  snapshot?: { acceptanceCriteria?: unknown[] };
  candidateDigest?: string;
  blindLockHash?: string | null;
  acceptanceCriteria?: unknown[];
  candidate?: { artifacts?: { ref: string }[] };
  bundle?: { gatesPassed?: boolean };
  bundleHash?: string;
};

/** The deterministic FAKE proposal of an in-process reviewer for one verification task. */
export function fakeProposal(task: TaskRow, b: ReviewerBehaviour = {}): unknown {
  const d = JSON.parse(String((task.input as { details?: string }).details ?? '{}')) as Details;
  const runId = String(d.runId ?? '');
  if (task.verification_role === 'blind_reviewer') {
    const crit = d.snapshot?.acceptanceCriteria ?? [];
    return {
      schemaVersion: 1,
      kind: 'blind_review',
      runId,
      snapshotHash: String(d.snapshotHash ?? ''),
      criteriaChecks: crit.map((_, i) => ({ criterion: i, check: `FAKE independent check ${i}` })),
      counterexamples: ['FAKE counterexample'],
      testPlan: 'FAKE test plan (in-process test reviewer)',
      verdict: 'CHECKS_READY',
      reasonCodes: [],
    };
  }
  if (task.verification_role === 'adversarial_reviewer') {
    const refs = (d.candidate?.artifacts ?? []).map((a) => a.ref).slice(0, 8);
    const verdict = b.adversarial ?? (refs.length > 0 ? 'supported' : 'insufficient');
    return {
      schemaVersion: 1,
      kind: 'adversarial_review',
      runId,
      candidateDigest: String(d.candidateDigest ?? ''),
      blindLockHash: d.blindLockHash ?? null,
      findings: (d.acceptanceCriteria ?? [])
        .map((_, i) => ({
          criterion: i,
          verdict,
          evidenceRefs: verdict === 'supported' ? refs : [],
        }))
        .filter((f) => !b.adversarialCriteria || b.adversarialCriteria.includes(f.criterion)),
      overall: verdict === 'supported' ? 'PASS' : 'FAIL',
      reasonCodes: verdict === 'supported' ? [] : [`FAKE_${verdict.toUpperCase()}`],
    };
  }
  const decision = b.arbiter ?? (d.bundle?.gatesPassed === true ? 'ACCEPT' : 'CHANGES_REQUESTED');
  return {
    schemaVersion: 1,
    kind: 'arbitration',
    runId,
    bundleHash: String(d.bundleHash ?? ''),
    decision,
    reasonCodes: decision === 'ACCEPT' ? [] : [`FAKE_${decision}`],
  };
}

/** One in-process reviewer step: lease ANY verification task the principal may take and report its fake proposal. */
export async function reviewOnce(
  pool: pg.Pool,
  engine: TaskEngine,
  principalId: string,
  projectId: string,
  b: ReviewerBehaviour = {},
): Promise<TaskRow | null> {
  // only verification work (an engine-level suite may have other QUEUED tasks the reviewer must not take)
  const queued = await asSystem(pool, projectId, async (s) =>
    (
      await s.q.query<{ id: string }>(
        `SELECT id FROM jinxed.tasks WHERE project_id = $1 AND state = 'QUEUED'
           AND verification_role IS NOT NULL ORDER BY created_at`,
        [projectId],
      )
    ).rows.map((r) => r.id),
  );
  let lease: Lease | null = null;
  for (const taskId of queued) {
    lease = await inScope(pool, principalId, projectId, (s) =>
      engine.acquire(s, { ttlSeconds: 60, taskId }),
    );
    if (lease) break;
  }
  if (!lease) return null;
  let started: TaskRow | null = null;
  if (b.onLease) {
    started = await inScope(pool, principalId, projectId, (s) => engine.start(s, lease));
    await b.onLease(started, lease, principalId);
  }
  const task = await inScope(pool, principalId, projectId, async (s) => {
    const t = started ?? (await engine.start(s, lease));
    if (!t.verification_role) {
      throw new Error(`reviewer ${principalId} leased a non-verification task ${t.id}`);
    }
    const proposal = fakeProposal(t, b);
    await engine.reportSuccess(s, lease, {
      output: { summary: 'FAKE review', proposal },
      criteria: t.acceptance_criteria.map(() => true),
    });
    return t;
  });
  return task;
}

export const verificationService = (engine: TaskEngine) => new VerificationService({ engine });

/**
 * WP-08 review round 1 (migration 0023): plan reviews and zone-D arbitration are leased ONLY to a worker the operator
 * granted the Co-Orchestrator role, and such a worker takes nothing else. One in-process Co agent per project.
 */
const coAgents = new Map<string, string>();
const coPrincipals = new Set<string>();
export async function coAgentFor(
  api: TestApi,
  projectId: string,
  opts: { modelFamily?: string } = {},
): Promise<string> {
  let id = coAgents.get(projectId);
  if (!id) {
    id = await createAgent(api.db, 'co-orchestrator', {
      servesRole: 'co_orchestrator',
      ...(opts.modelFamily ? { modelFamily: opts.modelFamily } : {}),
    });
    coAgents.set(projectId, id);
    coPrincipals.add(id);
    // enrolled in the project right away (an enrolled Co worker is what makes arbitration available)
    await inScope(api.db.appPool, id, projectId, async () => undefined);
  }
  return id;
}
export const isCoAgent = (principalId: string) => coPrincipals.has(principalId);

/**
 * Drives subject `subjectId` through the real verification path with in-process reviewers (`reviewers[0]` should be
 * the blind reviewer, the others take the adversarial work; the project's Co agent — added unless `co: false` — the
 * arbitration) until it leaves VERIFYING / ACCEPTED or `until`
 * holds. Returns the final subject state.
 */
export async function driveVerification(
  api: TestApi,
  engine: TaskEngine,
  projectId: string,
  subjectId: string,
  reviewers: string[],
  opts: DriveOptions = {},
): Promise<string> {
  return (await driveVerificationAll(api, engine, projectId, [subjectId], reviewers, opts))[0]!;
}

export interface DriveOptions {
  behaviour?: ReviewerBehaviour;
  /** checked after every verification tick and every engine tick (default: left VERIFYING / ACCEPTED) */
  until?: (state: string) => boolean;
  maxSteps?: number;
  reviewBudgetTokens?: number;
  /** false: do not add the project's Co agent (coAgentFor) to the reviewers */
  co?: boolean;
}

/**
 * Lockstep variant for several subjects: every reviewer takes ALL the verification work it may take in each step, so
 * the subjects advance phase by phase together. Stops as soon as every subject satisfies `until`.
 */
export async function driveVerificationAll(
  api: TestApi,
  engine: TaskEngine,
  projectId: string,
  subjectIds: string[],
  reviewers: string[],
  opts: DriveOptions = {},
): Promise<string[]> {
  const pool = api.db.appPool;
  if (opts.co !== false && !reviewers.some(isCoAgent)) {
    reviewers = [...reviewers, await coAgentFor(api, projectId)];
  }
  const svc = new VerificationService({
    engine,
    ...(opts.reviewBudgetTokens ? { reviewBudgetTokens: opts.reviewBudgetTokens } : {}),
  });
  const settled = opts.until ?? ((s: string) => !['VERIFYING', 'ACCEPTED'].includes(s));
  const states = async () => {
    const rows = await adminQuery<{ id: string; state: string }>(
      api.db,
      'SELECT id, state FROM jinxed.tasks WHERE id = ANY ($1::uuid[])',
      [subjectIds],
    );
    const by = new Map(rows.map((r) => [r.id, r.state]));
    return subjectIds.map((id) => by.get(id)!);
  };
  const ticks = async () => {
    await asSystem(pool, projectId, (s) => svc.tickProject(s));
    await asSystem(pool, projectId, (s) => engine.tick(s));
  };
  // a settled subject: the scheduler keeps running — two more passes close runs of settled subjects (e.g. a cancelled
  // optional child) and sweep their open verification tasks, like the production loop does
  const finish = async (st: string[]) => {
    if (!opts.until) for (let k = 0; k < 2; k++) await ticks();
    return st;
  };
  let st: string[] = [];
  for (let i = 0; i < (opts.maxSteps ?? 20); i++) {
    await asSystem(pool, projectId, (s) => engine.tick(s));
    await asSystem(pool, projectId, (s) => svc.tickProject(s));
    st = await states();
    if (st.every(settled)) return finish(st);
    await asSystem(pool, projectId, (s) => engine.tick(s));
    st = await states();
    if (st.every(settled)) return finish(st);
    for (const r of reviewers) {
      for (let k = 0; k < 64; k++) {
        if (!(await reviewOnce(pool, engine, r, projectId, opts.behaviour))) break;
      }
    }
  }
  return st;
}
