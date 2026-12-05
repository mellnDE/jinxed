import type { FastifyInstance, FastifyRequest } from 'fastify';
import { Type, type Static } from '@sinclair/typebox';
import { JinxedError } from '@jinxed/contracts';
import type { ActionBroker, SubmitOutcome } from '@jinxed/action-broker';
import { taskBranchName } from '@jinxed/git-provider';
import { branchResource, type GitLifecycleService } from '@jinxed/software-lifecycle';
import { requireTask, type EngineScope, type LeaseRef } from '@jinxed/task-engine';
import { LeaseRefBody } from '@jinxed/worker-runtime';
import type { TSchema } from '@sinclair/typebox';

/**
 * WP-10 lease-bound Git calls of the execution plane (ADR-0024). The agent never holds a provider credential: a
 * snapshot of its task branch is read for it (`repo.read` grant), and its changes are pushed — only ever to its own
 * `jinxed/task-<taskId>` branch — and its PR opened through the Action Broker with the lease (grants `git.branch.push`
 * / `pr.create`), where the policy engine, the executor's own checks (protected paths, parent SHA, size limits) and
 * the database re-check it. Repository content and provider data returned here are UNTRUSTED data.
 */
const Sha = Type.String({ pattern: '^[0-9a-f]{40}$' });
const IdemKey = Type.String({ minLength: 8, maxLength: 200, pattern: '^[A-Za-z0-9._:-]+$' });

const SnapshotRequest = Type.Object(
  {
    lease: LeaseRefBody,
    maxFiles: Type.Optional(Type.Integer({ minimum: 1, maximum: 5000 })),
    maxBytes: Type.Optional(Type.Integer({ minimum: 1, maximum: 50 * 1024 * 1024 })),
  },
  { additionalProperties: false },
);
const SnapshotResponse = Type.Object({
  repositoryId: Type.String(),
  branch: Type.String(),
  baseBranch: Type.String(),
  headSha: Sha,
  branchExists: Type.Boolean(),
  protectedPaths: Type.Array(Type.String()),
  files: Type.Array(
    Type.Object({
      path: Type.String(),
      mode: Type.String(),
      contentBase64: Type.String(),
      size: Type.Integer(),
    }),
  ),
  truncated: Type.Boolean(),
  fake: Type.Boolean(),
});
const PushRequest = Type.Object(
  {
    lease: LeaseRefBody,
    idempotencyKey: IdemKey,
    repositoryId: Type.String({ format: 'uuid' }),
    parentSha: Sha,
    message: Type.Optional(Type.String({ minLength: 1, maxLength: 2000 })),
    changes: Type.Array(
      Type.Object(
        {
          path: Type.String({ minLength: 1, maxLength: 1024 }),
          contentBase64: Type.Union([Type.String({ maxLength: 1_500_000 }), Type.Null()]),
          mode: Type.Optional(Type.Union([Type.Literal('100644'), Type.Literal('100755')])),
        },
        { additionalProperties: false },
      ),
      { minItems: 1, maxItems: 500 },
    ),
  },
  { additionalProperties: false },
);
const PullRequestRequest = Type.Object(
  {
    lease: LeaseRefBody,
    idempotencyKey: IdemKey,
    repositoryId: Type.String({ format: 'uuid' }),
    title: Type.String({ minLength: 1, maxLength: 300 }),
    goal: Type.Optional(Type.String({ maxLength: 2000 })),
    change: Type.Optional(Type.String({ maxLength: 4000 })),
    evidence: Type.Optional(Type.Array(Type.String({ maxLength: 300 }), { maxItems: 20 })),
    risks: Type.Optional(Type.Array(Type.String({ maxLength: 300 }), { maxItems: 20 })),
    rollback: Type.Optional(Type.String({ maxLength: 1000 })),
    base: Type.Optional(Type.String({ minLength: 1, maxLength: 200 })),
    draft: Type.Optional(Type.Boolean()),
  },
  { additionalProperties: false },
);
const CandidateRequest = Type.Object({ lease: LeaseRefBody }, { additionalProperties: false });
const CandidateResponse = Type.Object({
  runId: Type.String(),
  repositoryId: Type.String(),
  branch: Type.String(),
  baseSha: Sha,
  headSha: Sha,
  treeDigest: Type.String({ pattern: '^[0-9a-f]{64}$' }),
  changedPaths: Type.Array(Type.String()),
  files: SnapshotResponse.properties.files,
  fake: Type.Boolean(),
});
const BrokerResult = Type.Object({
  status: Type.String(),
  replayed: Type.Optional(Type.Boolean()),
  result: Type.Optional(Type.Record(Type.String(), Type.Unknown())),
  approvalId: Type.Optional(Type.String()),
  reasonCodes: Type.Array(Type.String()),
});

