import type { FastifyInstance, FastifyRequest } from 'fastify';
import { JinxedError } from '@jinxed/contracts';
import {
  buildPolicyContext,
  loadRuntimeState,
  loadAutonomyProfile,
  loadKillSwitch,
  loadProjectPolicyState,
  lockKillSwitch,
  toActionRequest,
  type BrokerPrincipal,
  type SubmitOutcome,
} from '@jinxed/action-broker';
import { canonicalJson, sha256Hex } from '@jinxed/audit';
import {
  DEFAULT_PROFILE,
  describePresets,
  isLoosening,
  validateProfileChange,
} from '@jinxed/autonomy-manager';
import {
  CHECK_PATH,
  ENGINE_VERSION,
  HARD_DENIES,
  evaluate,
  isCanonicalResourceId,
  policyDocumentErrors,
  policyRevision,
  type ProjectRoleName,
} from '@jinxed/policy-engine';
import type { Queryable } from '@jinxed/persistence';
import type { ApiContext } from '../context';
import { inProject, recordProjectMutation, type ProjectCtx } from '../access';
import { etag, requireIdempotencyKey, requireIfMatch, requirePrincipal } from '../http';
import {
  ErrorRef,
  idempotencyHeader,
  ifMatchHeader,
  ProjectIdParams,
  updateHeaders,
  withErrors,
} from '../schemas';
import {
  ActionPendingApproval,
  AutonomyView,
  BindingCreated,
  CreateBinding,
  EffectivePolicy,
  KillSwitchBody,
  KillSwitchView,
  PatchAutonomy,
  SimulateBody,
  SimulationResult,
} from '../schemas-governance';
import { Type } from '@sinclair/typebox';

export function brokerPrincipal(req: FastifyRequest, projectId: string): BrokerPrincipal {
  const p = requirePrincipal(req);
  return {
    id: p.id,
    kind: p.kind,
    projectRoles: (p.projects.get(projectId)?.roles ?? []) as readonly ProjectRoleName[],
  };
}

/** Maps a broker outcome to HTTP: DENY → 403 POLICY_DENIED (after the transaction committed its audit record). */
export function denyIfDenied(out: SubmitOutcome): Exclude<SubmitOutcome, { status: 'denied' }> {
  if (out.status === 'denied') {
    throw new JinxedError('POLICY_DENIED', 'denied by policy', {
      reasonCodes: out.decision.reasonCodes,
      policyRevision: out.decision.policyRevision,
    });
  }
  return out;
}

async function autonomyView(q: Queryable, organizationId: string, projectId: string) {
  const profile = (await loadAutonomyProfile(q, organizationId, projectId)) ?? DEFAULT_PROFILE;
  return {
    preset: profile.preset,
    presetVersion: profile.presetVersion,
    revision: profile.revision,
    externalActionScope: {
      enabled: profile.externalActionScope.enabled,
      targets: [...profile.externalActionScope.targets],
    },
    presets: describePresets(),
  };
}

