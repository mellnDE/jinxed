import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { Type, type Static, type TSchema } from '@sinclair/typebox';
import { JinxedError } from '@jinxed/contracts';
import type { SubmitInput } from '@jinxed/action-broker';
import type { Action } from '@jinxed/authz';
import { taskBranchName } from '@jinxed/git-provider';
import {
  branchResource,
  issueResource,
  loadIssue,
  loadPullRequest,
  loadRepository,
  prResource,
  releaseResource,
  repoResource,
  UUID_RE,
  type GitLifecycleService,
  type GitScope,
  type InstallationRow,
  type IssueRow,
  type MergeAttemptRow,
  type PullRequestRow,
  type ReleaseRow,
  type RepositoryRow,
} from '@jinxed/software-lifecycle';
import type { ApiContext } from '../context';
import { idempotent, inProject, withIdempotencyRetry, type ProjectCtx } from '../access';
import { notFound } from '../errors';
import {
  etag,
  iso,
  requestHash,
  requireIdempotencyKey,
  requireIfMatch,
  requirePrincipal,
} from '../http';
import {
  DateTime,
  idempotencyHeader,
  pageOfSchema,
  ProjectIdParams,
  updateHeaders,
  Uuid,
  withErrors,
} from '../schemas';
import { ActionExecuted, ActionPendingApproval } from '../schemas-governance';
import { brokerPrincipal, denyIfDenied } from './governance';

/**
 * WP-10 Git lifecycle API (ADR-0024, spec §10.1–10.4, §15). Contract for the UI (WP-09):
 *
 * - Registry (owner/admin): installations reference project secrets by NAME (the material stays in the secret broker);
 *   repositories are verified against the provider with a read token of the installation before registration.
 * - Reads (every project member): mirrors of issues / PRs / checks / reviews / merge attempts / releases. Issue and PR
 *   titles/bodies, labels, authors, check and review names come from the provider and are UNTRUSTED DATA
 *   (`contentTrust: "untrusted"`) — display them escaped, never interpret them.
 * - Every provider WRITE is an Action Broker action (issue.create/update/comment, pr.create/update/comment,
 *   review.publish, pr.merge, release.create): 200 executed, 202 approval required (a second human approves the
 *   approval; resubmit the identical request with `approvalId`), 403 POLICY_DENIED with reason codes. External writes
 *   are disabled until the project's external action scope names `git:<repositoryId>` and the policy allows them.
 * - Merge is two-phase and SHA-bound: `expectedHeadSha` is the approval's resource version; the gate (verification
 *   ACCEPTED at that head, CI green, approvals at that head, no protected path, allowed target) is evaluated live and
 *   re-checked by the database; the provider merge carries the expected-head precondition. A timeout yields
 *   `mergeAttempt.status = "uncertain"`, resolved by reconciliation — never by a second merge call.
 */
const GitSha = Type.String({ pattern: '^[0-9a-f]{40}$' });
const Nullable = <T extends TSchema>(t: T) => Type.Union([t, Type.Null()]);
const Untrusted = Type.Literal('untrusted');
const StrList = (max: number, len: number) =>
  Type.Array(Type.String({ minLength: 1, maxLength: len }), { maxItems: max });

const InstallationView = Type.Object({
  id: Uuid,
  provider: Type.String(),
  externalId: Type.String(),
  keySecretName: Type.String(),
  webhookSecretName: Type.String(),
  permissions: Type.Array(Type.String()),
  botLogin: Type.Union([Type.String(), Type.Null()]),
  status: Type.String(),
  version: Type.Integer(),
  createdAt: DateTime,
});
const RepositoryView = Type.Object({
  id: Uuid,
  installationId: Uuid,
  provider: Type.String(),
  providerRepoId: Type.String(),
  fullName: Type.String(),
  defaultBranch: Type.String(),
  visibility: Type.String(),
  allowedTargetBranches: Type.Array(Type.String()),
  protectedPaths: Type.Array(Type.String()),
  requiredChecks: Type.Array(Type.String()),
  requiredApprovals: Type.Integer(),
  issueTaskLabels: Type.Array(Type.String()),
  mergeMethod: Type.String(),
  status: Type.String(),
  lastReconciledAt: Nullable(DateTime),
  externalResource: Type.String(),
  version: Type.Integer(),
  createdAt: DateTime,
});
const IssueView = Type.Object({
  id: Uuid,
  repositoryId: Uuid,
  number: Type.Integer(),
  title: Type.String(),
  body: Type.String(),
  state: Type.String(),
  labels: Type.Array(Type.String()),
  author: Type.String(),
  triage: Type.Object({
    category: Type.String(),
    priority: Type.String(),
    confidential: Type.Boolean(),
  }),
  originTaskId: Nullable(Uuid),
  workTaskId: Nullable(Uuid),
  contentTrust: Untrusted,
  syncedAt: DateTime,
  version: Type.Integer(),
});
const CheckView = Type.Object({
  name: Type.String(),
  status: Type.String(),
  conclusion: Nullable(Type.String()),
  sha: GitSha,
});
const ReviewView = Type.Object({
  reviewer: Type.String(),
  state: Type.String(),
  commitSha: GitSha,
  submittedAt: DateTime,
});
const PullRequestView = Type.Object({
  id: Uuid,
  repositoryId: Uuid,
  number: Type.Integer(),
  taskId: Nullable(Uuid),
  title: Type.String(),
  body: Type.String(),
  state: Type.String(),
  headBranch: Type.String(),
  headSha: GitSha,
  baseBranch: Type.String(),
  baseSha: GitSha,
  draft: Type.Boolean(),
  fromFork: Type.Boolean(),
  author: Type.String(),
  mergeable: Nullable(Type.Boolean()),
  mergeState: Type.String(),
  mergeSha: Nullable(GitSha),
  contentTrust: Untrusted,
  syncedAt: DateTime,
  version: Type.Integer(),
});
const PullRequestDetail = Type.Object({
  ...PullRequestView.properties,
  checks: Type.Array(CheckView),
  reviews: Type.Array(ReviewView),
});
const MergeAttemptView = Type.Object({
  id: Uuid,
  pullRequestId: Uuid,
  expectedHeadSha: GitSha,
  verificationRunId: Uuid,
  method: Type.String(),
  status: Type.String(),
  reason: Nullable(Type.String()),
  mergeSha: Nullable(GitSha),
  requestedBy: Uuid,
  createdAt: DateTime,
  updatedAt: DateTime,
});
const GateReportView = Type.Object({
  eligible: Type.Boolean(),
  reasons: Type.Array(Type.String()),
  headSha: Type.String(),
  requiredChecks: Type.Array(
    Type.Object({
      name: Type.String(),
      conclusion: Nullable(Type.String()),
      status: Type.String(),
    }),
  ),
  approvals: Type.Object({
    required: Type.Integer(),
    valid: Type.Array(Type.String()),
    // M1: provider reviews that do not count (no write/maintain/admin, bots, the author, other SHA)
    ignored: Type.Array(Type.String()),
  }),
  protectedPathHits: Type.Array(Type.String()),
  verification: Type.Object({
    headSha: Nullable(Type.String()),
    outcome: Nullable(Type.String()),
    atHead: Type.Boolean(),
    // B1: the verified tree digest equals the live tree at the head
    treeMatches: Type.Boolean(),
  }),
});
const EligibilityView = Type.Object({
  pullRequestId: Uuid,
  expectedHeadSha: GitSha,
  verificationRunId: Nullable(Uuid),
  report: GateReportView,
});
const ReleaseView = Type.Object({
  id: Uuid,
  repositoryId: Uuid,
  tag: Type.String(),
  targetSha: GitSha,
  previousSha: Nullable(GitSha),
  pullRequestIds: Type.Array(Uuid),
  changelog: Type.String(),
  rollbackPlan: Type.Record(Type.String(), Type.Unknown()),
  status: Type.String(),
  providerReleaseId: Nullable(Type.String()),
  version: Type.Integer(),
  createdAt: DateTime,
});
const ReconcileView = Type.Object({
  repositories: Type.Integer(),
  issues: Type.Integer(),
  pullRequests: Type.Integer(),
  tasksCreated: Type.Integer(),
  mergesReconciled: Type.Integer(),
  errors: Type.Array(Type.String()),
});

