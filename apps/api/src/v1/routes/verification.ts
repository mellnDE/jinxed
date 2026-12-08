import type { FastifyInstance, FastifyRequest } from 'fastify';
import { Type, type Static } from '@sinclair/typebox';
import {
  ARBITRATION_OUTCOMES,
  BlindReviewReport,
  CLAIM_STATUSES,
  EVIDENCE_TYPES,
  JinxedError,
  IndependenceProfile,
} from '@jinxed/contracts';
import { audit, type EngineScope } from '@jinxed/task-engine';
import type { Action } from '@jinxed/authz';
import type { ApiContext } from '../context';
import {
  idempotent,
  inProject,
  recordDenial,
  withIdempotencyRetry,
  type ProjectCtx,
} from '../access';
import { etag, iso, requireIfMatch, requirePrincipal } from '../http';
import { notFound } from '../errors';
import {
  DateTime,
  ProjectIdParams,
  Uuid,
  idempotencyHeader,
  updateHeaders,
  withErrors,
} from '../schemas';

/**
 * WP-08 verification API (spec §9). Humans read verification runs, claims and evidence (RLS + the RESTRICTIVE blind
 * policies of migration 0021 hide everything about a subject from its pending blind reviewer), assign human blind
 * reviewers, submit a blind report (the assigned reviewer only, If-Match), decide ESCALATED runs (owner/admin, bound to
 * the bundle hash, never a reviewer of the run) and register immutable test baselines. There is NO endpoint that
 * accepts a task, writes a claim/evidence/runner report or overrides a Co decision: those are system/runner/DB-bound.
 * Agent reports shown here are untrusted data.
 */
const Sha = Type.String({ pattern: '^[0-9a-f]{64}$' });
const Nullable = <T extends Parameters<typeof Type.Union>[0][number]>(t: T) =>
  Type.Union([t, Type.Null()]);

