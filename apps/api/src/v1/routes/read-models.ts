import type { FastifyInstance, FastifyRequest } from 'fastify';
import { Type, type Static, type TSchema } from '@sinclair/typebox';
import { authorize, resolveScope } from '@jinxed/authz';
import { withScope, type Queryable } from '@jinxed/persistence';
import type { ApiContext } from '../context';
import { inProject, notVisible } from '../access';
import { iso, requirePrincipal } from '../http';
import { DateTime, Lifecycle, ProjectIdParams, ProjectRole, Uuid, withErrors } from '../schemas';

/**
 * WP-09 read models for the Global and Project Command Centers and Deep Inspection (spec §16, ADR-0025).
 *
 * Every query runs under the caller's RLS scope (`withScope`), including the RESTRICTIVE blind policies of migration
 * 0021, so a pending blind reviewer sees nothing of its subject here either. Global aggregates are computed ONLY over
 * projects the caller is a member of; for org_owner/org_admin without membership the portfolio lists directory
 * metadata (the same fields as GET /workspaces/{id}/projects) and every content-derived field is null — never a count
 * or a sum (ADR-0015). Payloads of events, messages and tool calls are never returned (redaction by construction):
 * types, ids, hashes, statuses and timestamps only. Nothing is estimated or invented: unknown usage stays unknown.
 */

const Nullable = <T extends TSchema>(t: T) => Type.Union([t, Type.Null()]);
const Int = Type.Integer();
const Amount = Type.Object({ tokens: Int, costMicros: Int });

const UsageView = Type.Object(
  {
    records: Int,
    knownRecords: Int,
    unknownRecords: Int,
    actual: Amount,
    estimated: Amount,
    charged: Amount,
  },
  {
    description:
      'Usage records: `actual` sums only records whose usage the provider reported (usageKnown); `estimated` is the pre-run estimate of all records; `unknownRecords` counts runs without reported usage (never filled with a guess).',
  },
);

const ProjectAggregates = Type.Object({
  tasks: Type.Object({ total: Int, byState: Type.Record(Type.String(), Int) }),
  openApprovals: Int,
  activeAgents: Int,
  activeSessions: Int,
  oldestQueuedSeconds: Nullable(Int),
  verification: Type.Object({
    open: Int,
    escalated: Int,
    accepted: Int,
    rejectedOrBlocked: Int,
    invalidated: Int,
  }),
  budget: Nullable(Type.Object({ limit: Amount, reserved: Amount, consumed: Amount })),
  usage: UsageView,
  autonomyPreset: Nullable(Type.String()),
  killSwitchEngaged: Type.Boolean(),
  lastActivityAt: Nullable(DateTime),
});
type ProjectAggregates = Static<typeof ProjectAggregates>;

const PortfolioEntry = Type.Object({
  id: Uuid,
  organizationId: Uuid,
  organizationName: Type.String(),
  workspaceId: Uuid,
  slug: Type.String(),
  name: Type.String(),
  lifecycle: Lifecycle,
  access: Type.Union([Type.Literal('member'), Type.Literal('metadata')]),
  myRoles: Type.Array(ProjectRole),
  aggregates: Nullable(ProjectAggregates),
});

const GlobalOverview = Type.Object({
  generatedAt: DateTime,
  /** The caller's own principal id (lets the UI disable self-approval; the database refuses it regardless). */
  principal: Type.Object({ id: Uuid, kind: Type.String() }),
  organizations: Type.Array(
    Type.Object({
      id: Uuid,
      name: Type.String(),
      myRoles: Type.Array(Type.String()),
      canReadWorkers: Type.Boolean(),
    }),
  ),
  totals: Type.Object(
    {
      memberProjects: Int,
      metadataOnlyProjects: Int,
      activeProjects: Int,
      activeAgents: Int,
      activeSessions: Int,
      tasks: Type.Record(Type.String(), Int),
      openApprovals: Int,
      verification: Type.Object({
        open: Int,
        escalated: Int,
        accepted: Int,
        rejectedOrBlocked: Int,
        invalidated: Int,
      }),
      usage: UsageView,
      killSwitchesEngaged: Int,
      oldestQueuedSeconds: Nullable(Int),
    },
    { description: 'Sums over MEMBER projects only; metadata-only projects never contribute.' },
  ),
  portfolio: Type.Array(PortfolioEntry),
});

const ActivityItem = Type.Object({
  eventId: Uuid,
  seq: Int,
  organizationId: Uuid,
  projectId: Uuid,
  type: Type.String(),
  aggregateId: Uuid,
  aggregateVersion: Int,
  actorId: Uuid,
  correlationId: Type.String(),
  occurredAt: DateTime,
});
const ActivityQuery = Type.Object(
  {
    limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 200 })),
    projectId: Type.Optional(Uuid),
    typePrefix: Type.Optional(Type.String({ pattern: '^[a-z][a-z_.]{0,60}$' })),
  },
  { additionalProperties: false },
);
type ActivityQuery = Static<typeof ActivityQuery>;

const SessionSummary = Type.Object({
  id: Uuid,
  organizationId: Uuid,
  projectId: Uuid,
  taskId: Uuid,
  taskTitle: Type.String(),
  taskState: Type.String(),
  attemptNo: Int,
  status: Type.String(),
  zone: Type.String(),
  role: Type.String({
    description:
      'executor | blind_reviewer | adversarial_reviewer | arbiter | primary_orchestrator | co_orchestrator',
  }),
  workerId: Nullable(Uuid),
  worker: Nullable(
    Type.Object(
      {
        name: Type.String(),
        sandboxTier: Type.String(),
        harness: Type.String(),
        modelFamily: Nullable(Type.String()),
        fake: Type.Boolean(),
      },
      {
        description:
          'null when the caller may not read the worker registry (RLS: org/project managers)',
      },
    ),
  ),
  failureKind: Nullable(Type.String()),
  createdAt: DateTime,
  startedAt: Nullable(DateTime),
  finishedAt: Nullable(DateTime),
  heartbeatAt: Nullable(DateTime),
  durationMs: Nullable(Int),
});
type SessionSummary = Static<typeof SessionSummary>;
const SessionListQuery = Type.Object(
  {
    limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 200 })),
    taskId: Type.Optional(Uuid),
  },
  { additionalProperties: false },
);
type SessionListQuery = Static<typeof SessionListQuery>;

const TimelineEntry = Type.Object({
  at: DateTime,
  kind: Type.Union([Type.Literal('transition'), Type.Literal('event'), Type.Literal('attempt')]),
  label: Type.String(),
  reason: Nullable(Type.String()),
  actorId: Nullable(Uuid),
  correlationId: Nullable(Type.String()),
});

