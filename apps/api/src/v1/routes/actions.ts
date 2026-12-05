import { JinxedError } from '@jinxed/contracts';
import type { FastifyInstance } from 'fastify';
import { Type } from '@sinclair/typebox';
import { APPROVAL_COLUMNS, toApprovalView, type ApprovalView } from '@jinxed/action-broker';
import type { Queryable } from '@jinxed/persistence';
import type { ApiContext } from '../context';
import { inProject, recordDenial, recordProjectMutation } from '../access';
import { notFound } from '../errors';
import { etag, requireIdempotencyKey, requireIfMatch } from '../http';
import {
  idempotencyHeader,
  ifMatchHeader,
  pageOfSchema,
  ProjectIdParams,
  withErrors,
} from '../schemas';
import {
  ActionExecuted,
  ActionPendingApproval,
  ActionSubmitBody,
  Approval,
  ApprovalListQuery,
  ApprovalParams,
  ApprovalRequestBody,
  DecideBody,
} from '../schemas-governance';
import { brokerPrincipal, denyIfDenied } from './governance';

type ApprovalRow = Parameters<typeof toApprovalView>[0];

async function loadApproval(
  q: Queryable,
  organizationId: string,
  projectId: string,
  id: string,
): Promise<ApprovalView | null> {
  const r = await q.query<ApprovalRow>(
    `SELECT ${APPROVAL_COLUMNS} FROM jinxed.approvals WHERE organization_id = $1 AND project_id = $2 AND id = $3`,
    [organizationId, projectId, id],
  );
  return r.rows[0] ? toApprovalView(r.rows[0], new Date()) : null;
}

const decideHeaders = Type.Object({ ...idempotencyHeader.properties, ...ifMatchHeader.properties });

/**
 * Action Broker endpoints (spec §8.1, §14, §15). Only internal/fake executors exist before G03; every submission is
 * evaluated by the policy engine against the persisted state and audited.
 */