const GatesView = Type.Object({
  blindLocked: Type.Boolean(),
  adversarialReviewed: Type.Boolean(),
  runnerPassed: Type.Boolean(),
  claimsSupported: Type.Boolean(),
  familySeparated: Type.Boolean(),
  policyCurrent: Type.Boolean(),
  independent: Type.Optional(Type.Boolean()),
});
/** Server-derived (DB, migration 0022) Independence Profile of the deciding reviews; no score, unknown ≠ satisfied. */
const ProfileView = Type.Object(IndependenceProfile.properties); // no $id: used twice in one response schema
const IndependenceView = Type.Object({
  blind: Nullable(ProfileView),
  adversarial: Nullable(ProfileView),
  contaminatedReviews: Type.Integer(),
  scoring: Type.String(),
  profile: Type.Optional(Type.String()),
  councilSize: Type.Optional(Type.Integer()),
  councilReviews: Type.Optional(Type.Integer()),
  councilAllIndependent: Type.Optional(Type.Boolean()),
});
const RunView = Type.Object({
  id: Uuid,
  subjectTaskId: Uuid,
  round: Type.Integer(),
  profile: Type.String(),
  councilSize: Type.Integer(),
  maxReviewRounds: Type.Integer(),
  status: Type.String(),
  outcome: Nullable(Type.Union(ARBITRATION_OUTCOMES.map((o) => Type.Literal(o)))),
  reasonCodes: Type.Array(Type.String()),
  inputHash: Sha,
  criteriaHash: Sha,
  snapshotHash: Sha,
  policyRevision: Type.String(),
  requiresRunner: Type.Boolean(),
  requiresFamilySeparation: Type.Boolean(),
  requiresHuman: Type.Boolean(),
  testBaselineId: Nullable(Uuid),
  testBaselineHash: Nullable(Sha),
  candidateDigest: Nullable(Sha),
  candidateFake: Nullable(Type.Boolean()),
  bundleHash: Nullable(Sha),
  gates: Nullable(GatesView),
  gatesPassed: Nullable(Type.Boolean()),
  independence: Nullable(IndependenceView),
  reworkFeedback: Nullable(Type.Record(Type.String(), Type.Unknown())),
  version: Type.Integer(),
  createdAt: DateTime,
});
const ReviewView = Type.Object({
  id: Uuid,
  kind: Type.String(),
  status: Type.String(),
  reviewerPrincipalId: Nullable(Uuid),
  taskId: Nullable(Uuid),
  reportHash: Nullable(Sha),
  fake: Nullable(Type.Boolean()),
  reasonCodes: Type.Array(Type.String()),
  version: Type.Integer(),
  createdAt: DateTime,
});
const DecisionView = Type.Object({
  id: Uuid,
  source: Type.String(),
  decision: Type.String(),
  bundleHash: Sha,
  reasonCodes: Type.Array(Type.String()),
  comment: Nullable(Type.String()),
  decidedBy: Uuid,
  createdAt: DateTime,
});
const RunDetail = Type.Composite([
  RunView,
  Type.Object({
    lockHash: Nullable(Sha),
    reviews: Type.Array(ReviewView),
    decisions: Type.Array(DecisionView),
  }),
]);
const ClaimView = Type.Object({
  id: Uuid,
  runId: Uuid,
  candidateDigest: Sha,
  criterion: Type.Integer(),
  statement: Type.String(),
  claimType: Type.String(),
  source: Type.String(),
  status: Type.Union(CLAIM_STATUSES.map((s) => Type.Literal(s))),
  evidenceIds: Type.Array(Uuid),
  createdAt: DateTime,
});
const EvidenceView = Type.Object({
  id: Uuid,
  runId: Uuid,
  type: Type.Union(EVIDENCE_TYPES.map((t) => Type.Literal(t))),
  candidateDigest: Sha,
  runnerReportId: Nullable(Uuid),
  artifactVersionId: Nullable(Uuid),
  contentHash: Sha,
  retrievalMethod: Type.String(),
  producer: Type.String(),
  fake: Type.Boolean(),
  createdAt: DateTime,
});
const RunParams = Type.Object({ projectId: Uuid, runId: Uuid });
const ReviewParams = Type.Object({ projectId: Uuid, reviewId: Uuid });
const RunListQuery = Type.Object({ taskId: Type.Optional(Uuid) }, { additionalProperties: false });
const AssignReviewer = Type.Object({ reviewerId: Uuid }, { additionalProperties: false });
const ReviewBrief = Type.Object({
  reviewId: Uuid,
  runId: Uuid,
  status: Type.String(),
  /** The frozen input + criteria + baseline check names — never any execution output. */
  snapshot: Type.Record(Type.String(), Type.Unknown()),
  snapshotHash: Sha,
  version: Type.Integer(),
});
const HumanDecision = Type.Object(
  {
    decision: Type.Union([
      Type.Literal('ACCEPT'),
      Type.Literal('CHANGES_REQUESTED'),
      Type.Literal('REJECT'),
    ]),
    /** Binds the decision to exactly the evidence bundle that was escalated. */
    bundleHash: Sha,
    comment: Type.Optional(Type.String({ maxLength: 2000 })),
  },
  { additionalProperties: false },
);
const BaselineCheck = Type.Object(
  {
    name: Type.String({ pattern: '^[a-z][a-z0-9-]{0,39}$' }),
    kind: Type.Union(
      ['build', 'lint', 'test', 'security', 'license', 'policy'].map((k) => Type.Literal(k)),
    ),
    /** argv executed WITHOUT a shell inside the runner sandbox. */
    argv: Type.Array(Type.String({ minLength: 1, maxLength: 500 }), { minItems: 1, maxItems: 32 }),
  },
  { additionalProperties: false },
);
const BaselineFile = Type.Object(
  {
    path: Type.String({
      pattern: '^[a-z0-9][a-z0-9._-]{0,63}(/[a-z0-9][a-z0-9._-]{0,63}){0,3}$',
      maxLength: 260,
    }),
    sha256: Sha,
    contentBase64: Type.String({ maxLength: 700_000 }),
  },
  { additionalProperties: false },
);
const CreateBaseline = Type.Object(
  {
    checks: Type.Array(BaselineCheck, { minItems: 1, maxItems: 20 }),
    files: Type.Array(BaselineFile, { maxItems: 50 }),
    /** Pinned runner image: name:tag@sha256:<digest>. */
    runnerImage: Type.String({
      pattern: '^[a-z0-9][a-z0-9._/-]*:[A-Za-z0-9._-]+@sha256:[0-9a-f]{64}$',
      maxLength: 300,
    }),
  },
  { additionalProperties: false },
);
type CreateBaseline = Static<typeof CreateBaseline>;
const BaselineView = Type.Object({
  id: Uuid,
  version: Type.Integer(),
  baselineHash: Sha,
  runnerImage: Type.String(),
  checks: Type.Array(
    Type.Object({ name: Type.String(), kind: Type.String(), argv: Type.Array(Type.String()) }),
  ),
  files: Type.Array(Type.Object({ path: Type.String(), sha256: Sha })),
  createdBy: Uuid,
  createdAt: DateTime,
});