export interface GitLeaseRouteHelpers {
  inLease: <T>(
    req: FastifyRequest,
    lease: Static<typeof LeaseRefBody>,
    action: string,
    fn: (s: EngineScope, ref: LeaseRef) => Promise<T>,
  ) => Promise<T>;
  requireValidLease: (
    req: FastifyRequest,
    s: EngineScope,
    ref: LeaseRef,
    lease: Static<typeof LeaseRefBody>,
    action: string,
  ) => Promise<unknown>;
  staleLease: (
    req: FastifyRequest,
    lease: Static<typeof LeaseRefBody>,
    action: string,
    reason: string,
  ) => JinxedError;
  workerErrors: (ok: Record<number, TSchema>) => Record<number, TSchema>;
  /** An audited worker denial (written after the request, outside the rolled-back transaction). */
  deny: (
    req: FastifyRequest,
    d: { action: string; reasonCode: string; projectId: string; resourceId: string },
  ) => void;
}

const unavailable = () =>
  new JinxedError('DEPENDENCY_UNAVAILABLE', 'git provider not configured', {
    reason: 'GIT_NOT_CONFIGURED',
  });

/** Worker view of a broker outcome (denials are 403 POLICY_DENIED with the audited reason codes). */
function brokerView(out: SubmitOutcome) {
  if (out.status === 'denied') {
    throw new JinxedError('POLICY_DENIED', 'denied by policy', {
      reasonCodes: out.decision.reasonCodes,
      policyRevision: out.decision.policyRevision,
    });
  }
  if (out.status === 'approval_required') {
    return {
      status: 'approval_required',
      approvalId: out.approval.id,
      reasonCodes: out.decision.reasonCodes,
    };
  }
  return {
    status: 'executed',
    replayed: out.replayed,
    result: out.execution.result,
    reasonCodes: out.decision.reasonCodes,
  };
}