const SessionDetail = Type.Object({
  session: SessionSummary,
  task: Type.Object({
    id: Uuid,
    title: Type.String(),
    state: Type.String(),
    kind: Type.String(),
    riskClass: Type.String(),
    classification: Type.String(),
    depth: Int,
    parentTaskId: Nullable(Uuid),
    inputHash: Type.String(),
    inputVersion: Int,
    acceptanceCriteria: Int,
    verificationRunId: Nullable(Uuid),
    agentInstanceId: Nullable(Uuid),
  }),
  instance: Nullable(
    Type.Object({
      id: Uuid,
      role: Type.String(),
      harness: Type.String(),
      modelFamily: Type.String(),
    }),
  ),
  timeline: Type.Array(TimelineEntry),
  tools: Type.Array(
    Type.Object({
      id: Uuid,
      action: Type.String(),
      resourceId: Type.String(),
      payloadHash: Type.String(),
      decision: Type.String(),
      reasonCodes: Type.Array(Type.String()),
      obligations: Type.Array(Type.String()),
      riskClass: Type.String(),
      policyRevision: Type.String(),
      createdAt: DateTime,
      execution: Nullable(
        Type.Object({
          status: Type.String(),
          executor: Type.String(),
          approvalId: Nullable(Uuid),
          createdAt: DateTime,
        }),
      ),
    }),
  ),
  messages: Type.Array(
    Type.Object({
      id: Uuid,
      type: Type.String(),
      senderId: Type.String(),
      recipientId: Type.String(),
      direction: Type.Union([Type.Literal('sent'), Type.Literal('received')]),
      deliveryStatus: Type.String(),
      classification: Type.String(),
      artifactRefs: Int,
      payloadBytes: Int,
      createdAt: DateTime,
    }),
  ),
  context: Type.Object({
    agentSession: Nullable(
      Type.Object({ id: Uuid, zone: Type.String(), status: Type.String(), contextId: Uuid }),
    ),
    memoryEntries: Type.Null({
      description:
        'memory entries are bound to the agent session by RLS (ADR-0018) and are not readable from the inspector; always null',
    }),
    inputArtifactRefs: Int,
    modelContextUsage: Type.Null({
      description: 'not reported by any harness yet (always null; shown as unknown)',
    }),
  }),
  artifacts: Type.Array(
    Type.Object({
      ref: Type.String(),
      visible: Type.Boolean(),
      name: Nullable(Type.String()),
      sha256: Nullable(Type.String()),
      sizeBytes: Nullable(Int),
      mimeType: Nullable(Type.String()),
      state: Nullable(Type.String()),
    }),
  ),
  result: Nullable(
    Type.Object({
      summary: Nullable(Type.String({ description: 'UNTRUSTED agent output (display as text)' })),
      rejectedOutputs: Int,
    }),
  ),
  usage: Type.Object({
    totals: UsageView,
    records: Type.Array(
      Type.Object({
        id: Uuid,
        source: Type.String(),
        usageKnown: Type.Boolean(),
        estimated: Amount,
        actual: Nullable(Amount),
        charged: Amount,
        overrun: Type.Boolean(),
        createdAt: DateTime,
      }),
    ),
    reservations: Type.Array(
      Type.Object({ id: Uuid, status: Type.String(), reserved: Amount, createdAt: DateTime }),
    ),
    providerPriceRevision: Type.Null({
      description: 'no provider price table exists yet (unknown)',
    }),
  }),
  verification: Type.Array(
    Type.Object({
      runId: Uuid,
      relation: Type.Union([Type.Literal('subject'), Type.Literal('reviewer')]),
      round: Int,
      status: Type.String(),
      outcome: Nullable(Type.String()),
      gatesPassed: Nullable(Type.Boolean()),
      blindLocked: Type.Boolean(),
      createdAt: DateTime,
    }),
  ),
});

const GraphNode = Type.Object({
  id: Uuid,
  title: Type.String(),
  state: Type.String(),
  kind: Type.String(),
  nodeType: Type.String({
    description:
      'execution | orchestration | blind_review | adversarial_review | arbitration (derived from the task roles)',
  }),
  depth: Int,
  parentTaskId: Nullable(Uuid),
  verificationRunId: Nullable(Uuid),
  attempts: Int,
  createdAt: DateTime,
});
const GraphEdge = Type.Object({
  from: Uuid,
  to: Uuid,
  type: Type.Union([
    Type.Literal('delegation'),
    Type.Literal('dependency'),
    Type.Literal('verification'),
  ]),
});
const TaskGraph = Type.Object({
  nodes: Type.Array(GraphNode),
  edges: Type.Array(GraphEdge),
  truncated: Type.Boolean(),
});

const AuditItem = Type.Object({
  id: Uuid,
  actorId: Uuid,
  action: Type.String(),
  resourceType: Type.String(),
  resourceId: Uuid,
  resourceVersion: Nullable(Int),
  decision: Type.String(),
  requestId: Type.String(),
  occurredAt: DateTime,
});

const SessionParams = Type.Object({ projectId: Uuid, sessionId: Uuid });

// ------------------------------------------------------------------------------------------------- helpers
const n = (v: unknown) => (v === null || v === undefined ? 0 : Number(v));
const isoReq = (d: Date) => iso(d)!;

function emptyUsage(): Static<typeof UsageView> {
  return {
    records: 0,
    knownRecords: 0,
    unknownRecords: 0,
    actual: { tokens: 0, costMicros: 0 },
    estimated: { tokens: 0, costMicros: 0 },
    charged: { tokens: 0, costMicros: 0 },
  };
}

interface UsageRow {
  records: string;
  known: string;
  actual_tokens: string | null;
  actual_cost: string | null;
  est_tokens: string | null;
  est_cost: string | null;
  charged_tokens: string | null;
  charged_cost: string | null;
}
const USAGE_SELECT = `count(*) AS records, count(*) FILTER (WHERE usage_known) AS known,
  sum(actual_tokens) FILTER (WHERE usage_known) AS actual_tokens,
  sum(actual_cost_micros) FILTER (WHERE usage_known) AS actual_cost,
  sum(estimated_tokens) AS est_tokens, sum(estimated_cost_micros) AS est_cost,
  sum(charged_tokens) AS charged_tokens, sum(charged_cost_micros) AS charged_cost`;