interface RunRow {
  id: string;
  subject_task_id: string;
  round: number;
  profile: string;
  council_size: number;
  max_review_rounds: number;
  status: string;
  outcome: string | null;
  reason_codes: string[];
  input_hash: string;
  criteria_hash: string;
  snapshot_hash: string;
  policy_revision: string;
  requires_runner: boolean;
  requires_family_separation: boolean;
  requires_human: boolean;
  test_baseline_id: string | null;
  test_baseline_hash: string | null;
  candidate_digest: string | null;
  candidate: { fake?: boolean } | null;
  bundle_hash: string | null;
  gates: Static<typeof GatesView> | null;
  gates_passed: boolean | null;
  independence: Static<typeof IndependenceView> | null;
  rework_feedback: Record<string, unknown> | null;
  version: number;
  created_at: Date;
}
const RUN_COLS = `id, subject_task_id, round, profile, council_size, max_review_rounds, status, outcome, reason_codes,
  input_hash, criteria_hash, snapshot_hash, policy_revision, requires_runner, requires_family_separation,
  requires_human, test_baseline_id, test_baseline_hash, candidate_digest, candidate, bundle_hash, gates, gates_passed,
  bundle -> 'independence' AS independence, rework_feedback, version, created_at`;
const toRun = (r: RunRow): Static<typeof RunView> => ({
  id: r.id,
  subjectTaskId: r.subject_task_id,
  round: r.round,
  profile: r.profile,
  councilSize: r.council_size,
  maxReviewRounds: r.max_review_rounds,
  status: r.status,
  outcome: r.outcome as Static<typeof RunView>['outcome'],
  reasonCodes: r.reason_codes,
  inputHash: r.input_hash,
  criteriaHash: r.criteria_hash,
  snapshotHash: r.snapshot_hash,
  policyRevision: r.policy_revision,
  requiresRunner: r.requires_runner,
  requiresFamilySeparation: r.requires_family_separation,
  requiresHuman: r.requires_human,
  testBaselineId: r.test_baseline_id,
  testBaselineHash: r.test_baseline_hash,
  candidateDigest: r.candidate_digest,
  candidateFake: r.candidate ? r.candidate.fake === true : null,
  bundleHash: r.bundle_hash,
  gates: r.gates,
  gatesPassed: r.gates_passed,
  independence: r.independence ?? null,
  reworkFeedback: r.rework_feedback ?? null,
  version: r.version,
  createdAt: iso(r.created_at)!,
});

interface BaselineRow {
  id: string;
  version: number;
  baseline_hash: string;
  runner_image: string;
  checks: { name: string; kind: string; argv: string[] }[];
  files: { path: string; sha256: string }[];
  created_by: string;
  created_at: Date;
}
const BASELINE_COLS = `id, version, baseline_hash, runner_image, checks,
  (SELECT COALESCE(jsonb_agg(jsonb_build_object('path', f ->> 'path', 'sha256', f ->> 'sha256')), '[]'::jsonb)
     FROM jsonb_array_elements(files) f) AS files, created_by, created_at`;