/** Policy (effective view, simulation, bindings), autonomy profile and kill switch (spec §8.3, §12, §15). */
export function governanceRoutes(app: FastifyInstance, ctx: ApiContext): void {
  app.get<{ Params: { projectId: string } }>(
    '/projects/:projectId/policy',
    {
      schema: {
        tags: ['policy'],
        summary:
          'Effective policy state of the project (revision, autonomy layer, bindings, kill switch)',
        params: ProjectIdParams,
        response: withErrors({ 200: EffectivePolicy }),
      },
    },
    async (req) =>
      inProject(
        ctx,
        req,
        req.params.projectId,
        'project.policy.read',
        { lock: false },
        async ({ q, organizationId, project }) => {
          const state = await loadProjectPolicyState(q, organizationId, project.id);
          const autonomy = state?.autonomy ?? null;
          const bindings = state?.bindings ?? null;
          return {
            engineVersion: ENGINE_VERSION,
            policyRevision:
              autonomy && bindings ? policyRevision(autonomy, bindings) : 'unavailable',
            checkPath: [...CHECK_PATH],
            hardDenies: HARD_DENIES.map((h) => h.code),
            autonomy: {
              preset: state?.profile.preset ?? DEFAULT_PROFILE.preset,
              presetVersion: state?.profile.presetVersion ?? DEFAULT_PROFILE.presetVersion,
              revision: state?.profile.revision ?? 0,
              externalActionScope: {
                enabled: state?.profile.externalActionScope.enabled ?? false,
                targets: [...(state?.profile.externalActionScope.targets ?? [])],
              },
            },
            killSwitch: state?.killSwitch ?? null,
            bindings: bindings
              ? bindings.map((b) => ({
                  level: b.level,
                  target: b.target,
                  policyId: b.policyId,
                  revision: b.revision,
                }))
              : null,
          };
        },
      ),
  );

  app.post<{ Params: { projectId: string }; Body: SimulateBody }>(
    '/projects/:projectId/policy/simulate',
    {
      schema: {
        tags: ['policy'],
        summary:
          'Evaluate an action against the persisted policy state without side effects (decision + trace)',
        params: ProjectIdParams,
        headers: idempotencyHeader,
        body: SimulateBody,
        response: withErrors({ 200: SimulationResult }),
      },
    },
    async (req) => {
      const projectId = req.params.projectId;
      const key = requireIdempotencyKey(req);
      return inProject(
        ctx,
        req,
        projectId,
        'project.policy.read',
        { lock: false },
        async ({ q, organizationId }) => {
          const call = { q, organizationId, projectId, principal: brokerPrincipal(req, projectId) };
          const ar = toActionRequest(call, { ...req.body, idempotencyKey: key });
          let state = null;
          try {
            state = await loadProjectPolicyState(q, organizationId, projectId);
          } catch {
            state = null;
          }
          // WP-04: the same budget/lease facts the broker would see (an API caller holds no lease).
          const runtime = await loadRuntimeState(call, ar.taskId);
          const ev = evaluate(ar, buildPolicyContext(call, state, new Date(), runtime));
          return {
            decision: ev.decision,
            effectiveRisk: ev.effectiveRisk,
            category: ev.category,
            trace: ev.trace,
          };
        },
      );
    },
  );

  app.post<{ Params: { projectId: string }; Body: CreateBinding }>(
    '/projects/:projectId/policy/bindings',
    {
      schema: {
        tags: ['policy'],
        summary:
          'Bind a policy document (rule language v1) to a project/repo/task/action slot. A fresh restricting binding (no ALLOW rule) applies directly; anything that can loosen needs a second human approval (202 → approve → resubmit with approvalId).',
        params: ProjectIdParams,
        headers: idempotencyHeader,
        body: CreateBinding,
        response: withErrors({ 201: BindingCreated, 202: ActionPendingApproval }),
      },
    },
    async (req, reply) => {
      const projectId = req.params.projectId;
      const key = requireIdempotencyKey(req);
      const { level, target, name, document, approvalId } = req.body;
      if ((level === 'project') !== (target === undefined)) {
        throw new JinxedError(
          'VALIDATION_ERROR',
          'target is required for repo/task/action bindings and forbidden for project bindings',
        );
      }
      if (level === 'repo' && !isCanonicalResourceId(target)) {
        throw new JinxedError(
          'VALIDATION_ERROR',
          'repo binding target is not a canonical resource id',
          {
            reason: 'RESOURCE_ID_NOT_CANONICAL',
          },
        );
      }
      if (document !== null) {
        const errors = policyDocumentErrors(document);
        if (errors.length > 0) {
          throw new JinxedError('VALIDATION_ERROR', 'invalid policy document', {
            errors: errors.slice(0, 10),
          });
        }
      }
      const out = await inProject(
        ctx,
        req,
        projectId,
        'project.policy.manage',
        { lock: true },
        async (p) => {
          const slot = await p.q.query<{ revision: number; policy_id: string | null }>(
            `SELECT revision, policy_id FROM jinxed.policy_bindings
           WHERE organization_id = $1 AND project_id = $2 AND level = $3 AND target IS NOT DISTINCT FROM $4 AND name = $5
           ORDER BY revision DESC LIMIT 1`,
            [p.organizationId, projectId, level, target ?? null, name],
          );
          const current = slot.rows[0];
          const hasAllow =
            document !== null &&
            ((document as { rules?: { effect?: string }[] }).rules ?? []).some(
              (r) => r.effect === 'ALLOW',
            );
          // Conservative: only adding a restricting document to an EMPTY slot is a pure tightening.
          const loosening = hasAllow || document === null || (current?.policy_id ?? null) !== null;
          const apply = () =>
            applyBinding(
              p,
              req,
              { level, target: target ?? null, name, document },
              current?.revision ?? 0,
            );
          if (!loosening) {
            const r = await apply();
            return {
              kind: 'direct' as const,
              body: { ...r, governance: 'direct_tightening' as const },
            };
          }
          const res = await ctx.broker.submitGovernance(
            {
              q: p.q,
              organizationId: p.organizationId,
              projectId,
              principal: brokerPrincipal(req, projectId),
              correlationId: req.id,
            },
            {
              action: 'policy.modify',
              resourceId: `policy_binding:${level}:${name}`,
              resourceVersion: String(current?.revision ?? 0),
              payload: { level, target: target ?? null, name, document },
              idempotencyKey: key,
              approvalId: approvalId ?? null,
              // M1 (WP-09 review): a policy document carries no secrets; the approver sees it (a payload too large to review is refused by the broker)
              previewPayload: true,
            },
            async () => apply(),
          );
          return { kind: 'governed' as const, res };
        },
      );
      if (out.kind === 'direct') return reply.status(201).send(out.body);
      const res = denyIfDenied(out.res);
      if (res.status === 'approval_required') return reply.status(202).send(res);
      return reply
        .status(201)
        .send({ ...(res.execution.result as object), governance: 'approved_loosening' });
    },
  );

  app.get<{ Params: { projectId: string } }>(
    '/projects/:projectId/autonomy',
    {
      schema: {
        tags: ['policy'],
        summary:
          'Autonomy profile (default Supervised with external actions disabled) and the preset catalogue',
        params: ProjectIdParams,
        response: withErrors({ 200: AutonomyView }),
      },
    },
    async (req, reply) => {
      const view = await inProject(
        ctx,
        req,
        req.params.projectId,
        'project.autonomy.read',
        { lock: false },
        ({ q, organizationId, project }) => autonomyView(q, organizationId, project.id),
      );
      return reply.header('etag', etag(view.revision)).send(view);
    },
  );

  app.patch<{ Params: { projectId: string }; Body: PatchAutonomy }>(
    '/projects/:projectId/autonomy',
    {
      schema: {
        tags: ['policy'],
        summary:
          'Change the autonomy preset / external action scope. autonomous and yolo are refused (501 UNSUPPORTED until G13). Lowering applies directly; raising or widening needs project_owner AND a second human approval (202 → approve → resubmit with approvalId).',
        params: ProjectIdParams,
        headers: updateHeaders,
        body: PatchAutonomy,
        response: withErrors({
          200: AutonomyView,
          202: ActionPendingApproval,
          501: ErrorRef,
        }),
      },
    },
    async (req, reply) => {
      const projectId = req.params.projectId;
      const expected = requireIfMatch(req);
      const principal = requirePrincipal(req);
      const out = await inProject(
        ctx,
        req,
        projectId,
        'project.autonomy.update',
        { lock: true },
        async (p) => {
          const current =
            (await loadAutonomyProfile(p.q, p.organizationId, projectId)) ?? DEFAULT_PROFILE;
          if (current.revision !== expected) {
            throw new JinxedError('CONFLICT', 'stale autonomy revision (If-Match)');
          }
          const next = validateProfileChange(
            current,
            {
              preset: req.body.preset,
              ...(req.body.externalActionScope
                ? { externalActionScope: req.body.externalActionScope }
                : {}),
            },
            { kind: principal.kind, projectRoles: brokerPrincipal(req, projectId).projectRoles },
          );
          const apply = async () => {
            await lockKillSwitch(p.q, projectId, 'exclusive');
            const ins = await p.q.query<{ id: string }>(
              `INSERT INTO jinxed.autonomy_profiles
               (organization_id, project_id, revision, preset, preset_version, external_enabled, external_targets, created_by)
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8) RETURNING id`,
              [
                p.organizationId,
                projectId,
                next.revision,
                next.preset,
                next.presetVersion,
                next.externalActionScope.enabled,
                next.externalActionScope.targets,
                principal.id,
              ],
            );
            await recordProjectMutation(p.q, req, {
              organizationId: p.organizationId,
              projectId,
              action: 'project.autonomy.update',
              resourceType: 'autonomy_profile',
              resourceId: ins.rows[0]!.id,
              resourceVersion: next.revision,
              eventType: 'project.autonomy_changed',
              payload: {
                preset: next.preset,
                presetVersion: next.presetVersion,
                externalActionScope: next.externalActionScope,
              },
            });
            return { revision: next.revision };
          };
          if (!isLoosening(current, next)) {
            await apply();
            return {
              kind: 'direct' as const,
              view: await autonomyView(p.q, p.organizationId, projectId),
            };
          }
          const res = await ctx.broker.submitGovernance(
            {
              q: p.q,
              organizationId: p.organizationId,
              projectId,
              principal: brokerPrincipal(req, projectId),
              correlationId: req.id,
            },
            {
              action: 'autonomy.modify',
              resourceId: `autonomy_profile:${projectId}`,
              resourceVersion: String(current.revision),
              payload: { preset: next.preset, externalActionScope: next.externalActionScope },
              // Deterministic per target revision: the approval request and the approved resubmission share it.
              idempotencyKey: `autonomy.modify:${projectId}:${next.revision}`,
              clientKey: false, // server-derived key: a different proposal is refused by its approval binding
              approvalId: req.body.approvalId ?? null,
              previewPayload: true, // M1: the approver sees the preset / external action scope it approves
            },
            apply,
          );
          if (res.status === 'executed') {
            return {
              kind: 'direct' as const,
              view: await autonomyView(p.q, p.organizationId, projectId),
            };
          }
          return { kind: 'governed' as const, res };
        },
      );
      if (out.kind === 'direct')
        return reply.header('etag', etag(out.view.revision)).send(out.view);
      const res = denyIfDenied(out.res);
      return reply.status(202).send(res);
    },
  );

  app.post<{ Params: { projectId: string }; Body: { engaged: boolean; reason: string } }>(
    '/projects/:projectId/kill-switch',
    {
      schema: {
        tags: ['policy'],
        summary:
          'Engage (owner/admin/operator) or release (owner/admin) the per-project kill switch; while engaged every non-read action is denied',
        params: ProjectIdParams,
        headers: Type.Object({ ...idempotencyHeader.properties, ...ifMatchHeader.properties }),
        body: KillSwitchBody,
        response: withErrors({ 200: KillSwitchView }),
      },
    },
    async (req, reply) => {
      const projectId = req.params.projectId;
      const expected = requireIfMatch(req);
      const { engaged, reason } = req.body;
      const action = engaged ? 'project.killswitch.engage' : 'project.killswitch.release';
      const view = await inProject(
        ctx,
        req,
        projectId,
        action,
        { lock: true },
        async (p: ProjectCtx) => {
          // Exclusive: in-flight broker submissions (shared lock) finish first; later ones see the new state.
          await lockKillSwitch(p.q, projectId, 'exclusive');
          const cur = await loadKillSwitch(p.q, p.organizationId, projectId);
          if (cur.revision !== expected)
            throw new JinxedError('CONFLICT', 'stale kill switch revision (If-Match)');
          const ins = await p.q.query<{ id: string; revision: number }>(
            `INSERT INTO jinxed.project_kill_switch (organization_id, project_id, revision, engaged, reason, created_by)
           VALUES ($1, $2, $3, $4, $5, $6) RETURNING id, revision`,
            [
              p.organizationId,
              projectId,
              cur.revision + 1,
              engaged,
              reason,
              requirePrincipal(req).id,
            ],
          );
          const row = ins.rows[0]!;
          await recordProjectMutation(p.q, req, {
            organizationId: p.organizationId,
            projectId,
            action: engaged ? 'project.killswitch.engage' : 'project.killswitch.release',
            resourceType: 'kill_switch',
            resourceId: row.id,
            resourceVersion: row.revision,
            eventType: engaged ? 'project.kill_switch_engaged' : 'project.kill_switch_released',
            // reason text is free text: only its digest goes to the audit chain (payload digest), not the event bus
            payload: { engaged, reasonDigest: sha256Hex(canonicalJson(reason)) },
          });
          return { engaged, revision: row.revision };
        },
      );
      return reply.header('etag', etag(view.revision)).send(view);
    },
  );
}