function toUsage(r: UsageRow | undefined): Static<typeof UsageView> {
  if (!r) return emptyUsage();
  return {
    records: n(r.records),
    knownRecords: n(r.known),
    unknownRecords: n(r.records) - n(r.known),
    actual: { tokens: n(r.actual_tokens), costMicros: n(r.actual_cost) },
    estimated: { tokens: n(r.est_tokens), costMicros: n(r.est_cost) },
    charged: { tokens: n(r.charged_tokens), costMicros: n(r.charged_cost) },
  };
}
function addUsage(a: Static<typeof UsageView>, b: Static<typeof UsageView>) {
  a.records += b.records;
  a.knownRecords += b.knownRecords;
  a.unknownRecords += b.unknownRecords;
  for (const k of ['actual', 'estimated', 'charged'] as const) {
    a[k].tokens += b[k].tokens;
    a[k].costMicros += b[k].costMicros;
  }
}

/**
 * Aggregates of the caller's member projects of ONE organization, computed under the caller's scope (RLS + blind
 * policies apply). Set-based: a fixed number of queries per organization, whatever the number of projects (WP-09
 * review M8 — the per-project form issued 11 queries per project).
 */
async function projectsAggregates(
  q: Queryable,
  org: string,
  projects: string[],
): Promise<Map<string, ProjectAggregates>> {
  const out = new Map<string, ProjectAggregates>();
  if (projects.length === 0) return out;
  const args = [org, projects];
  const W = 'organization_id = $1 AND project_id = ANY($2::uuid[])';
  type P = { project_id: string };
  const tasks = await q.query<P & { state: string; c: number }>(
    `SELECT project_id, state, count(*)::int AS c FROM jinxed.tasks WHERE ${W} GROUP BY project_id, state`,
    args,
  );
  const approvals = await q.query<P & { c: number }>(
    `SELECT project_id, count(*)::int AS c FROM jinxed.approvals WHERE ${W}
       AND status = 'requested' AND expires_at > now() GROUP BY project_id`,
    args,
  );
  const agents = await q.query<P & { c: number }>(
    `SELECT project_id, count(*)::int AS c FROM jinxed.agent_instances WHERE ${W} AND status = 'ACTIVE'
     GROUP BY project_id`,
    args,
  );
  const sessions = await q.query<P & { c: number }>(
    `SELECT project_id, count(*)::int AS c FROM jinxed.task_attempts WHERE ${W} AND status = 'ACTIVE'
     GROUP BY project_id`,
    args,
  );
  const queued = await q.query<P & { s: number | null }>(
    `SELECT project_id, floor(extract(epoch FROM now() - min(created_at)))::int AS s FROM jinxed.tasks
     WHERE ${W} AND state = 'QUEUED' GROUP BY project_id`,
    args,
  );
  const runs = await q.query<P & { status: string; outcome: string | null; c: number }>(
    `SELECT project_id, status, outcome, count(*)::int AS c FROM jinxed.verification_runs
     WHERE ${W} GROUP BY project_id, status, outcome`,
    args,
  );
  const budgets = await q.query<
    P & {
      limit_tokens: string;
      limit_cost_micros: string;
      reserved_tokens: string;
      reserved_cost_micros: string;
      consumed_tokens: string;
      consumed_cost_micros: string;
    }
  >(
    `SELECT DISTINCT ON (project_id) project_id, limit_tokens, limit_cost_micros, reserved_tokens,
            reserved_cost_micros, consumed_tokens, consumed_cost_micros
     FROM jinxed.budgets WHERE ${W} AND parent_budget_id IS NULL ORDER BY project_id, created_at`,
    args,
  );
  const usage = await q.query<P & UsageRow>(
    `SELECT project_id, ${USAGE_SELECT} FROM jinxed.usage_records WHERE ${W} GROUP BY project_id`,
    args,
  );
  const autonomy = await q.query<P & { preset: string }>(
    `SELECT DISTINCT ON (project_id) project_id, preset FROM jinxed.autonomy_profiles WHERE ${W}
     ORDER BY project_id, revision DESC`,
    args,
  );
  const kill = await q.query<P & { engaged: boolean }>(
    `SELECT DISTINCT ON (project_id) project_id, engaged FROM jinxed.project_kill_switch WHERE ${W}
     ORDER BY project_id, revision DESC`,
    args,
  );
  const last = await q.query<P & { at: Date | null }>(
    `SELECT project_id, max(occurred_at) AS at FROM jinxed.project_events WHERE ${W} GROUP BY project_id`,
    args,
  );
  const one = <T extends P>(rows: T[]) => new Map(rows.map((r) => [r.project_id, r]));
  const [
    approvalsBy,
    agentsBy,
    sessionsBy,
    queuedBy,
    budgetBy,
    usageBy,
    autonomyBy,
    killBy,
    lastBy,
  ] = [
    one(approvals.rows),
    one(agents.rows),
    one(sessions.rows),
    one(queued.rows),
    one(budgets.rows),
    one(usage.rows),
    one(autonomy.rows),
    one(kill.rows),
    one(last.rows),
  ] as const;
  for (const project of projects) {
    const byState: Record<string, number> = {};
    let total = 0;
    for (const r of tasks.rows) {
      if (r.project_id !== project) continue;
      byState[r.state] = r.c;
      total += r.c;
    }
    const verification = {
      open: 0,
      escalated: 0,
      accepted: 0,
      rejectedOrBlocked: 0,
      invalidated: 0,
    };
    for (const r of runs.rows) {
      if (r.project_id !== project) continue;
      if (r.status === 'OPEN') verification.open += r.c;
      else if (r.status === 'ESCALATED') verification.escalated += r.c;
      else if (r.status === 'INVALIDATED') verification.invalidated += r.c;
      else if (r.status === 'DECIDED' && r.outcome === 'ACCEPTED') verification.accepted += r.c;
      else verification.rejectedOrBlocked += r.c;
    }
    const b = budgetBy.get(project);
    const at = lastBy.get(project)?.at;
    out.set(project, {
      tasks: { total, byState },
      openApprovals: approvalsBy.get(project)?.c ?? 0,
      activeAgents: agentsBy.get(project)?.c ?? 0,
      activeSessions: sessionsBy.get(project)?.c ?? 0,
      oldestQueuedSeconds: queuedBy.get(project)?.s ?? null,
      verification,
      budget: b
        ? {
            limit: { tokens: n(b.limit_tokens), costMicros: n(b.limit_cost_micros) },
            reserved: { tokens: n(b.reserved_tokens), costMicros: n(b.reserved_cost_micros) },
            consumed: { tokens: n(b.consumed_tokens), costMicros: n(b.consumed_cost_micros) },
          }
        : null,
      usage: toUsage(usageBy.get(project)),
      // no row = the documented default (Supervised); the UI says so
      autonomyPreset: autonomyBy.get(project)?.preset ?? null,
      killSwitchEngaged: killBy.get(project)?.engaged ?? false,
      lastActivityAt: at ? isoReq(at) : null,
    });
  }
  return out;
}