const toBaseline = (b: BaselineRow): Static<typeof BaselineView> => ({
  id: b.id,
  version: b.version,
  baselineHash: b.baseline_hash,
  runnerImage: b.runner_image,
  checks: b.checks.map((c) => ({ name: c.name, kind: c.kind, argv: c.argv })),
  files: b.files,
  createdBy: b.created_by,
  createdAt: iso(b.created_at)!,
});

const scopeOf = (req: FastifyRequest, p: ProjectCtx): EngineScope => ({
  q: p.q,
  organizationId: p.organizationId,
  projectId: p.project.id,
  actorId: requirePrincipal(req).id,
  correlationId: req.id,
});

/** DB refusals of the verification definer functions / guards → typed errors (reason from the DB when it is a code). */
function mapDbError(err: unknown): unknown {
  if (err instanceof JinxedError) return err;
  const code = (err as { code?: unknown }).code;
  const msg = String((err as { message?: unknown }).message ?? '');
  const reason = /^[A-Z][A-Z0-9_]{1,60}$/.test(msg) ? msg : null;
  switch (code) {
    case 'JX404':
      return notFound();
    case 'JX403':
    case '42501':
      return new JinxedError('FORBIDDEN', 'refused', { reason: reason ?? 'FORBIDDEN' });
    case 'JX409':
      return new JinxedError('CONFLICT', 'refused', { reason: reason ?? 'VERIFICATION_CONFLICT' });
    case 'JX412':
      return new JinxedError('CONFLICT', 'version mismatch', { reason: 'VERSION_MISMATCH' });
    case 'JX422':
    case '23514':
      return new JinxedError('VALIDATION_ERROR', 'invalid input', {
        reason: reason ?? 'INVALID',
      });
    default:
      return err;
  }
}
const DENIAL_CODES = new Set(['FORBIDDEN', 'CONFLICT', 'POLICY_DENIED']);

/** Maps DB refusals to typed errors and records them as audited denials (own transaction). */
async function denied<T>(
  req: FastifyRequest,
  action: Action,
  projectId: string,
  resourceId: string,
  fn: () => Promise<T>,
): Promise<T> {
  try {
    return await fn();
  } catch (err) {
    const e = mapDbError(err);
    if (e instanceof JinxedError && DENIAL_CODES.has(e.code)) {
      const reason = (e.details as { reason?: unknown } | undefined)?.reason;
      recordDenial(req, {
        action,
        reasonCode:
          typeof reason === 'string' && /^[A-Z][A-Z0-9_]{1,60}$/.test(reason) ? reason : e.code,
        organizationId: requirePrincipal(req).projects.get(projectId)?.organizationId,
        projectId,
        resourceId,
      });
    }
    throw e;
  }
}

async function loadRun(p: ProjectCtx, runId: string): Promise<RunRow> {
  const r = await p.q.query<RunRow>(
    `SELECT ${RUN_COLS} FROM jinxed.verification_runs WHERE organization_id = $1 AND project_id = $2 AND id = $3`,
    [p.organizationId, p.project.id, runId],
  );
  if (!r.rows[0]) throw notFound();
  return r.rows[0];
}