export function actionRoutes(app: FastifyInstance, ctx: ApiContext): void {
  app.post<{ Params: { projectId: string }; Body: ActionSubmitBody }>(
    '/projects/:projectId/actions',
    {
      schema: {
        tags: ['actions'],
        summary:
          'Submit an action. 200 = executed (or idempotent replay of the recorded result for the same Idempotency-Key); 202 = approval required (resubmit the identical payload with approvalId after a second person approved); 403 POLICY_DENIED with reason codes.',
        params: ProjectIdParams,
        headers: idempotencyHeader,
        body: ActionSubmitBody,
        response: withErrors({ 200: ActionExecuted, 202: ActionPendingApproval }),
      },
    },
    async (req, reply) => {
      const projectId = req.params.projectId;
      const key = requireIdempotencyKey(req);
      // WP-10 review round 1 minor 8: a merge is two-phase (intent → ONE provider call → recorded outcome); only the
      // git merge route runs phase 2. Submitting `pr.merge` here would leave an intent without its call.
      if (req.body.action === 'pr.merge') {
        // audited like any policy refusal (DENY in the project stream when the caller is a member)
        recordDenial(req, {
          action: 'pr.merge',
          reasonCode: 'USE_GIT_MERGE_ROUTE',
          organizationId: req.principal?.projects.get(projectId)?.organizationId,
          projectId,
          resourceId: `action:pr.merge`,
        });
        throw new JinxedError(
          'POLICY_DENIED',
          'pr.merge is submitted through the git merge route',
          {
            reason: 'USE_GIT_MERGE_ROUTE',
            reasonCodes: ['USE_GIT_MERGE_ROUTE'],
          },
        );
      }
      const out = await inProject(
        ctx,
        req,
        projectId,
        'project.actions.submit',
        { lock: false },
        ({ q, organizationId }) =>
          ctx.broker.submit(
            {
              q,
              organizationId,
              projectId,
              principal: brokerPrincipal(req, projectId),
              correlationId: req.id,
            },
            { ...req.body, idempotencyKey: key },
          ),
      );
      const res = denyIfDenied(out);
      if (res.status === 'approval_required') return reply.status(202).send(res);
      if (res.replayed) reply.header('idempotent-replayed', 'true');
      return reply.status(200).send(res);
    },
  );

  app.get<{ Params: { projectId: string }; Querystring: { status?: ApprovalView['status'] } }>(
    '/projects/:projectId/approvals',
    {
      schema: {
        tags: ['approvals'],
        params: ProjectIdParams,
        querystring: ApprovalListQuery,
        response: withErrors({ 200: pageOfSchema(Approval) }),
      },
    },
    async (req) =>
      inProject(
        ctx,
        req,
        req.params.projectId,
        'project.approvals.read',
        { lock: false },
        async ({ q, organizationId, project }) => {
          const rows = (
            await q.query<ApprovalRow>(
              `SELECT ${APPROVAL_COLUMNS} FROM jinxed.approvals WHERE organization_id = $1 AND project_id = $2
             ORDER BY created_at DESC LIMIT 200`,
              [organizationId, project.id],
            )
          ).rows;
          const now = new Date();
          const items = rows
            .map((r) => toApprovalView(r, now))
            .filter((a) => !req.query.status || a.status === req.query.status);
          return { items, nextCursor: null };
        },
      ),
  );

  app.post<{ Params: { projectId: string }; Body: ApprovalRequestBody }>(
    '/projects/:projectId/approvals',
    {
      schema: {
        tags: ['approvals'],
        summary:
          'Request an approval for an action the policy marks REQUIRE_APPROVAL (409 if no approval is needed, 403 POLICY_DENIED if denied)',
        params: ProjectIdParams,
        headers: idempotencyHeader,
        body: ApprovalRequestBody,
        response: withErrors({ 202: ActionPendingApproval }),
      },
    },
    async (req, reply) => {
      const projectId = req.params.projectId;
      const key = requireIdempotencyKey(req);
      const out = await inProject(
        ctx,
        req,
        projectId,
        'project.actions.submit',
        { lock: false },
        ({ q, organizationId }) =>
          ctx.broker.requestApproval(
            {
              q,
              organizationId,
              projectId,
              principal: brokerPrincipal(req, projectId),
              correlationId: req.id,
            },
            { ...req.body, idempotencyKey: key },
          ),
      );
      return reply.status(202).send(denyIfDenied(out));
    },
  );

  app.get<{ Params: { projectId: string; approvalId: string } }>(
    '/projects/:projectId/approvals/:approvalId',
    {
      schema: {
        tags: ['approvals'],
        params: ApprovalParams,
        response: withErrors({ 200: Approval }),
      },
    },
    async (req, reply) => {
      const a = await inProject(
        ctx,
        req,
        req.params.projectId,
        'project.approvals.read',
        { lock: false },
        ({ q, organizationId, project }) =>
          loadApproval(q, organizationId, project.id, req.params.approvalId),
      );
      if (!a) throw notFound();
      return reply.header('etag', etag(a.version)).send(a);
    },
  );

  for (const verb of ['approve', 'deny', 'revoke'] as const) {
    app.post<{ Params: { projectId: string; approvalId: string }; Body: { note?: string } }>(
      `/projects/:projectId/approvals/:approvalId/${verb}`,
      {
        schema: {
          tags: ['approvals'],
          summary:
            verb === 'revoke'
              ? 'Revoke a requested/approved approval (requester or project owner/admin)'
              : `${verb === 'approve' ? 'Approve' : 'Deny'} a pending approval: human project owner/admin/reviewer other than the requester (EXTERNAL_APPROVAL: owner/admin); re-checked in the database`,
          params: ApprovalParams,
          headers: decideHeaders,
          body: DecideBody,
          response: withErrors({ 200: Approval }),
        },
      },
      async (req, reply) => {
        const { projectId, approvalId } = req.params;
        const expected = requireIfMatch(req);
        requireIdempotencyKey(req);
        const action = verb === 'revoke' ? 'project.approvals.revoke' : 'project.approvals.decide';
        const a = await inProject(
          ctx,
          req,
          projectId,
          action,
          { lock: false },
          async ({ q, organizationId }) => {
            const version =
              verb === 'revoke'
                ? (
                    await q.query<{ v: number }>(
                      'SELECT jinxed.approval_revoke($1, $2, $3, $4) AS v',
                      [organizationId, projectId, approvalId, expected],
                    )
                  ).rows[0]!.v
                : (
                    await q.query<{ v: number }>(
                      'SELECT jinxed.approval_decide($1, $2, $3, $4, $5, $6) AS v',
                      [
                        organizationId,
                        projectId,
                        approvalId,
                        verb === 'approve',
                        expected,
                        req.body.note ?? null,
                      ],
                    )
                  ).rows[0]!.v;
            await recordProjectMutation(q, req, {
              organizationId,
              projectId,
              action: `project.approvals.${verb}`,
              resourceType: 'approval',
              resourceId: approvalId,
              resourceVersion: version,
              eventType: `project.approval_${verb === 'approve' ? 'approved' : verb === 'deny' ? 'denied' : 'revoked'}`,
              payload: { approvalId, verb },
            });
            const view = await loadApproval(q, organizationId, projectId, approvalId);
            if (!view) throw notFound();
            return view;
          },
        );
        return reply.header('etag', etag(a.version)).send(a);
      },
    );
  }
}