const MergeExecuted = Type.Object({
  ...ActionExecuted.properties,
  mergeAttempt: Nullable(MergeAttemptView),
});

// ---------------------------------------------------------------------------------------------------------------
// Bodies

const PermissionGroup = Type.Union(['read', 'write', 'merge'].map((p) => Type.Literal(p)));
const SecretName = Type.String({ pattern: '^[a-z0-9][a-z0-9_.-]{0,99}$' });
const CreateInstallation = Type.Object(
  {
    provider: Type.Union([Type.Literal('fake'), Type.Literal('github')]),
    externalId: Type.String({ pattern: '^[A-Za-z0-9_-]{1,64}$' }),
    keySecretName: SecretName,
    webhookSecretName: SecretName,
    permissions: Type.Array(PermissionGroup, { minItems: 1, maxItems: 3, uniqueItems: true }),
    // the installation's own provider login (GitHub `<app-slug>[bot]`): its reviews never count as approvals
    botLogin: Type.Optional(
      Type.String({ pattern: '^[A-Za-z0-9][A-Za-z0-9._-]{0,90}(\\[bot\\])?$', maxLength: 100 }),
    ),
  },
  { additionalProperties: false },
);
const RepoSettings = {
  allowedTargetBranches: Type.Optional(StrList(20, 200)),
  protectedPaths: Type.Optional(StrList(100, 300)),
  requiredChecks: Type.Optional(StrList(50, 200)),
  requiredApprovals: Type.Optional(Type.Integer({ minimum: 1, maximum: 10 })),
  issueTaskLabels: Type.Optional(StrList(20, 100)),
  mergeMethod: Type.Optional(
    Type.Union([Type.Literal('merge'), Type.Literal('squash'), Type.Literal('rebase')]),
  ),
};
const CreateRepository = Type.Object(
  {
    installationId: Uuid,
    providerRepoId: Type.String({ pattern: '^[A-Za-z0-9_-]{1,64}$' }),
    fullName: Type.String({ pattern: '^[A-Za-z0-9_.-]{1,100}/[A-Za-z0-9_.-]{1,100}$' }),
    ...RepoSettings,
  },
  { additionalProperties: false },
);
const PatchRepository = Type.Object(RepoSettings, { additionalProperties: false });
const Approvable = {
  approvalId: Type.Optional(Uuid),
  approvalTtlSeconds: Type.Optional(Type.Integer({ minimum: 1, maximum: 86_400 })),
};
const CreateIssue = Type.Object(
  {
    title: Type.String({ minLength: 1, maxLength: 300 }),
    body: Type.Optional(Type.String({ maxLength: 16_000 })),
    labels: Type.Optional(StrList(20, 100)),
    ...Approvable,
  },
  { additionalProperties: false },
);
const PatchIssue = Type.Object(
  {
    title: Type.Optional(Type.String({ minLength: 1, maxLength: 300 })),
    body: Type.Optional(Type.String({ maxLength: 16_000 })),
    labels: Type.Optional(StrList(20, 100)),
    state: Type.Optional(Type.Union([Type.Literal('open'), Type.Literal('closed')])),
    ...Approvable,
  },
  { additionalProperties: false },
);
const CommentBody = Type.Object(
  { body: Type.String({ minLength: 1, maxLength: 10_000 }), ...Approvable },
  { additionalProperties: false },
);
const CreatePullRequest = Type.Object(
  {
    taskId: Uuid,
    title: Type.String({ minLength: 1, maxLength: 300 }),
    goal: Type.Optional(Type.String({ maxLength: 2000 })),
    change: Type.Optional(Type.String({ maxLength: 4000 })),
    evidence: Type.Optional(StrList(20, 300)),
    risks: Type.Optional(StrList(20, 300)),
    rollback: Type.Optional(Type.String({ maxLength: 1000 })),
    base: Type.Optional(Type.String({ minLength: 1, maxLength: 200 })),
    draft: Type.Optional(Type.Boolean()),
    ...Approvable,
  },
  { additionalProperties: false },
);
const PatchPullRequest = Type.Object(
  {
    title: Type.Optional(Type.String({ minLength: 1, maxLength: 300 })),
    body: Type.Optional(Type.String({ maxLength: 20_000 })),
    state: Type.Optional(Type.Union([Type.Literal('open'), Type.Literal('closed')])),
    ...Approvable,
  },
  { additionalProperties: false },
);
const ReviewBody = Type.Object(
  {
    headSha: GitSha,
    event: Type.Union([
      Type.Literal('COMMENT'),
      Type.Literal('REQUEST_CHANGES'),
      Type.Literal('APPROVE'),
    ]),
    body: Type.String({ minLength: 1, maxLength: 20_000 }),
    ...Approvable,
  },
  { additionalProperties: false },
);
const MergeBody = Type.Object(
  {
    expectedHeadSha: GitSha,
    method: Type.Optional(
      Type.Union([Type.Literal('merge'), Type.Literal('squash'), Type.Literal('rebase')]),
    ),
    ...Approvable,
  },
  { additionalProperties: false },
);
const DraftRelease = Type.Object(
  {
    tag: Type.String({ minLength: 1, maxLength: 100 }),
    targetSha: Type.Optional(GitSha),
    previousSha: Type.Optional(GitSha),
  },
  { additionalProperties: false },
);
const PublishRelease = Type.Object({ ...Approvable }, { additionalProperties: false });