interface AttemptRow {
  id: string;
  organization_id: string;
  project_id: string;
  task_id: string;
  task_title: string;
  task_state: string;
  attempt_no: number;
  status: string;
  zone: string;
  verification_role: string | null;
  orchestration_role: string | null;
  worker_id: string | null;
  w_name: string | null;
  w_tier: string | null;
  w_harness: string | null;
  w_family: string | null;
  failure_kind: string | null;
  created_at: Date;
  started_at: Date | null;
  finished_at: Date | null;
  heartbeat_at: Date | null;
}
// workers is joined LEFT: its RLS shows rows only to org/project managers; for everyone else `worker` is null.
const ATTEMPT_SELECT = `SELECT a.id, a.organization_id, a.project_id, a.task_id, t.title AS task_title,
    t.state AS task_state, a.attempt_no, a.status, a.zone, t.verification_role, t.orchestration_role, a.worker_id,
    w.name AS w_name, w.sandbox_tier AS w_tier, w.harness AS w_harness, w.model_family AS w_family,
    a.failure_kind, a.created_at, a.started_at, a.finished_at, a.heartbeat_at
  FROM jinxed.task_attempts a
  JOIN jinxed.tasks t ON t.organization_id = a.organization_id AND t.project_id = a.project_id AND t.id = a.task_id
  LEFT JOIN jinxed.workers w ON w.organization_id = a.organization_id AND w.id = a.worker_id`;

function toSession(r: AttemptRow): SessionSummary {
  const end = r.finished_at ?? (r.status === 'ACTIVE' ? new Date() : null);
  const start = r.started_at ?? r.created_at;
  return {
    id: r.id,
    organizationId: r.organization_id,
    projectId: r.project_id,
    taskId: r.task_id,
    taskTitle: r.task_title,
    taskState: r.task_state,
    attemptNo: r.attempt_no,
    status: r.status,
    zone: r.zone,
    role: r.verification_role ?? r.orchestration_role ?? 'executor',
    workerId: r.worker_id,
    worker:
      r.w_name && r.w_tier && r.w_harness
        ? {
            name: r.w_name,
            sandboxTier: r.w_tier,
            harness: r.w_harness,
            modelFamily: r.w_family,
            fake: r.w_harness === 'fake' || r.w_tier === 'fake',
          }
        : null,
    failureKind: r.failure_kind,
    createdAt: isoReq(r.created_at),
    startedAt: iso(r.started_at),
    finishedAt: iso(r.finished_at),
    heartbeatAt: iso(r.heartbeat_at),
    durationMs: end ? Math.max(0, end.getTime() - start.getTime()) : null,
  };
}

/** Member projects of `organizationId` (scope list), in the caller's scope. */
function memberProjectIds(req: FastifyRequest, organizationId: string): string[] {
  const principal = requirePrincipal(req);
  return [...principal.projects.entries()]
    .filter(
      ([id, m]) =>
        m.organizationId === organizationId &&
        authorize(principal, 'project.read', { organizationId, projectId: id }).allow,
    )
    .map(([id]) => id)
    .sort();
}