export function gitLeaseRoutes(
  app: FastifyInstance,
  deps: { broker: ActionBroker | null; git: GitLifecycleService | null },
  h: GitLeaseRouteHelpers,
): void {
  const running = async (
    req: FastifyRequest,
    s: EngineScope,
    ref: LeaseRef,
    lease: Static<typeof LeaseRefBody>,
    action: string,
  ) => {
    await h.requireValidLease(req, s, ref, lease, action);
    const t = await requireTask(s, ref.taskId);
    if (t.state !== 'RUNNING') throw h.staleLease(req, lease, action, 'TASK_NOT_RUNNING');
  };

  app.post<{ Body: Static<typeof SnapshotRequest> }>(
    '/leases/git/snapshot',
    {
      schema: {
        tags: ['worker-protocol'],
        security: [{ workerSession: [] }],
        summary:
          "Read the task's repository snapshot (task branch head, or the base branch head before the first push). Requires the `repo.read` grant. Content is UNTRUSTED data; the agent never receives a provider credential.",
        body: SnapshotRequest,
        response: h.workerErrors({ 200: SnapshotResponse }),
      },
    },
    async (req) => {
      const git = deps.git;
      if (!git) throw unavailable();
      return h.inLease(req, req.body.lease, 'git.snapshot', async (s, ref) => {
        await running(req, s, ref, req.body.lease, 'git.snapshot');
        return git.snapshot({ ...s }, ref, {
          ...(req.body.maxFiles ? { maxFiles: req.body.maxFiles } : {}),
          ...(req.body.maxBytes ? { maxBytes: req.body.maxBytes } : {}),
        });
      });
    },
  );

  app.post<{ Body: Static<typeof CandidateRequest> }>(
    '/leases/git/candidate',
    {
      schema: {
        tags: ['worker-protocol'],
        security: [{ workerSession: [] }],
        summary:
          "WP-10 (review round 1 B1): the pushed change of the attempt's verification candidate — changed paths vs the base and the content of every changed file at the head, re-hashed against the frozen tree digest. Zone C/D attempts after the blind lock only; anything else (zone A/B, before the lock, foreign attempts) is an identical 404 (audited). Content is UNTRUSTED data.",
        body: CandidateRequest,
        response: h.workerErrors({ 200: CandidateResponse }),
      },
    },
    async (req) => {
      const git = deps.git;
      if (!git) throw unavailable();
      return h.inLease(req, req.body.lease, 'git.candidate_read', async (s, ref) => {
        await h.requireValidLease(req, s, ref, req.body.lease, 'git.candidate_read');
        return git.candidateForReview({ ...s }, ref, (reason) =>
          h.deny(req, {
            action: 'git.candidate_read',
            reasonCode: reason,
            projectId: req.body.lease.projectId,
            resourceId: `task_attempt:${req.body.lease.attemptId}`,
          }),
        );
      });
    },
  );

  app.post<{ Body: Static<typeof PushRequest> }>(
    '/leases/git/push',
    {
      bodyLimit: 8 * 1024 * 1024,
      schema: {
        tags: ['worker-protocol'],
        security: [{ workerSession: [] }],
        summary:
          "Commit + push file changes to the task's own branch `jinxed/task-<taskId>` through the Action Broker (`git.branch.push`; parent SHA precondition, protected paths, size limits). 403 POLICY_DENIED carries the reason codes.",
        body: PushRequest,
        response: h.workerErrors({ 200: BrokerResult }),
      },
    },
    async (req) => {
      const broker = deps.broker;
      if (!deps.git || !broker) throw unavailable();
      const out = await h.inLease(req, req.body.lease, 'git.branch.push', async (s, ref) => {
        await running(req, s, ref, req.body.lease, 'git.branch.push');
        return broker.submit(
          {
            q: s.q,
            organizationId: s.organizationId,
            projectId: s.projectId,
            principal: { id: s.actorId, kind: 'agent', projectRoles: [] },
            correlationId: req.id,
            lease: ref,
          },
          {
            action: 'git.branch.push',
            resourceId: branchResource(req.body.repositoryId, taskBranchName(ref.taskId)),
            payload: {
              parentSha: req.body.parentSha,
              ...(req.body.message ? { message: req.body.message } : {}),
              changes: req.body.changes,
            },
            taskId: ref.taskId,
            idempotencyKey: req.body.idempotencyKey,
          },
        );
      });
      return brokerView(out);
    },
  );

  app.post<{ Body: Static<typeof PullRequestRequest> }>(
    '/leases/git/pull-request',
    {
      schema: {
        tags: ['worker-protocol'],
        security: [{ workerSession: [] }],
        summary:
          'Open the PR of the task branch through the Action Broker (`pr.create`; the body is built from the template and marked as agent-authored). Requires the `pr.create` grant; the policy may require a human approval (202-style `approval_required`).',
        body: PullRequestRequest,
        response: h.workerErrors({ 200: BrokerResult }),
      },
    },
    async (req) => {
      const broker = deps.broker;
      if (!deps.git || !broker) throw unavailable();
      const { lease, idempotencyKey, repositoryId, ...rest } = req.body;
      const out = await h.inLease(req, lease, 'pr.create', async (s, ref) => {
        await running(req, s, ref, lease, 'pr.create');
        return broker.submit(
          {
            q: s.q,
            organizationId: s.organizationId,
            projectId: s.projectId,
            principal: { id: s.actorId, kind: 'agent', projectRoles: [] },
            correlationId: req.id,
            lease: ref,
          },
          {
            action: 'pr.create',
            resourceId: branchResource(repositoryId, taskBranchName(ref.taskId)),
            payload: { ...rest },
            taskId: ref.taskId,
            idempotencyKey,
          },
        );
      });
      return brokerView(out);
    },
  );
}