const RepoParams = Type.Object({ projectId: Uuid, repositoryId: Uuid });
const InstParams = Type.Object({ projectId: Uuid, installationId: Uuid });
const IssueParams = Type.Object({ projectId: Uuid, issueId: Uuid });
const PrParams = Type.Object({ projectId: Uuid, pullRequestId: Uuid });
const ReleaseParams = Type.Object({ projectId: Uuid, releaseId: Uuid });
const ListQuery = Type.Object(
  {
    repositoryId: Type.Optional(Uuid),
    state: Type.Optional(Type.String({ pattern: '^[a-z]{1,20}$' })),
  },
  { additionalProperties: false },
);

// ---------------------------------------------------------------------------------------------------------------
// Views

const toInstallation = (r: InstallationRow): Static<typeof InstallationView> => ({
  id: r.id,
  provider: r.provider,
  externalId: r.external_id,
  keySecretName: r.key_secret_name,
  webhookSecretName: r.webhook_secret_name,
  permissions: r.permissions,
  botLogin: r.bot_login,
  status: r.status,
  version: r.version,
  createdAt: iso(r.created_at)!,
});
const toRepository = (r: RepositoryRow): Static<typeof RepositoryView> => ({
  id: r.id,
  installationId: r.installation_id,
  provider: r.provider,
  providerRepoId: r.provider_repo_id,
  fullName: r.full_name,
  defaultBranch: r.default_branch,
  visibility: r.visibility,
  allowedTargetBranches: r.allowed_target_branches,
  protectedPaths: r.protected_paths,
  requiredChecks: r.required_checks,
  requiredApprovals: r.required_approvals,
  issueTaskLabels: r.issue_task_labels,
  mergeMethod: r.merge_method,
  status: r.status,
  lastReconciledAt: iso(r.last_reconciled_at),
  externalResource: repoResource(r.id),
  version: r.version,
  createdAt: iso(r.created_at)!,
});
const toIssue = (r: IssueRow): Static<typeof IssueView> => ({
  id: r.id,
  repositoryId: r.repository_id,
  number: r.number,
  title: r.title,
  body: r.body,
  state: r.state,
  labels: r.labels,
  author: r.author,
  triage: {
    category: r.triage_category,
    priority: r.triage_priority,
    confidential: r.confidential,
  },
  originTaskId: r.origin_task_id,
  workTaskId: r.linked_task_id ?? null,
  contentTrust: 'untrusted',
  syncedAt: iso(r.synced_at)!,
  version: r.version,
});
const toPullRequest = (r: PullRequestRow): Static<typeof PullRequestView> => ({
  id: r.id,
  repositoryId: r.repository_id,
  number: r.number,
  taskId: r.task_id,
  title: r.title,
  body: r.body,
  state: r.state,
  headBranch: r.head_branch,
  headSha: r.head_sha,
  baseBranch: r.base_branch,
  baseSha: r.base_sha,
  draft: r.draft,
  fromFork: r.from_fork,
  author: r.author,
  mergeable: r.mergeable,
  mergeState: r.merge_state,
  mergeSha: r.merge_sha,
  contentTrust: 'untrusted',
  syncedAt: iso(r.synced_at)!,
  version: r.version,
});
const toAttempt = (r: MergeAttemptRow): Static<typeof MergeAttemptView> => ({
  id: r.id,
  pullRequestId: r.pull_request_id,
  expectedHeadSha: r.expected_head_sha,
  verificationRunId: r.verification_run_id,
  method: r.method,
  status: r.status,
  reason: r.reason,
  mergeSha: r.merge_sha,
  requestedBy: r.requested_by,
  createdAt: iso(r.created_at)!,
  updatedAt: iso(r.updated_at)!,
});
const toRelease = (r: ReleaseRow): Static<typeof ReleaseView> => ({
  id: r.id,
  repositoryId: r.repository_id,
  tag: r.tag,
  targetSha: r.target_sha,
  previousSha: r.previous_sha,
  pullRequestIds: r.pull_request_ids,
  changelog: r.changelog,
  rollbackPlan: r.rollback_plan,
  status: r.status,
  providerReleaseId: r.provider_release_id,
  version: r.version,
  createdAt: iso(r.created_at)!,
});

// ---------------------------------------------------------------------------------------------------------------

const ISSUE_SELECT = `SELECT i.*, l.task_id AS linked_task_id FROM jinxed.git_issues i
  LEFT JOIN jinxed.git_issue_task_links l ON l.organization_id = i.organization_id AND l.project_id = i.project_id
    AND l.issue_id = i.id`;

const versionConflict = () =>
  new JinxedError('CONFLICT', 'version mismatch', { reason: 'VERSION_MISMATCH' });