export function readModelRoutes(app: FastifyInstance, ctx: ApiContext): void {
  // ------------------------------------------------------------------------------------------ global overview
  app.get(
    '/global/overview',
    {
      schema: {
        tags: ['read-models'],
        summary:
          'Global Command Center read model: authorized portfolio and KPI totals. Totals and per-project aggregates cover MEMBER projects only; org owners/admins additionally get directory metadata (no counts) of other projects.',
        response: withErrors({ 200: GlobalOverview }),
      },
    },
    async (req) => {
      const principal = requirePrincipal(req);
      const organizations: Static<typeof GlobalOverview>['organizations'] = [];
      const portfolio: Static<typeof PortfolioEntry>[] = [];
      for (const [orgId, roles] of [...principal.orgRoles.entries()].sort(([a], [b]) =>
        a < b ? -1 : 1,
      )) {
        const scope = resolveScope(principal, orgId);
        if (!scope) continue;
        const directory = authorize(principal, 'project.directory.read', {
          organizationId: orgId,
        }).allow;
        const members = memberProjectIds(req, orgId);
        await withScope(ctx.pool, scope, async (q) => {
          const org = (
            await q.query<{ name: string }>('SELECT name FROM jinxed.organizations WHERE id = $1', [
              orgId,
            ])
          ).rows[0];
          if (!org) return;
          organizations.push({
            id: orgId,
            name: org.name,
            myRoles: [...roles],
            canReadWorkers: authorize(principal, 'organization.workers.read', {
              organizationId: orgId,
            }).allow,
          });
          const rows = (
            await q.query<{
              id: string;
              workspace_id: string;
              slug: string;
              name: string;
              lifecycle: Static<typeof Lifecycle>;
            }>(
              `SELECT id, workspace_id, slug, name, lifecycle FROM jinxed.projects
               WHERE organization_id = $1 AND id = ANY($2::uuid[]) ORDER BY name, id`,
              [orgId, members],
            )
          ).rows;
          const aggregates = await projectsAggregates(
            q,
            orgId,
            rows.map((p) => p.id),
          );
          for (const p of rows) {
            portfolio.push({
              id: p.id,
              organizationId: orgId,
              organizationName: org.name,
              workspaceId: p.workspace_id,
              slug: p.slug,
              name: p.name,
              lifecycle: p.lifecycle,
              access: 'member',
              myRoles: [...(principal.projects.get(p.id)?.roles ?? [])],
              aggregates: aggregates.get(p.id)!,
            });
          }
          if (directory) {
            const ws = await q.query<{ id: string }>(
              'SELECT id FROM jinxed.workspaces WHERE organization_id = $1 ORDER BY id',
              [orgId],
            );
            for (const w of ws.rows) {
              const meta = await q.query<{
                id: string;
                workspace_id: string;
                slug: string;
                name: string;
                lifecycle: Static<typeof Lifecycle>;
              }>('SELECT * FROM jinxed.org_project_directory($1, $2)', [orgId, w.id]);
              for (const p of meta.rows) {
                if (principal.projects.has(p.id)) continue;
                portfolio.push({
                  id: p.id,
                  organizationId: orgId,
                  organizationName: org.name,
                  workspaceId: p.workspace_id,
                  slug: p.slug,
                  name: p.name,
                  lifecycle: p.lifecycle,
                  access: 'metadata',
                  myRoles: [],
                  aggregates: null,
                });
              }
            }
          }
        });
      }
      const totals: Static<typeof GlobalOverview>['totals'] = {
        memberProjects: 0,
        metadataOnlyProjects: 0,
        activeProjects: 0,
        activeAgents: 0,
        activeSessions: 0,
        tasks: {},
        openApprovals: 0,
        verification: { open: 0, escalated: 0, accepted: 0, rejectedOrBlocked: 0, invalidated: 0 },
        usage: emptyUsage(),
        killSwitchesEngaged: 0,
        oldestQueuedSeconds: null,
      };
      for (const p of portfolio) {
        if (!p.aggregates) {
          totals.metadataOnlyProjects++;
          continue;
        }
        const a = p.aggregates;
        totals.memberProjects++;
        if (p.lifecycle === 'ACTIVE') totals.activeProjects++;
        totals.activeAgents += a.activeAgents;
        totals.activeSessions += a.activeSessions;
        totals.openApprovals += a.openApprovals;
        if (a.killSwitchEngaged) totals.killSwitchesEngaged++;
        for (const [s, c] of Object.entries(a.tasks.byState))
          totals.tasks[s] = (totals.tasks[s] ?? 0) + c;
        for (const k of Object.keys(totals.verification) as (keyof typeof a.verification)[])
          totals.verification[k] += a.verification[k];
        addUsage(totals.usage, a.usage);
        if (
          a.oldestQueuedSeconds !== null &&
          (totals.oldestQueuedSeconds === null ||
            a.oldestQueuedSeconds > totals.oldestQueuedSeconds)
        )
          totals.oldestQueuedSeconds = a.oldestQueuedSeconds;
      }
      return {
        generatedAt: new Date().toISOString(),
        principal: { id: principal.id, kind: principal.kind },
        organizations,
        totals,
        portfolio,
      };
    },
  );

  // ------------------------------------------------------------------------------------------ global activity
  app.get<{ Querystring: ActivityQuery }>(
    '/global/activity',
    {
      schema: {
        tags: ['read-models'],
        summary:
          'Recent events of the caller’s member projects (newest first; type and ids only — payloads are never included). projectId narrows to one member project (others: 404).',
        querystring: ActivityQuery,
        response: withErrors({ 200: Type.Object({ items: Type.Array(ActivityItem) }) }),
      },
    },
    async (req) => {
      const principal = requirePrincipal(req);
      const limit = req.query.limit ?? 50;
      if (req.query.projectId && !principal.projects.has(req.query.projectId)) {
        throw notVisible(ctx, req, 'project.events.subscribe', req.query.projectId);
      }
      const items: Static<typeof ActivityItem>[] = [];
      for (const orgId of principal.orgRoles.keys()) {
        const scope = resolveScope(principal, orgId);
        if (!scope) continue;
        let projects = memberProjectIds(req, orgId);
        if (req.query.projectId) projects = projects.filter((p) => p === req.query.projectId);
        if (projects.length === 0) continue;
        const rows = await withScope(
          ctx.pool,
          scope,
          async (q) =>
            (
              await q.query<{
                id: string;
                seq: string;
                project_id: string;
                type: string;
                aggregate_id: string;
                aggregate_version: number;
                actor_id: string;
                correlation_id: string;
                occurred_at: Date;
              }>(
                `SELECT id, seq::text AS seq, project_id, type, aggregate_id, aggregate_version, actor_id,
                        correlation_id, occurred_at
                 FROM jinxed.project_events
                 WHERE organization_id = $1 AND project_id = ANY($2::uuid[])
                   AND ($3::text IS NULL OR starts_with(type, $3::text))
                 ORDER BY occurred_at DESC, project_events.seq DESC LIMIT $4`,
                [orgId, projects, req.query.typePrefix ?? null, limit],
              )
            ).rows,
        );
        for (const r of rows)
          items.push({
            eventId: r.id,
            seq: Number(r.seq),
            organizationId: orgId,
            projectId: r.project_id,
            type: r.type,
            aggregateId: r.aggregate_id,
            aggregateVersion: r.aggregate_version,
            actorId: r.actor_id,
            correlationId: r.correlation_id,
            occurredAt: isoReq(r.occurred_at),
          });
      }
      items.sort((a, b) =>
        a.occurredAt < b.occurredAt ? 1 : a.occurredAt > b.occurredAt ? -1 : 0,
      );
      return { items: items.slice(0, limit) };
    },
  );

  // ------------------------------------------------------------------------------------------ global sessions
  app.get<{ Querystring: { limit?: number } }>(
    '/global/sessions',
    {
      schema: {
        tags: ['read-models'],
        summary:
          'Execution sessions (task attempts) of the caller’s member projects, newest first (metadata only).',
        querystring: Type.Object(
          { limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 200 })) },
          { additionalProperties: false },
        ),
        response: withErrors({ 200: Type.Object({ items: Type.Array(SessionSummary) }) }),
      },
    },
    async (req) => {
      const principal = requirePrincipal(req);
      const limit = req.query.limit ?? 50;
      const items: SessionSummary[] = [];
      for (const orgId of principal.orgRoles.keys()) {
        const scope = resolveScope(principal, orgId);
        const projects = memberProjectIds(req, orgId).filter(
          (p) =>
            authorize(principal, 'project.sessions.read', { organizationId: orgId, projectId: p })
              .allow,
        );
        if (!scope || projects.length === 0) continue;
        const rows = await withScope(
          ctx.pool,
          scope,
          async (q) =>
            (
              await q.query<AttemptRow>(
                `${ATTEMPT_SELECT} WHERE a.organization_id = $1 AND a.project_id = ANY($2::uuid[])
                 ORDER BY a.created_at DESC, a.id LIMIT $3`,
                [orgId, projects, limit],
              )
            ).rows,
        );
        items.push(...rows.map(toSession));
      }
      items.sort((a, b) => (a.createdAt < b.createdAt ? 1 : a.createdAt > b.createdAt ? -1 : 0));
      return { items: items.slice(0, limit) };
    },
  );

  // ------------------------------------------------------------------------------------------ project sessions
  app.get<{ Params: { projectId: string }; Querystring: SessionListQuery }>(
    '/projects/:projectId/sessions',
    {
      schema: {
        tags: ['read-models'],
        summary: 'Execution sessions (task attempts) of the project, newest first (metadata only).',
        params: ProjectIdParams,
        querystring: SessionListQuery,
        response: withErrors({ 200: Type.Object({ items: Type.Array(SessionSummary) }) }),
      },
    },
    async (req) =>
      inProject(
        ctx,
        req,
        req.params.projectId,
        'project.sessions.read',
        { lock: false },
        async (p) => {
          const rows = await p.q.query<AttemptRow>(
            `${ATTEMPT_SELECT} WHERE a.organization_id = $1 AND a.project_id = $2
               AND ($3::uuid IS NULL OR a.task_id = $3::uuid)
             ORDER BY a.created_at DESC, a.id LIMIT $4`,
            [p.organizationId, p.project.id, req.query.taskId ?? null, req.query.limit ?? 100],
          );
          return { items: rows.rows.map(toSession) };
        },
      ),
  );

  app.get<{ Params: { projectId: string; sessionId: string } }>(
    '/projects/:projectId/sessions/:sessionId',
    {
      schema: {
        tags: ['read-models'],
        summary:
          'Deep Inspection of one session (task attempt): timeline, tool requests (hash + decision, no parameters), message metadata, context provenance, artifacts, usage (actual vs estimated vs unknown) and verification. Payloads and reasoning are never returned.',
        params: SessionParams,
        response: withErrors({ 200: SessionDetail }),
      },
    },
    async (req) =>
      inProject(
        ctx,
        req,
        req.params.projectId,
        'project.sessions.read',
        { lock: false },
        async (p) => {
          const org = p.organizationId;
          const pid = p.project.id;
          const a = (
            await p.q.query<
              AttemptRow & {
                result: Record<string, unknown> | null;
                lease_expires_at: Date;
              }
            >(
              `SELECT x.*, aa.result, aa.lease_expires_at FROM (${ATTEMPT_SELECT}
                 WHERE a.organization_id = $1 AND a.project_id = $2 AND a.id = $3) x
               JOIN jinxed.task_attempts aa ON aa.id = x.id`,
              [org, pid, req.params.sessionId],
            )
          ).rows[0];
          if (!a) throw notVisible(ctx, req, 'project.sessions.read', req.params.sessionId);
          const t = (
            await p.q.query<{
              id: string;
              title: string;
              state: string;
              kind: string;
              risk_class: string;
              classification: string;
              depth: number;
              parent_task_id: string | null;
              input_hash: string;
              input_version: number;
              criteria: number;
              input_refs: number;
              verification_run_id: string | null;
              agent_instance_id: string | null;
            }>(
              `SELECT id, title, state, kind, risk_class, classification, depth, parent_task_id, input_hash,
                      input_version, jsonb_array_length(acceptance_criteria) AS criteria,
                      COALESCE(jsonb_array_length(CASE WHEN jsonb_typeof(input->'inputArtifactRefs') = 'array'
                        THEN input->'inputArtifactRefs' END), 0) AS input_refs,
                      verification_run_id, agent_instance_id
               FROM jinxed.tasks WHERE organization_id = $1 AND project_id = $2 AND id = $3`,
              [org, pid, a.task_id],
            )
          ).rows[0];
          if (!t) throw notVisible(ctx, req, 'project.sessions.read', req.params.sessionId);
          const [
            inst,
            transitions,
            events,
            tools,
            messages,
            agentSession,
            usage,
            usageRows,
            res,
            runs,
          ] = await Promise.all([
            t.agent_instance_id
              ? p.q.query<{ id: string; role: string; harness: string; model_family: string }>(
                  `SELECT id, role, harness, model_family FROM jinxed.agent_instances
                     WHERE organization_id = $1 AND project_id = $2 AND id = $3`,
                  [org, pid, t.agent_instance_id],
                )
              : Promise.resolve({ rows: [] }),
            p.q.query<{
              from_state: string | null;
              to_state: string;
              reason: string;
              actor_id: string;
              correlation_id: string | null;
              created_at: Date;
            }>(
              `SELECT from_state, to_state, reason, actor_id, correlation_id::text, created_at
                 FROM jinxed.task_transitions WHERE organization_id = $1 AND project_id = $2 AND task_id = $3
                 ORDER BY task_version, created_at LIMIT 500`,
              [org, pid, a.task_id],
            ),
            p.q.query<{
              type: string;
              actor_id: string;
              correlation_id: string;
              occurred_at: Date;
            }>(
              `SELECT type, actor_id, correlation_id, occurred_at FROM jinxed.project_events
                 WHERE organization_id = $1 AND project_id = $2 AND aggregate_id = ANY($3::uuid[])
                 ORDER BY seq LIMIT 500`,
              [org, pid, [a.task_id, a.id]],
            ),
            p.q.query<{
              id: string;
              action: string;
              resource_id: string;
              payload_hash: string;
              decision: string;
              reason_codes: string[];
              obligations: string[];
              risk_class: string;
              policy_revision: string;
              created_at: Date;
              e_status: string | null;
              e_executor: string | null;
              e_approval: string | null;
              e_at: Date | null;
            }>(
              `SELECT r.id, r.action, r.resource_id, r.payload_hash, r.decision, r.reason_codes, r.obligations,
                        r.risk_class, r.policy_revision, r.created_at, e.status AS e_status,
                        e.executor AS e_executor, e.approval_id AS e_approval, e.created_at AS e_at
                 FROM jinxed.action_requests r
                 LEFT JOIN jinxed.action_executions e ON e.organization_id = r.organization_id
                   AND e.project_id = r.project_id AND e.action_request_id = r.id
                 WHERE r.organization_id = $1 AND r.project_id = $2 AND r.attempt_id = $3
                 ORDER BY r.created_at, r.id LIMIT 200`,
              [org, pid, a.id],
            ),
            p.q.query<{
              id: string;
              type: string;
              sender_id: string;
              recipient_id: string;
              attempt_id: string;
              delivery_status: string;
              classification: string;
              refs: number;
              bytes: number;
              created_at: Date;
            }>(
              `SELECT id, type, sender_id, recipient_id, attempt_id, delivery_status, classification,
                        cardinality(artifact_refs) AS refs, pg_column_size(payload) AS bytes, created_at
                 FROM jinxed.agent_messages
                 WHERE organization_id = $1 AND project_id = $2 AND (attempt_id = $3 OR recipient_task_id = $4)
                 ORDER BY created_at, id LIMIT 200`,
              [org, pid, a.id, a.task_id],
            ),
            p.q.query<{
              id: string;
              zone: string;
              status: string;
              context_id: string;
            }>(
              `SELECT s.id, s.zone, s.status, s.context_id
                 FROM jinxed.agent_sessions s WHERE s.organization_id = $1 AND s.project_id = $2 AND s.task_id = $3`,
              [org, pid, a.task_id],
            ),
            p.q.query<UsageRow>(
              `SELECT ${USAGE_SELECT} FROM jinxed.usage_records
                 WHERE organization_id = $1 AND project_id = $2 AND attempt_id = $3`,
              [org, pid, a.id],
            ),
            p.q.query<{
              id: string;
              source: string;
              usage_known: boolean;
              estimated_tokens: string;
              estimated_cost_micros: string;
              actual_tokens: string | null;
              actual_cost_micros: string | null;
              charged_tokens: string;
              charged_cost_micros: string;
              overrun: boolean;
              created_at: Date;
            }>(
              `SELECT id, source, usage_known, estimated_tokens, estimated_cost_micros, actual_tokens,
                        actual_cost_micros, charged_tokens, charged_cost_micros, overrun, created_at
                 FROM jinxed.usage_records WHERE organization_id = $1 AND project_id = $2 AND attempt_id = $3
                 ORDER BY created_at, id LIMIT 100`,
              [org, pid, a.id],
            ),
            p.q.query<{
              id: string;
              status: string;
              tokens: string;
              cost_micros: string;
              created_at: Date;
            }>(
              `SELECT id, status, tokens, cost_micros, created_at FROM jinxed.budget_reservations
                 WHERE organization_id = $1 AND project_id = $2 AND attempt_id = $3 ORDER BY created_at, id LIMIT 50`,
              [org, pid, a.id],
            ),
            p.q.query<{
              id: string;
              relation: 'subject' | 'reviewer';
              round: number;
              status: string;
              outcome: string | null;
              gates_passed: boolean | null;
              locked: boolean;
              created_at: Date;
            }>(
              `SELECT r.id, CASE WHEN r.subject_task_id = $3 THEN 'subject' ELSE 'reviewer' END AS relation,
                        r.round, r.status, r.outcome, r.gates_passed,
                        EXISTS (SELECT 1 FROM jinxed.review_locks l WHERE l.run_id = r.id) AS locked, r.created_at
                 FROM jinxed.verification_runs r
                 WHERE r.organization_id = $1 AND r.project_id = $2
                   AND (r.subject_task_id = $3 OR r.id = $4::uuid)
                 ORDER BY r.round, r.created_at LIMIT 50`,
              [org, pid, a.task_id, t.verification_run_id],
            ),
          ]);
          const timeline: Static<typeof TimelineEntry>[] = [
            {
              at: isoReq(a.created_at),
              kind: 'attempt' as const,
              label: `attempt ${a.attempt_no} leased`,
              reason: null,
              actorId: null,
              correlationId: null,
            },
            ...(a.started_at
              ? [
                  {
                    at: isoReq(a.started_at),
                    kind: 'attempt' as const,
                    label: `attempt ${a.attempt_no} started`,
                    reason: null,
                    actorId: null,
                    correlationId: null,
                  },
                ]
              : []),
            ...(a.finished_at
              ? [
                  {
                    at: isoReq(a.finished_at),
                    kind: 'attempt' as const,
                    label: `attempt ${a.attempt_no} ${a.status.toLowerCase()}`,
                    reason: a.failure_kind,
                    actorId: null,
                    correlationId: null,
                  },
                ]
              : []),
            ...transitions.rows.map((r) => ({
              at: isoReq(r.created_at),
              kind: 'transition' as const,
              label: `${r.from_state ?? '∅'} → ${r.to_state}`,
              reason: r.reason,
              actorId: r.actor_id,
              correlationId: r.correlation_id,
            })),
            ...events.rows.map((r) => ({
              at: isoReq(r.occurred_at),
              kind: 'event' as const,
              label: r.type,
              reason: null,
              actorId: r.actor_id,
              correlationId: r.correlation_id,
            })),
          ].sort((x, y) => (x.at < y.at ? -1 : x.at > y.at ? 1 : 0));

          // Artifacts: the refs the attempt reported; metadata only where the caller holds a grant (RLS).
          const result = a.result && typeof a.result === 'object' ? a.result : null;
          const output =
            result && typeof result.output === 'object' && result.output !== null
              ? (result.output as Record<string, unknown>)
              : result;
          const refs = Array.isArray(output?.artifacts)
            ? (output.artifacts as unknown[])
                .filter(
                  (r): r is string => typeof r === 'string' && /^artifact:[0-9a-f-]{36}$/.test(r),
                )
                .slice(0, 16)
            : [];
          const versions = refs.length
            ? (
                await p.q.query<{
                  id: string;
                  name: string;
                  sha256: string;
                  size_bytes: number;
                  mime_type: string;
                  state: string;
                }>(
                  `SELECT v.id, x.name, v.sha256, v.size_bytes, v.mime_type, v.state
                   FROM jinxed.artifact_versions v JOIN jinxed.artifacts x ON x.organization_id = v.organization_id
                     AND x.project_id = v.project_id AND x.id = v.artifact_id
                   WHERE v.organization_id = $1 AND v.project_id = $2 AND v.id = ANY($3::uuid[])`,
                  [org, pid, refs.map((r) => r.slice('artifact:'.length))],
                )
              ).rows
            : [];
          const byId = new Map(versions.map((v) => [v.id, v]));
          const s = agentSession.rows[0];
          const i = inst.rows[0];
          return {
            session: toSession(a),
            task: {
              id: t.id,
              title: t.title,
              state: t.state,
              kind: t.kind,
              riskClass: t.risk_class,
              classification: t.classification,
              depth: t.depth,
              parentTaskId: t.parent_task_id,
              inputHash: t.input_hash,
              inputVersion: t.input_version,
              acceptanceCriteria: t.criteria,
              verificationRunId: t.verification_run_id,
              agentInstanceId: t.agent_instance_id,
            },
            instance: i
              ? { id: i.id, role: i.role, harness: i.harness, modelFamily: i.model_family }
              : null,
            timeline,
            tools: tools.rows.map((r) => ({
              id: r.id,
              action: r.action,
              resourceId: r.resource_id,
              payloadHash: r.payload_hash,
              decision: r.decision,
              reasonCodes: r.reason_codes,
              obligations: r.obligations,
              riskClass: r.risk_class,
              policyRevision: r.policy_revision,
              createdAt: isoReq(r.created_at),
              execution:
                r.e_status && r.e_executor && r.e_at
                  ? {
                      status: r.e_status,
                      executor: r.e_executor,
                      approvalId: r.e_approval,
                      createdAt: isoReq(r.e_at),
                    }
                  : null,
            })),
            messages: messages.rows.map((m) => ({
              id: m.id,
              type: m.type,
              senderId: m.sender_id,
              recipientId: m.recipient_id,
              direction: m.attempt_id === a.id ? ('sent' as const) : ('received' as const),
              deliveryStatus: m.delivery_status,
              classification: m.classification,
              artifactRefs: m.refs,
              payloadBytes: m.bytes,
              createdAt: isoReq(m.created_at),
            })),
            context: {
              agentSession: s
                ? { id: s.id, zone: s.zone, status: s.status, contextId: s.context_id }
                : null,
              memoryEntries: null,
              inputArtifactRefs: t.input_refs,
              modelContextUsage: null,
            },
            artifacts: refs.map((ref) => {
              const v = byId.get(ref.slice('artifact:'.length));
              return {
                ref,
                visible: !!v,
                name: v?.name ?? null,
                sha256: v?.sha256 ?? null,
                sizeBytes: v?.size_bytes ?? null,
                mimeType: v?.mime_type ?? null,
                state: v?.state ?? null,
              };
            }),
            result: output
              ? {
                  summary:
                    typeof output.summary === 'string' ? output.summary.slice(0, 4000) : null,
                  rejectedOutputs: Array.isArray(output.rejectedOutputs)
                    ? output.rejectedOutputs.length
                    : 0,
                }
              : null,
            usage: {
              totals: toUsage(usage.rows[0]),
              records: usageRows.rows.map((u) => ({
                id: u.id,
                source: u.source,
                usageKnown: u.usage_known,
                estimated: {
                  tokens: n(u.estimated_tokens),
                  costMicros: n(u.estimated_cost_micros),
                },
                actual: u.usage_known
                  ? { tokens: n(u.actual_tokens), costMicros: n(u.actual_cost_micros) }
                  : null,
                charged: { tokens: n(u.charged_tokens), costMicros: n(u.charged_cost_micros) },
                overrun: u.overrun,
                createdAt: isoReq(u.created_at),
              })),
              reservations: res.rows.map((r) => ({
                id: r.id,
                status: r.status,
                reserved: { tokens: n(r.tokens), costMicros: n(r.cost_micros) },
                createdAt: isoReq(r.created_at),
              })),
              providerPriceRevision: null,
            },
            verification: runs.rows.map((r) => ({
              runId: r.id,
              relation: r.relation,
              round: r.round,
              status: r.status,
              outcome: r.outcome,
              gatesPassed: r.gates_passed,
              blindLocked: r.locked,
              createdAt: isoReq(r.created_at),
            })),
          };
        },
      ),
  );

  // ------------------------------------------------------------------------------------------ task graph
  app.get<{ Params: { projectId: string } }>(
    '/projects/:projectId/task-graph',
    {
      schema: {
        tags: ['read-models'],
        summary:
          'Task DAG of the project (at most 500 newest tasks): delegation, dependency and verification edges.',
        params: ProjectIdParams,
        response: withErrors({ 200: TaskGraph }),
      },
    },
    async (req) =>
      inProject(
        ctx,
        req,
        req.params.projectId,
        'project.tasks.read',
        { lock: false },
        async (p) => {
          const LIMIT = 500;
          const nodes = (
            await p.q.query<{
              id: string;
              title: string;
              state: string;
              kind: string;
              depth: number;
              parent_task_id: string | null;
              verification_run_id: string | null;
              verification_role: string | null;
              orchestration_role: string | null;
              subject: string | null;
              attempts: number;
              created_at: Date;
            }>(
              `SELECT t.id, t.title, t.state, t.kind, t.depth, t.parent_task_id, t.verification_run_id,
                    t.verification_role, t.orchestration_role, r.subject_task_id AS subject,
                    t.attempt_count AS attempts, t.created_at
             FROM jinxed.tasks t
             LEFT JOIN jinxed.verification_runs r ON r.organization_id = t.organization_id
               AND r.project_id = t.project_id AND r.id = t.verification_run_id
             WHERE t.organization_id = $1 AND t.project_id = $2
             ORDER BY t.created_at DESC, t.id LIMIT ${LIMIT + 1}`,
              [p.organizationId, p.project.id],
            )
          ).rows;
          const truncated = nodes.length > LIMIT;
          const kept = nodes.slice(0, LIMIT).reverse();
          const ids = new Set(kept.map((x) => x.id));
          const deps = (
            await p.q.query<{ task_id: string; depends_on_task_id: string }>(
              `SELECT task_id, depends_on_task_id FROM jinxed.task_dependencies
             WHERE organization_id = $1 AND project_id = $2 AND task_id = ANY($3::uuid[])`,
              [p.organizationId, p.project.id, [...ids]],
            )
          ).rows;
          const nodeType = (x: (typeof kept)[number]) =>
            x.verification_role === 'blind_reviewer'
              ? 'blind_review'
              : x.verification_role === 'adversarial_reviewer'
                ? 'adversarial_review'
                : x.verification_role === 'arbiter'
                  ? 'arbitration'
                  : x.orchestration_role
                    ? 'orchestration'
                    : 'execution';
          const edges: Static<typeof GraphEdge>[] = [];
          for (const x of kept) {
            if (x.parent_task_id && ids.has(x.parent_task_id))
              edges.push({ from: x.parent_task_id, to: x.id, type: 'delegation' });
            if (x.subject && ids.has(x.subject))
              edges.push({ from: x.subject, to: x.id, type: 'verification' });
          }
          for (const d of deps)
            if (ids.has(d.depends_on_task_id))
              edges.push({ from: d.depends_on_task_id, to: d.task_id, type: 'dependency' });
          return {
            nodes: kept.map((x) => ({
              id: x.id,
              title: x.title,
              state: x.state,
              kind: x.kind,
              nodeType: nodeType(x),
              depth: x.depth,
              parentTaskId: x.parent_task_id,
              verificationRunId: x.verification_run_id,
              attempts: x.attempts,
              createdAt: isoReq(x.created_at),
            })),
            edges,
            truncated,
          };
        },
      ),
  );

  // ------------------------------------------------------------------------------------------ project audit
  app.get<{ Params: { projectId: string }; Querystring: { limit?: number } }>(
    '/projects/:projectId/audit/events',
    {
      schema: {
        tags: ['read-models'],
        summary:
          'Project audit trail (owner/admin/auditor), newest first; action, resource ids and decision only (details are not returned).',
        params: ProjectIdParams,
        querystring: Type.Object(
          { limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 500 })) },
          { additionalProperties: false },
        ),
        response: withErrors({ 200: Type.Object({ items: Type.Array(AuditItem) }) }),
      },
    },
    async (req) =>
      inProject(
        ctx,
        req,
        req.params.projectId,
        'project.audit.read',
        { lock: false },
        async (p) => {
          const rows = await p.q.query<{
            id: string;
            actor_id: string;
            action: string;
            resource_type: string;
            resource_id: string;
            resource_version: number | null;
            decision: string;
            request_id: string;
            occurred_at: Date;
          }>(
            `SELECT id, actor_id, action, resource_type, resource_id, resource_version, decision, request_id,
                  occurred_at
           FROM jinxed.project_audit_events WHERE organization_id = $1 AND project_id = $2
           ORDER BY occurred_at DESC, id LIMIT $3`,
            [p.organizationId, p.project.id, req.query.limit ?? 100],
          );
          return {
            items: rows.rows.map((r) => ({
              id: r.id,
              actorId: r.actor_id,
              action: r.action,
              resourceType: r.resource_type,
              resourceId: r.resource_id,
              resourceVersion: r.resource_version,
              decision: r.decision,
              requestId: r.request_id,
              occurredAt: isoReq(r.occurred_at),
            })),
          };
        },
      ),
  );
}