export function verificationRoutes(app: FastifyInstance, ctx: ApiContext): void {
  app.get<{ Params: { projectId: string }; Querystring: Static<typeof RunListQuery> }>(
    '/projects/:projectId/verification/runs',
    {
      schema: {
        tags: ['verification'],
        summary:
          'Verification runs of the project (newest first, at most 200), optionally of one subject task. A pending blind reviewer sees nothing of its subject.',
        params: ProjectIdParams,
        querystring: RunListQuery,
        response: withErrors({ 200: Type.Object({ items: Type.Array(RunView) }) }),
      },
    },
    async (req) =>
      inProject(
        ctx,
        req,
        req.params.projectId,
        'project.verification.read',
        { lock: false },
        async (p) => {
          const r = await p.q.query<RunRow>(
            `SELECT ${RUN_COLS} FROM jinxed.verification_runs WHERE organization_id = $1 AND project_id = $2
               AND ($3::uuid IS NULL OR subject_task_id = $3) ORDER BY created_at DESC, id LIMIT 200`,
            [p.organizationId, p.project.id, req.query.taskId ?? null],
          );
          return { items: r.rows.map(toRun) };
        },
      ),
  );

  app.get<{ Params: { projectId: string; runId: string } }>(
    '/projects/:projectId/verification/runs/:runId',
    {
      schema: {
        tags: ['verification'],
        summary:
          'One verification run with its reviews (no report bodies) and arbitration decisions',
        params: RunParams,
        response: withErrors({ 200: RunDetail }),
      },
    },
    async (req, reply) => {
      const run = await inProject(
        ctx,
        req,
        req.params.projectId,
        'project.verification.read',
        { lock: false },
        async (p) => {
          const r = await loadRun(p, req.params.runId);
          const reviews = await p.q.query<{
            id: string;
            kind: string;
            status: string;
            reviewer_principal_id: string | null;
            task_id: string | null;
            report_hash: string | null;
            fake: boolean | null;
            reason_codes: string[];
            version: number;
            created_at: Date;
          }>(
            `SELECT id, kind, status, reviewer_principal_id, task_id, report_hash, fake, reason_codes, version,
                    created_at FROM jinxed.reviews WHERE run_id = $1 ORDER BY created_at, id`,
            [r.id],
          );
          const decisions = await p.q.query<{
            id: string;
            source: string;
            decision: string;
            bundle_hash: string;
            reason_codes: string[];
            comment: string | null;
            decided_by: string;
            created_at: Date;
          }>(
            `SELECT id, source, decision, bundle_hash, reason_codes, comment, decided_by, created_at
               FROM jinxed.arbitration_decisions WHERE run_id = $1 ORDER BY created_at, id`,
            [r.id],
          );
          const lock = await p.q.query<{ lock_hash: string }>(
            'SELECT lock_hash FROM jinxed.review_locks WHERE run_id = $1',
            [r.id],
          );
          return {
            ...toRun(r),
            lockHash: lock.rows[0]?.lock_hash ?? null,
            reviews: reviews.rows.map((v) => ({
              id: v.id,
              kind: v.kind,
              status: v.status,
              reviewerPrincipalId: v.reviewer_principal_id,
              taskId: v.task_id,
              reportHash: v.report_hash,
              fake: v.fake,
              reasonCodes: v.reason_codes,
              version: v.version,
              createdAt: iso(v.created_at)!,
            })),
            decisions: decisions.rows.map((d) => ({
              id: d.id,
              source: d.source,
              decision: d.decision,
              bundleHash: d.bundle_hash,
              reasonCodes: d.reason_codes,
              comment: d.comment,
              decidedBy: d.decided_by,
              createdAt: iso(d.created_at)!,
            })),
          };
        },
      );
      return reply.header('etag', etag(run.version)).send(run);
    },
  );

  app.get<{ Params: { projectId: string; runId: string } }>(
    '/projects/:projectId/verification/runs/:runId/claims',
    {
      schema: {
        tags: ['verification'],
        summary:
          'Claims of a run (one per acceptance criterion; status derived from evidence only)',
        params: RunParams,
        response: withErrors({ 200: Type.Object({ items: Type.Array(ClaimView) }) }),
      },
    },
    async (req) =>
      inProject(
        ctx,
        req,
        req.params.projectId,
        'project.verification.read',
        { lock: false },
        async (p) => {
          const run = await loadRun(p, req.params.runId);
          const r = await p.q.query<{
            id: string;
            run_id: string;
            candidate_digest: string;
            criterion: number;
            statement: string;
            claim_type: string;
            source: string;
            status: Static<typeof ClaimView>['status'];
            evidence_ids: string[];
            created_at: Date;
          }>(
            `SELECT id, run_id, candidate_digest, criterion, statement, claim_type, source, status, evidence_ids,
                    created_at FROM jinxed.claims WHERE run_id = $1 ORDER BY criterion`,
            [run.id],
          );
          return {
            items: r.rows.map((c) => ({
              id: c.id,
              runId: c.run_id,
              candidateDigest: c.candidate_digest,
              criterion: c.criterion,
              statement: c.statement,
              claimType: c.claim_type,
              source: c.source,
              status: c.status,
              evidenceIds: c.evidence_ids,
              createdAt: iso(c.created_at)!,
            })),
          };
        },
      ),
  );

  app.get<{ Params: { projectId: string; runId: string } }>(
    '/projects/:projectId/verification/runs/:runId/evidence',
    {
      schema: {
        tags: ['verification'],
        summary:
          'Evidence of a run (runner reports and hash-checked candidate artifacts; fake marked)',
        params: RunParams,
        response: withErrors({ 200: Type.Object({ items: Type.Array(EvidenceView) }) }),
      },
    },
    async (req) =>
      inProject(
        ctx,
        req,
        req.params.projectId,
        'project.verification.read',
        { lock: false },
        async (p) => {
          const run = await loadRun(p, req.params.runId);
          const r = await p.q.query<{
            id: string;
            run_id: string;
            type: Static<typeof EvidenceView>['type'];
            candidate_digest: string;
            runner_report_id: string | null;
            artifact_version_id: string | null;
            content_hash: string;
            retrieval_method: string;
            producer: string;
            fake: boolean;
            created_at: Date;
          }>(
            `SELECT id, run_id, type, candidate_digest, runner_report_id, artifact_version_id, content_hash,
                    retrieval_method, producer, fake, created_at
               FROM jinxed.evidence WHERE run_id = $1 ORDER BY created_at, id`,
            [run.id],
          );
          return {
            items: r.rows.map((e) => ({
              id: e.id,
              runId: e.run_id,
              type: e.type,
              candidateDigest: e.candidate_digest,
              runnerReportId: e.runner_report_id,
              artifactVersionId: e.artifact_version_id,
              contentHash: e.content_hash,
              retrievalMethod: e.retrieval_method,
              producer: e.producer,
              fake: e.fake,
              createdAt: iso(e.created_at)!,
            })),
          };
        },
      ),
  );

  app.post<{ Params: { projectId: string; runId: string }; Body: Static<typeof AssignReviewer> }>(
    '/projects/:projectId/verification/runs/:runId/reviewers',
    {
      schema: {
        tags: ['verification'],
        summary:
          'Assign a HUMAN blind reviewer (owner/admin). Refused when the blind phase is closed or the reviewer is contaminated (saw the execution, executed, or reviewed it in another zone).',
        params: RunParams,
        headers: idempotencyHeader,
        body: AssignReviewer,
        response: withErrors({ 201: Type.Object({ reviewId: Uuid, runId: Uuid }) }),
      },
    },
    async (req, reply) => {
      const { projectId, runId } = req.params;
      return denied(
        req,
        'project.verification.manage',
        projectId,
        `verification_run:${runId}`,
        () =>
          withIdempotencyRetry(reply, () =>
            inProject(ctx, req, projectId, 'project.verification.manage', { lock: true }, (p) =>
              idempotent(req, p.q, { organizationId: p.organizationId, projectId }, async () => {
                const r = await p.q.query<{ id: string }>(
                  'SELECT jinxed.verification_review_assign($1, $2, $3, $4) AS id',
                  [p.organizationId, p.project.id, runId, req.body.reviewerId],
                );
                const reviewId = r.rows[0]!.id;
                await audit(scopeOf(req, p), {
                  action: 'verification.reviewer_assign',
                  resourceId: `verification_run:${runId}`,
                  decision: 'SUCCEEDED',
                  payload: { reviewId, reviewerId: req.body.reviewerId },
                });
                return { status: 201, body: { reviewId, runId } };
              }),
            ),
          ),
      );
    },
  );

  app.get<{ Params: { projectId: string; reviewId: string } }>(
    '/projects/:projectId/verification/reviews/:reviewId/brief',
    {
      schema: {
        tags: ['verification'],
        summary:
          'The blind brief of a review assigned to the caller: the frozen snapshot only (input, criteria, baseline checks). Anyone else: 404.',
        params: ReviewParams,
        response: withErrors({ 200: ReviewBrief }),
      },
    },
    async (req, reply) => {
      const b = await inProject(
        ctx,
        req,
        req.params.projectId,
        'project.verification.read',
        { lock: false },
        async (p) => {
          const r = await p.q.query<{
            o_review_id: string;
            o_run_id: string;
            o_status: string;
            o_snapshot: Record<string, unknown>;
            o_snapshot_hash: string;
            o_version: number;
          }>('SELECT * FROM jinxed.verification_review_brief($1, $2, $3)', [
            p.organizationId,
            p.project.id,
            req.params.reviewId,
          ]);
          const row = r.rows[0];
          if (!row) throw notFound();
          return {
            reviewId: row.o_review_id,
            runId: row.o_run_id,
            status: row.o_status,
            snapshot: row.o_snapshot,
            snapshotHash: row.o_snapshot_hash,
            version: row.o_version,
          };
        },
      );
      return reply.header('etag', etag(b.version)).send(b);
    },
  );

  app.post<{
    Params: { projectId: string; reviewId: string };
    Body: BlindReviewReport;
  }>(
    '/projects/:projectId/verification/reviews/:reviewId/report',
    {
      schema: {
        tags: ['verification'],
        summary:
          'Submit the blind report of a review assigned to the caller (If-Match: review version). It is bound to the snapshot hash; the platform locks it before any execution output is reviewed and re-checks contamination at the lock.',
        params: ReviewParams,
        headers: updateHeaders,
        body: BlindReviewReport,
        response: withErrors({
          200: Type.Object({ reviewId: Uuid, status: Type.String(), version: Type.Integer() }),
        }),
      },
    },
    async (req, reply) => {
      const { projectId, reviewId } = req.params;
      const expected = requireIfMatch(req);
      const out = await denied(req, 'project.reviews.submit', projectId, `review:${reviewId}`, () =>
        inProject(ctx, req, projectId, 'project.reviews.submit', { lock: false }, async (p) => {
          const v = await p.q.query<{ v: number }>(
            'SELECT jinxed.verification_review_submit($1, $2, $3, $4::jsonb, $5) AS v',
            [p.organizationId, p.project.id, reviewId, JSON.stringify(req.body), expected],
          );
          await audit(scopeOf(req, p), {
            action: 'verification.review_submit',
            resourceId: `review:${reviewId}`,
            resourceVersion: v.rows[0]!.v,
            decision: 'SUCCEEDED',
          });
          return { reviewId, status: 'SUBMITTED', version: v.rows[0]!.v };
        }),
      );
      return reply.header('etag', etag(out.version)).send(out);
    },
  );

  app.post<{ Params: { projectId: string; runId: string }; Body: Static<typeof HumanDecision> }>(
    '/projects/:projectId/verification/runs/:runId/decision',
    {
      schema: {
        tags: ['verification'],
        summary:
          'Decide an ESCALATED run (human project owner/admin, If-Match: run version, bound to the bundle hash). ACCEPT needs passed gates; a reviewer of the run can never decide it (no self-approval).',
        params: RunParams,
        headers: updateHeaders,
        body: HumanDecision,
        response: withErrors({ 200: RunView }),
      },
    },
    async (req, reply) => {
      const { projectId, runId } = req.params;
      const expected = requireIfMatch(req);
      const run = await denied(
        req,
        'project.verification.manage',
        projectId,
        `verification_run:${runId}`,
        () =>
          inProject(
            ctx,
            req,
            projectId,
            'project.verification.manage',
            { lock: true },
            async (p) => {
              // runs are not row-lockable by humans (system-only UPDATE policy); the definer locks the run and
              // re-checks ESCALATED + the bundle hash, so a concurrent change refuses the decision anyway
              const before = await loadRun(p, runId);
              if (before.version !== expected) {
                throw new JinxedError('CONFLICT', 'version mismatch', {
                  reason: 'VERSION_MISMATCH',
                });
              }
              const d = await p.q.query<{ id: string }>(
                'SELECT jinxed.verification_human_decide($1, $2, $3, $4, $5, $6) AS id',
                [
                  p.organizationId,
                  p.project.id,
                  runId,
                  req.body.bundleHash,
                  req.body.decision,
                  req.body.comment ?? null,
                ],
              );
              await audit(scopeOf(req, p), {
                action: 'verification.human_decide',
                resourceId: `verification_run:${runId}`,
                resourceVersion: before.version,
                decision: 'SUCCEEDED',
                reasonCodes: [`HUMAN_${req.body.decision}`],
                payload: { decisionId: d.rows[0]!.id, bundleHash: req.body.bundleHash },
              });
              return toRun(await loadRun(p, runId));
            },
          ),
      );
      return reply.header('etag', etag(run.version)).send(run);
    },
  );

  app.post<{ Params: { projectId: string }; Body: CreateBaseline }>(
    '/projects/:projectId/verification/test-baselines',
    {
      schema: {
        tags: ['verification'],
        summary:
          'Register a new immutable test baseline version (owner/admin): deterministic checks (argv, no shell), protected files and a digest-pinned runner image. Runs freeze the latest version at creation.',
        params: ProjectIdParams,
        headers: idempotencyHeader,
        body: CreateBaseline,
        response: withErrors({ 201: BaselineView }),
      },
    },
    async (req, reply) => {
      const projectId = req.params.projectId;
      return denied(req, 'project.test_baselines.write', projectId, `project:${projectId}`, () =>
        withIdempotencyRetry(reply, () =>
          inProject(ctx, req, projectId, 'project.test_baselines.write', { lock: true }, (p) =>
            idempotent(req, p.q, { organizationId: p.organizationId, projectId }, async () => {
              const r = await p.q.query<BaselineRow>(
                `INSERT INTO jinxed.test_baselines (organization_id, project_id, version, checks, files, runner_image,
                   baseline_hash, created_by)
                 VALUES ($1, $2, 1, $3::jsonb, $4::jsonb, $5, $6, $7)
                 RETURNING ${BASELINE_COLS}`,
                [
                  p.organizationId,
                  p.project.id,
                  JSON.stringify(req.body.checks),
                  JSON.stringify(req.body.files),
                  req.body.runnerImage,
                  '0'.repeat(64), // computed by the DB guard
                  requirePrincipal(req).id,
                ],
              );
              const b = toBaseline(r.rows[0]!);
              await audit(scopeOf(req, p), {
                action: 'verification.baseline_create',
                resourceId: `test_baseline:${b.id}`,
                resourceVersion: b.version,
                decision: 'SUCCEEDED',
                payload: { baselineHash: b.baselineHash, checks: b.checks.map((c) => c.name) },
              });
              return { status: 201, body: b };
            }),
          ),
        ),
      );
    },
  );

  app.get<{ Params: { projectId: string } }>(
    '/projects/:projectId/verification/test-baselines',
    {
      schema: {
        tags: ['verification'],
        summary:
          'Test baseline versions of the project (newest first, at most 50; file contents omitted)',
        params: ProjectIdParams,
        response: withErrors({ 200: Type.Object({ items: Type.Array(BaselineView) }) }),
      },
    },
    async (req) =>
      inProject(
        ctx,
        req,
        req.params.projectId,
        'project.verification.read',
        { lock: false },
        async (p) => {
          const r = await p.q.query<BaselineRow>(
            `SELECT ${BASELINE_COLS} FROM jinxed.test_baselines WHERE organization_id = $1 AND project_id = $2
             ORDER BY version DESC LIMIT 50`,
            [p.organizationId, p.project.id],
          );
          return { items: r.rows.map(toBaseline) };
        },
      ),
  );
}