type ApprovableBody = { approvalId?: string; approvalTtlSeconds?: number };
type BrokerAction = Omit<SubmitInput, 'idempotencyKey' | 'approvalId' | 'approvalTtlSeconds'>;

export function gitRoutes(app: FastifyInstance, ctx: ApiContext): void {
  const service = (): GitLifecycleService => {
    if (!ctx.git) {
      throw new JinxedError('DEPENDENCY_UNAVAILABLE', 'git provider not configured', {
        reason: 'GIT_NOT_CONFIGURED',
      });
    }
    return ctx.git;
  };
  const scopeOf = (req: FastifyRequest, p: ProjectCtx): GitScope => ({
    q: p.q,
    organizationId: p.organizationId,
    projectId: p.project.id,
    actorId: requirePrincipal(req).id,
    correlationId: req.id,
  });
  const run = <T>(
    req: FastifyRequest,
    projectId: string,
    action: Action,
    fn: (s: GitScope, p: ProjectCtx) => Promise<T>,
  ): Promise<T> => {
    service();
    return inProject(ctx, req, projectId, action, { lock: false }, (p) => fn(scopeOf(req, p), p));
  };
  /** POST with Idempotency-Key replay (registry and other non-broker mutations). */
  const mutate = (
    req: FastifyRequest,
    reply: FastifyReply,
    projectId: string,
    action: Action,
    status: number,
    fn: (s: GitScope) => Promise<unknown>,
  ) => {
    service();
    return withIdempotencyRetry(reply, () =>
      inProject(ctx, req, projectId, action, { lock: false }, (p) =>
        idempotent(req, p.q, { organizationId: p.organizationId, projectId }, async () => ({
          status,
          body: await fn(scopeOf(req, p)),
        })),
      ),
    );
  };
  /**
   * A provider write through the Action Broker: the action is built inside the request transaction from the
   * persisted mirror (resource id, versions), then evaluated, approved if required, executed and audited.
   */
  const submit = async (
    req: FastifyRequest<{ Params: { projectId: string }; Body: ApprovableBody }>,
    reply: FastifyReply,
    action: Action,
    build: (s: GitScope) => Promise<BrokerAction>,
  ) => {
    service();
    const projectId = req.params.projectId;
    // PATCH (If-Match required, Idempotency-Key optional): a missing key is derived from the version + request so an
    // identical retry at the same version replays instead of writing twice.
    const key =
      req.method === 'PATCH' && req.headers['idempotency-key'] === undefined
        ? `patch-${requireIfMatch(req)}-${requestHash(req.body).slice(0, 40)}`
        : requireIdempotencyKey(req);
    const out = await inProject(ctx, req, projectId, action, { lock: false }, async (p) => {
      const s = scopeOf(req, p);
      const input = await build(s);
      return ctx.broker.submit(
        {
          q: p.q,
          organizationId: p.organizationId,
          projectId,
          principal: brokerPrincipal(req, projectId),
          correlationId: req.id,
        },
        {
          ...input,
          idempotencyKey: key,
          ...(req.body.approvalId ? { approvalId: req.body.approvalId } : {}),
          ...(req.body.approvalTtlSeconds
            ? { approvalTtlSeconds: req.body.approvalTtlSeconds }
            : {}),
        },
      );
    });
    const res = denyIfDenied(out);
    if (res.status === 'approval_required') return reply.status(202).send(res);
    if (res.replayed) reply.header('idempotent-replayed', 'true');
    return reply.status(200).send(res);
  };
  const brokerResponse = (ok: TSchema = ActionExecuted) =>
    withErrors({ 200: ok, 202: ActionPendingApproval });

  const requireRepo = async (s: GitScope, id: string) => {
    const r = await loadRepository(s, id);
    if (!r) throw notFound();
    return r;
  };
  const requireIssue = async (s: GitScope, id: string) => {
    const r = await loadIssue(s, { id });
    if (!r) throw notFound();
    return r;
  };
  const requirePr = async (s: GitScope, id: string) => {
    const r = await loadPullRequest(s, { id });
    if (!r) throw notFound();
    return r;
  };

  // ------------------------------------------------------------------------------------------- installations

  app.get<{ Params: { projectId: string } }>(
    '/projects/:projectId/git/installations',
    {
      schema: {
        tags: ['git'],
        params: ProjectIdParams,
        response: withErrors({ 200: pageOfSchema(InstallationView) }),
      },
    },
    async (req) =>
      run(req, req.params.projectId, 'project.git.read', async (s) => {
        const rows = (
          await s.q.query<InstallationRow>(
            `SELECT * FROM jinxed.git_installations WHERE organization_id = $1 AND project_id = $2
             ORDER BY created_at DESC LIMIT 200`,
            [s.organizationId, s.projectId],
          )
        ).rows;
        return { items: rows.map(toInstallation), nextCursor: null };
      }),
  );

  app.post<{ Params: { projectId: string }; Body: Static<typeof CreateInstallation> }>(
    '/projects/:projectId/git/installations',
    {
      schema: {
        tags: ['git'],
        summary:
          'Register a provider installation (owner/admin). The key and webhook secret are referenced by the NAME of a registered project secret with purpose git.provider.token / git.webhook.verify; no secret material is accepted or returned.',
        params: ProjectIdParams,
        headers: idempotencyHeader,
        body: CreateInstallation,
        response: withErrors({ 201: InstallationView }),
      },
    },
    async (req, reply) =>
      mutate(req, reply, req.params.projectId, 'project.git.manage', 201, async (s) =>
        toInstallation(await service().registerInstallation(s, req.body)),
      ),
  );

  app.post<{ Params: { projectId: string; installationId: string } }>(
    '/projects/:projectId/git/installations/:installationId/revoke',
    {
      schema: {
        tags: ['git'],
        summary:
          'Revoke an installation (owner/admin, If-Match). Its repositories are revoked too; every later provider action is refused (INSTALLATION_REVOKED / REPOSITORY_NOT_ACTIVE).',
        params: InstParams,
        headers: updateHeaders,
        response: withErrors({ 200: InstallationView }),
      },
    },
    async (req, reply) => {
      const expected = requireIfMatch(req);
      const row = await run(req, req.params.projectId, 'project.git.manage', (s) =>
        service().revokeInstallation(s, req.params.installationId, expected),
      );
      return reply.header('etag', etag(row.version)).send(toInstallation(row));
    },
  );

  // -------------------------------------------------------------------------------------------- repositories

  app.get<{ Params: { projectId: string } }>(
    '/projects/:projectId/git/repositories',
    {
      schema: {
        tags: ['git'],
        params: ProjectIdParams,
        response: withErrors({ 200: pageOfSchema(RepositoryView) }),
      },
    },
    async (req) =>
      run(req, req.params.projectId, 'project.git.read', async (s) => {
        const rows = (
          await s.q.query<RepositoryRow>(
            `SELECT * FROM jinxed.git_repositories WHERE organization_id = $1 AND project_id = $2
             ORDER BY created_at DESC LIMIT 200`,
            [s.organizationId, s.projectId],
          )
        ).rows;
        return { items: rows.map(toRepository), nextCursor: null };
      }),
  );

  app.post<{ Params: { projectId: string }; Body: Static<typeof CreateRepository> }>(
    '/projects/:projectId/git/repositories',
    {
      schema: {
        tags: ['git'],
        summary:
          'Register a repository of an active installation (owner/admin). The provider confirms id, name, default branch and visibility with a read-scoped token first. Agent actions additionally need `git:<repositoryId>` in the external action scope.',
        params: ProjectIdParams,
        headers: idempotencyHeader,
        body: CreateRepository,
        response: withErrors({ 201: RepositoryView }),
      },
    },
    async (req, reply) =>
      mutate(req, reply, req.params.projectId, 'project.git.manage', 201, async (s) =>
        toRepository(await service().registerRepository(s, req.body)),
      ),
  );

  app.get<{ Params: { projectId: string; repositoryId: string } }>(
    '/projects/:projectId/git/repositories/:repositoryId',
    {
      schema: { tags: ['git'], params: RepoParams, response: withErrors({ 200: RepositoryView }) },
    },
    async (req, reply) => {
      const r = await run(req, req.params.projectId, 'project.git.read', (s) =>
        requireRepo(s, req.params.repositoryId),
      );
      return reply.header('etag', etag(r.version)).send(toRepository(r));
    },
  );

  app.patch<{
    Params: { projectId: string; repositoryId: string };
    Body: Static<typeof PatchRepository>;
  }>(
    '/projects/:projectId/git/repositories/:repositoryId',
    {
      schema: {
        tags: ['git'],
        summary: 'Change repository rules (owner/admin, If-Match).',
        params: RepoParams,
        headers: updateHeaders,
        body: PatchRepository,
        response: withErrors({ 200: RepositoryView }),
      },
    },
    async (req, reply) => {
      const expected = requireIfMatch(req);
      const r = await run(req, req.params.projectId, 'project.git.manage', (s) =>
        service().updateRepository(s, req.params.repositoryId, expected, req.body),
      );
      return reply.header('etag', etag(r.version)).send(toRepository(r));
    },
  );

  app.post<{ Params: { projectId: string; repositoryId: string } }>(
    '/projects/:projectId/git/repositories/:repositoryId/revoke',
    {
      schema: {
        tags: ['git'],
        summary: 'Revoke a repository (owner/admin, If-Match); irreversible.',
        params: RepoParams,
        headers: updateHeaders,
        response: withErrors({ 200: RepositoryView }),
      },
    },
    async (req, reply) => {
      const expected = requireIfMatch(req);
      const r = await run(req, req.params.projectId, 'project.git.manage', (s) =>
        service().revokeRepository(s, req.params.repositoryId, expected),
      );
      return reply.header('etag', etag(r.version)).send(toRepository(r));
    },
  );

  app.post<{ Params: { projectId: string } }>(
    '/projects/:projectId/git/reconcile',
    {
      schema: {
        tags: ['git'],
        summary:
          'Poll the provider now (owner/admin/operator): issues, PRs, checks, reviews, labelled issues → tasks, open merge intents. Runs as the system principal after the caller was authorized.',
        params: ProjectIdParams,
        headers: idempotencyHeader,
        response: withErrors({ 200: ReconcileView }),
      },
    },
    async (req) => {
      const git = service();
      const { organizationId, projectId } = await run(
        req,
        req.params.projectId,
        'project.git.reconcile',
        async (s) => ({ organizationId: s.organizationId, projectId: s.projectId }),
      );
      return git.reconcileProject(git.system(organizationId, projectId));
    },
  );

  // ------------------------------------------------------------------------------------------------- issues

  app.get<{ Params: { projectId: string }; Querystring: Static<typeof ListQuery> }>(
    '/projects/:projectId/git/issues',
    {
      schema: {
        tags: ['git'],
        params: ProjectIdParams,
        querystring: ListQuery,
        response: withErrors({ 200: pageOfSchema(IssueView) }),
      },
    },
    async (req) =>
      run(req, req.params.projectId, 'project.git.read', async (s) => {
        const rows = (
          await s.q.query<IssueRow>(
            `${ISSUE_SELECT} WHERE i.organization_id = $1 AND i.project_id = $2
               AND ($3::uuid IS NULL OR i.repository_id = $3) AND ($4::text IS NULL OR i.state = $4)
             ORDER BY i.repository_id, i.number DESC LIMIT 200`,
            [
              s.organizationId,
              s.projectId,
              req.query.repositoryId ?? null,
              req.query.state ?? null,
            ],
          )
        ).rows;
        return { items: rows.map(toIssue), nextCursor: null };
      }),
  );

  app.get<{ Params: { projectId: string; issueId: string } }>(
    '/projects/:projectId/git/issues/:issueId',
    { schema: { tags: ['git'], params: IssueParams, response: withErrors({ 200: IssueView }) } },
    async (req, reply) => {
      const r = await run(req, req.params.projectId, 'project.git.read', (s) =>
        requireIssue(s, req.params.issueId),
      );
      return reply.header('etag', etag(r.version)).send(toIssue(r));
    },
  );

  app.post<{
    Params: { projectId: string; repositoryId: string };
    Body: Static<typeof CreateIssue>;
  }>(
    '/projects/:projectId/git/repositories/:repositoryId/issues',
    {
      schema: {
        tags: ['git'],
        summary:
          'Create an issue (Action Broker `issue.create`; duplicate titles and security details in public repositories are refused).',
        params: RepoParams,
        headers: idempotencyHeader,
        body: CreateIssue,
        response: brokerResponse(),
      },
    },
    async (req, reply) =>
      submit(req, reply, 'project.git.write', async (s) => {
        const repo = await requireRepo(s, req.params.repositoryId);
        const { approvalId: _a, approvalTtlSeconds: _t, ...payload } = req.body;
        return { action: 'issue.create', resourceId: repoResource(repo.id), payload };
      }),
  );

  app.patch<{ Params: { projectId: string; issueId: string }; Body: Static<typeof PatchIssue> }>(
    '/projects/:projectId/git/issues/:issueId',
    {
      schema: {
        tags: ['git'],
        summary:
          'Edit / close / reopen an issue (Action Broker `issue.update`; If-Match = the mirrored issue version).',
        params: IssueParams,
        headers: updateHeaders,
        body: PatchIssue,
        response: brokerResponse(),
      },
    },
    async (req, reply) =>
      submit(req, reply, 'project.git.write', async (s) => {
        const issue = await requireIssue(s, req.params.issueId);
        if (issue.version !== requireIfMatch(req)) throw versionConflict();
        const { approvalId: _a, approvalTtlSeconds: _t, ...payload } = req.body;
        return {
          action: 'issue.update',
          resourceId: issueResource(issue.repository_id, issue.number),
          resourceVersion: String(issue.version),
          payload,
        };
      }),
  );

  app.post<{ Params: { projectId: string; issueId: string }; Body: Static<typeof CommentBody> }>(
    '/projects/:projectId/git/issues/:issueId/comments',
    {
      schema: {
        tags: ['git'],
        summary: 'Comment on an issue (Action Broker `issue.comment`).',
        params: IssueParams,
        headers: idempotencyHeader,
        body: CommentBody,
        response: brokerResponse(),
      },
    },
    async (req, reply) =>
      submit(req, reply, 'project.git.write', async (s) => {
        const issue = await requireIssue(s, req.params.issueId);
        return {
          action: 'issue.comment',
          resourceId: issueResource(issue.repository_id, issue.number),
          payload: { body: req.body.body },
        };
      }),
  );

  app.post<{ Params: { projectId: string; issueId: string } }>(
    '/projects/:projectId/git/issues/:issueId/task',
    {
      schema: {
        tags: ['git'],
        summary:
          'Create the task of an open issue and link it (writer). One task per issue; the issue text enters the task only as an untrusted envelope. 409 ISSUE_NOT_OPEN / ISSUE_DUPLICATE_OR_BUDGET.',
        params: IssueParams,
        headers: idempotencyHeader,
        response: withErrors({ 201: IssueView }),
      },
    },
    async (req, reply) =>
      mutate(req, reply, req.params.projectId, 'project.git.write', 201, async (s) =>
        toIssue(await service().taskFromIssue(s, req.params.issueId)),
      ),
  );

  // ------------------------------------------------------------------------------------------ pull requests

  app.get<{ Params: { projectId: string }; Querystring: Static<typeof ListQuery> }>(
    '/projects/:projectId/git/pull-requests',
    {
      schema: {
        tags: ['git'],
        params: ProjectIdParams,
        querystring: ListQuery,
        response: withErrors({ 200: pageOfSchema(PullRequestView) }),
      },
    },
    async (req) =>
      run(req, req.params.projectId, 'project.git.read', async (s) => {
        const rows = (
          await s.q.query<PullRequestRow>(
            `SELECT * FROM jinxed.git_pull_requests WHERE organization_id = $1 AND project_id = $2
               AND ($3::uuid IS NULL OR repository_id = $3) AND ($4::text IS NULL OR state = $4)
             ORDER BY repository_id, number DESC LIMIT 200`,
            [
              s.organizationId,
              s.projectId,
              req.query.repositoryId ?? null,
              req.query.state ?? null,
            ],
          )
        ).rows;
        return { items: rows.map(toPullRequest), nextCursor: null };
      }),
  );

  app.get<{ Params: { projectId: string; pullRequestId: string } }>(
    '/projects/:projectId/git/pull-requests/:pullRequestId',
    {
      schema: {
        tags: ['git'],
        summary: 'A PR with the mirrored checks and reviews at its current head SHA.',
        params: PrParams,
        response: withErrors({ 200: PullRequestDetail }),
      },
    },
    async (req, reply) => {
      const out = await run(req, req.params.projectId, 'project.git.read', async (s) => {
        const pr = await requirePr(s, req.params.pullRequestId);
        const checks = (
          await s.q.query<{ name: string; status: string; conclusion: string | null; sha: string }>(
            `SELECT name, status, conclusion, sha FROM jinxed.git_checks
             WHERE organization_id = $1 AND project_id = $2 AND repository_id = $3 AND sha = $4 ORDER BY name`,
            [s.organizationId, s.projectId, pr.repository_id, pr.head_sha],
          )
        ).rows;
        const reviews = (
          await s.q.query<{
            reviewer: string;
            state: string;
            commit_sha: string;
            submitted_at: Date;
          }>(
            `SELECT reviewer, state, commit_sha, submitted_at FROM jinxed.git_pr_reviews
             WHERE organization_id = $1 AND project_id = $2 AND pull_request_id = $3 ORDER BY submitted_at`,
            [s.organizationId, s.projectId, pr.id],
          )
        ).rows;
        return { pr, checks, reviews };
      });
      return reply.header('etag', etag(out.pr.version)).send({
        ...toPullRequest(out.pr),
        checks: out.checks,
        reviews: out.reviews.map((r) => ({
          reviewer: r.reviewer,
          state: r.state,
          commitSha: r.commit_sha,
          submittedAt: iso(r.submitted_at)!,
        })),
      });
    },
  );

  app.post<{
    Params: { projectId: string; repositoryId: string };
    Body: Static<typeof CreatePullRequest>;
  }>(
    '/projects/:projectId/git/repositories/:repositoryId/pull-requests',
    {
      schema: {
        tags: ['git'],
        summary:
          "Open the PR of a task's branch `jinxed/task-<taskId>` (Action Broker `pr.create`; the body follows the PR template and is marked agent/jinxed-authored).",
        params: RepoParams,
        headers: idempotencyHeader,
        body: CreatePullRequest,
        response: brokerResponse(),
      },
    },
    async (req, reply) =>
      submit(req, reply, 'project.git.write', async (s) => {
        const repo = await requireRepo(s, req.params.repositoryId);
        const { approvalId: _a, approvalTtlSeconds: _t, ...payload } = req.body;
        return {
          action: 'pr.create',
          resourceId: branchResource(repo.id, taskBranchName(req.body.taskId)),
          payload,
        };
      }),
  );

  app.patch<{
    Params: { projectId: string; pullRequestId: string };
    Body: Static<typeof PatchPullRequest>;
  }>(
    '/projects/:projectId/git/pull-requests/:pullRequestId',
    {
      schema: {
        tags: ['git'],
        summary:
          'Edit / close / reopen a PR (Action Broker `pr.update`; If-Match = the mirrored PR version; refused while a merge is in progress).',
        params: PrParams,
        headers: updateHeaders,
        body: PatchPullRequest,
        response: brokerResponse(),
      },
    },
    async (req, reply) =>
      submit(req, reply, 'project.git.write', async (s) => {
        const pr = await requirePr(s, req.params.pullRequestId);
        if (pr.version !== requireIfMatch(req)) throw versionConflict();
        const { approvalId: _a, approvalTtlSeconds: _t, ...payload } = req.body;
        return {
          action: 'pr.update',
          resourceId: prResource(pr.repository_id, pr.number),
          resourceVersion: String(pr.version),
          payload,
        };
      }),
  );

  app.post<{
    Params: { projectId: string; pullRequestId: string };
    Body: Static<typeof CommentBody>;
  }>(
    '/projects/:projectId/git/pull-requests/:pullRequestId/comments',
    {
      schema: {
        tags: ['git'],
        summary: 'Comment on a PR (Action Broker `pr.comment`).',
        params: PrParams,
        headers: idempotencyHeader,
        body: CommentBody,
        response: brokerResponse(),
      },
    },
    async (req, reply) =>
      submit(req, reply, 'project.git.write', async (s) => {
        const pr = await requirePr(s, req.params.pullRequestId);
        return {
          action: 'pr.comment',
          resourceId: prResource(pr.repository_id, pr.number),
          payload: { body: req.body.body },
        };
      }),
  );

  app.post<{
    Params: { projectId: string; pullRequestId: string };
    Body: Static<typeof ReviewBody>;
  }>(
    '/projects/:projectId/git/pull-requests/:pullRequestId/reviews',
    {
      schema: {
        tags: ['git'],
        summary:
          'Publish a review bound to `headSha` (Action Broker `review.publish`; refused STALE_HEAD_SHA when the PR head moved). An approval counts for the merge gate only at the head it was given for.',
        params: PrParams,
        headers: idempotencyHeader,
        body: ReviewBody,
        response: brokerResponse(),
      },
    },
    async (req, reply) =>
      submit(req, reply, 'project.git.review', async (s) => {
        const pr = await requirePr(s, req.params.pullRequestId);
        return {
          action: 'review.publish',
          resourceId: prResource(pr.repository_id, pr.number),
          resourceVersion: req.body.headSha,
          payload: { event: req.body.event, body: req.body.body },
        };
      }),
  );

  app.get<{
    Params: { projectId: string; pullRequestId: string };
    Querystring: { expectedHeadSha?: string };
  }>(
    '/projects/:projectId/git/pull-requests/:pullRequestId/merge-eligibility',
    {
      schema: {
        tags: ['git'],
        summary:
          'Read-only merge gate report evaluated LIVE against the provider (fails closed when the provider is unreadable). Defaults to the mirrored head SHA.',
        params: PrParams,
        querystring: Type.Object(
          { expectedHeadSha: Type.Optional(GitSha) },
          { additionalProperties: false },
        ),
        response: withErrors({ 200: EligibilityView }),
      },
    },
    async (req) =>
      run(req, req.params.projectId, 'project.git.read', async (s) => {
        await requirePr(s, req.params.pullRequestId);
        const r = await service().mergeEligibility(
          s,
          req.params.pullRequestId,
          req.query.expectedHeadSha,
        );
        return {
          pullRequestId: r.pr.id,
          expectedHeadSha: req.query.expectedHeadSha ?? r.pr.head_sha,
          verificationRunId: r.verification?.runId ?? null,
          report: r.report,
        };
      }),
  );

  app.post<{
    Params: { projectId: string; pullRequestId: string };
    Body: Static<typeof MergeBody>;
  }>(
    '/projects/:projectId/git/pull-requests/:pullRequestId/merge',
    {
      schema: {
        tags: ['git'],
        summary:
          'Merge (human owner/admin/operator; Action Broker `pr.merge`, approval bound to `expectedHeadSha`). The PR is re-read from the provider first; the gate is evaluated live and re-checked by the database; then ONE provider merge call with the expected-head precondition. 200 → `mergeAttempt.status` merged | failed | uncertain (uncertain is resolved by reconciliation, never by a second merge call).',
        params: PrParams,
        headers: idempotencyHeader,
        body: MergeBody,
        response: brokerResponse(MergeExecuted),
      },
    },
    async (req, reply) => {
      const git = service();
      const projectId = req.params.projectId;
      requireIdempotencyKey(req);
      // 1) authorize + locate, 2) system re-read of the PR (mirror of checks/reviews is system-written; a failure
      // leaves the mirror as is — the live gate then fails closed), 3) the broker action, 4) phase 2.
      const where = await run(req, projectId, 'project.git.merge', async (s) => {
        const pr = await requirePr(s, req.params.pullRequestId);
        return { organizationId: s.organizationId, pr };
      });
      try {
        await git.system(
          where.organizationId,
          projectId,
        )((s) => git.reconcilePullRequest(s, where.pr.id));
      } catch {
        // fail closed later (the gate reads the provider live)
      }
      const out = await inProject(
        ctx,
        req,
        projectId,
        'project.git.merge',
        { lock: false },
        async (p) =>
          ctx.broker.submit(
            {
              q: p.q,
              organizationId: p.organizationId,
              projectId,
              principal: brokerPrincipal(req, projectId),
              correlationId: req.id,
            },
            {
              action: 'pr.merge',
              resourceId: prResource(where.pr.repository_id, where.pr.number),
              resourceVersion: req.body.expectedHeadSha,
              payload: req.body.method ? { method: req.body.method } : {},
              idempotencyKey: requireIdempotencyKey(req),
              ...(req.body.approvalId ? { approvalId: req.body.approvalId } : {}),
              ...(req.body.approvalTtlSeconds
                ? { approvalTtlSeconds: req.body.approvalTtlSeconds }
                : {}),
            },
          ),
      );
      const res = denyIfDenied(out);
      if (res.status === 'approval_required') return reply.status(202).send(res);
      const attemptId = String(res.execution.result['mergeAttemptId'] ?? '');
      // phase 2 (after the broker committed the intent): ONE provider call, outcome recorded by the SYSTEM
      // principal (M2: the requester cannot write merge outcomes); a replay only reads the recorded attempt
      const attempt = !UUID_RE.test(attemptId)
        ? null
        : res.replayed
          ? await run(
              req,
              projectId,
              'project.git.merge',
              async (s) =>
                (
                  await s.q.query<MergeAttemptRow>(
                    `SELECT * FROM jinxed.git_merge_attempts WHERE organization_id = $1 AND project_id = $2
                     AND id = $3`,
                    [s.organizationId, s.projectId, attemptId],
                  )
                ).rows[0] ?? null,
            )
          : await git.system(
              where.organizationId,
              projectId,
            )((s) => git.performMerge(s, attemptId));
      if (res.replayed) reply.header('idempotent-replayed', 'true');
      return reply.status(200).send({ ...res, mergeAttempt: attempt ? toAttempt(attempt) : null });
    },
  );

  app.get<{ Params: { projectId: string; pullRequestId: string } }>(
    '/projects/:projectId/git/pull-requests/:pullRequestId/merge-attempts',
    {
      schema: {
        tags: ['git'],
        params: PrParams,
        response: withErrors({ 200: pageOfSchema(MergeAttemptView) }),
      },
    },
    async (req) =>
      run(req, req.params.projectId, 'project.git.read', async (s) => {
        await requirePr(s, req.params.pullRequestId);
        const rows = (
          await s.q.query<MergeAttemptRow>(
            `SELECT * FROM jinxed.git_merge_attempts WHERE organization_id = $1 AND project_id = $2
               AND pull_request_id = $3 ORDER BY created_at DESC LIMIT 200`,
            [s.organizationId, s.projectId, req.params.pullRequestId],
          )
        ).rows;
        return { items: rows.map(toAttempt), nextCursor: null };
      }),
  );

  // ----------------------------------------------------------------------------------------------- releases

  app.get<{ Params: { projectId: string }; Querystring: Static<typeof ListQuery> }>(
    '/projects/:projectId/git/releases',
    {
      schema: {
        tags: ['git'],
        params: ProjectIdParams,
        querystring: ListQuery,
        response: withErrors({ 200: pageOfSchema(ReleaseView) }),
      },
    },
    async (req) =>
      run(req, req.params.projectId, 'project.git.read', async (s) => {
        const rows = (
          await s.q.query<ReleaseRow>(
            `SELECT * FROM jinxed.git_releases WHERE organization_id = $1 AND project_id = $2
               AND ($3::uuid IS NULL OR repository_id = $3) AND ($4::text IS NULL OR status = $4)
             ORDER BY created_at DESC LIMIT 200`,
            [
              s.organizationId,
              s.projectId,
              req.query.repositoryId ?? null,
              req.query.state ?? null,
            ],
          )
        ).rows;
        return { items: rows.map(toRelease), nextCursor: null };
      }),
  );

  app.post<{
    Params: { projectId: string; repositoryId: string };
    Body: Static<typeof DraftRelease>;
  }>(
    '/projects/:projectId/git/repositories/:repositoryId/releases',
    {
      schema: {
        tags: ['git'],
        summary:
          'Draft a release (owner/admin/operator): changelog from the PRs merged by jinxed since `previousSha`, and a rollback plan. Publishing is a separate broker action.',
        params: RepoParams,
        headers: idempotencyHeader,
        body: DraftRelease,
        response: withErrors({ 201: ReleaseView }),
      },
    },
    async (req, reply) =>
      mutate(req, reply, req.params.projectId, 'project.git.merge', 201, async (s) =>
        toRelease(
          await service().draftRelease(s, { repositoryId: req.params.repositoryId, ...req.body }),
        ),
      ),
  );

  app.post<{
    Params: { projectId: string; releaseId: string };
    Body: Static<typeof PublishRelease>;
  }>(
    '/projects/:projectId/git/releases/:releaseId/publish',
    {
      schema: {
        tags: ['git'],
        summary:
          'Publish a drafted release (Action Broker `release.create`; requires an approval).',
        params: ReleaseParams,
        headers: idempotencyHeader,
        body: PublishRelease,
        response: brokerResponse(),
      },
    },
    async (req, reply) =>
      submit(req, reply, 'project.git.merge', async (s) => {
        const rel = (
          await s.q.query<ReleaseRow>(
            `SELECT * FROM jinxed.git_releases WHERE organization_id = $1 AND project_id = $2 AND id = $3`,
            [s.organizationId, s.projectId, req.params.releaseId],
          )
        ).rows[0];
        if (!rel) throw notFound();
        return {
          action: 'release.create',
          resourceId: releaseResource(rel.repository_id, rel.tag),
          payload: { releaseId: rel.id },
        };
      }),
  );
}