async function applyBinding(
  p: ProjectCtx,
  req: FastifyRequest,
  b: {
    level: string;
    target: string | null;
    name: string;
    document: Record<string, unknown> | null;
  },
  currentRevision: number,
): Promise<{
  bindingId: string;
  bindingRevision: number;
  policyId: string | null;
  policyRevision: string;
}> {
  const principal = requirePrincipal(req);
  let policyId: string | null = null;
  if (b.document !== null) {
    const rev = await p.q.query<{ n: number }>(
      `SELECT COALESCE(max(revision), 0) + 1 AS n FROM jinxed.policies
       WHERE organization_id = $1 AND project_id = $2 AND name = $3`,
      [p.organizationId, p.project.id, b.name],
    );
    const ins = await p.q.query<{ id: string }>(
      `INSERT INTO jinxed.policies (organization_id, project_id, name, revision, document, document_hash, created_by)
       VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING id`,
      [
        p.organizationId,
        p.project.id,
        b.name,
        rev.rows[0]!.n,
        JSON.stringify(b.document),
        sha256Hex(canonicalJson(b.document)),
        principal.id,
      ],
    );
    policyId = ins.rows[0]!.id;
  }
  // Kill-switch lock (exclusive) also serializes binding changes against in-flight broker re-checks.
  await lockKillSwitch(p.q, p.project.id, 'exclusive');
  const bind = await p.q.query<{ id: string; revision: number }>(
    `INSERT INTO jinxed.policy_bindings (organization_id, level, project_id, target, name, revision, policy_id, created_by)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8) RETURNING id, revision`,
    [
      p.organizationId,
      b.level,
      p.project.id,
      b.target,
      b.name,
      currentRevision + 1,
      policyId,
      principal.id,
    ],
  );
  const row = bind.rows[0]!;
  await recordProjectMutation(p.q, req, {
    organizationId: p.organizationId,
    projectId: p.project.id,
    action: 'project.policy.bind',
    resourceType: 'policy_binding',
    resourceId: row.id,
    resourceVersion: row.revision,
    eventType: 'project.policy_bound',
    payload: {
      level: b.level,
      name: b.name,
      policyId,
      documentHash: b.document ? sha256Hex(canonicalJson(b.document)) : null,
    },
  });
  const state = await loadProjectPolicyState(p.q, p.organizationId, p.project.id);
  const revision =
    state?.autonomy && state.bindings
      ? policyRevision(state.autonomy, state.bindings)
      : 'unavailable';
  return { bindingId: row.id, bindingRevision: row.revision, policyId, policyRevision: revision };
}
