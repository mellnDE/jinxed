import { createHash, randomBytes } from 'node:crypto';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { Type } from '@sinclair/typebox';
import { JinxedError, type PolicyDecision } from '@jinxed/contracts';
import type { ArtifactGateway } from '@jinxed/artifact-gateway';
import { appendAuditEvent } from '@jinxed/audit';
import type { Logger } from '@jinxed/observability';
import { withScope } from '@jinxed/persistence';
import {
  checkLease,
  commitUsage,
  requireTask,
  reserve,
  TaskEngine,
  type BudgetAmounts,
  type EngineScope,
  type LeaseRef,
} from '@jinxed/task-engine';
import {
  AcquireRequest,
  AcquireResponse,
  ArtifactSubmitRequest,
  EgressDenied,
  EgressPolicy,
  EnrollRequest,
  EnrollResponse,
  HeartbeatResponse,
  LeaseHeartbeatRequest,
  LeaseOnlyRequest,
  MAX_REPORT_OUTPUT_BYTES,
  ReportRequest,
  ReportResponse,
  SESSION_TOKEN_RE,
  ToolGateway,
  ToolInvokeRequest,
  type ArtifactSubmitRequest as ArtifactSubmitBody,
  type LeaseRefBody,
  type ReportRequest as ReportBody,
  type ToolAuditRecord,
  type ToolManifest,
} from '@jinxed/worker-runtime';
import type pg from 'pg';
import { ErrorBody } from '../v1/schemas';

/**
 * Worker gateway (WP-05, G05, ADR-0020): the ONLY interface of the execution plane. Mounted as a SIBLING of /api/v1
 * at /api/v1/worker — user authentication (OIDC / dev header) is NOT accepted here and worker sessions are NOT accepted
 * on user routes. Every request is authenticated with the worker session secret (sha256 looked up by the dedicated
 * gateway principal through `worker_session_authenticate`), then runs in a transaction scoped to the worker principal,
 * its organization, the ONE enrolled project of the request and the authenticated worker session
 * (`jinxed.worker_session_id`). The database re-checks session validity, worker status and project enrollment on every
 * lease use (migration 0014). Lease operations additionally bind the context session namespace to the attempt id and
 * the attempt's zone, read from the attempt row — never from the request.
 */
export const WORKER_GATEWAY_PRINCIPAL_ID = '00000000-0000-4000-8000-00000000f002';

export interface WorkerGatewayOptions {
  pool: pg.Pool;
  logger: Logger;
  artifacts: ArtifactGateway | null;
  /** Session lifetime (seconds, ≤ 24 h). */
  sessionTtlSeconds?: number;
  /** Conservative per-attempt usage reservation made at start (settled with the reported actual usage). */
  attemptReservation?: BudgetAmounts;
  /** Hosts the mediated `net.fetch` tool may reach (FAKE responses only — no real external request in WP-05). */
  fetchAllowlist?: readonly string[];
}

interface WorkerIdentity {
  sessionId: string;
  workerId: string;
  principalId: string;
  organizationId: string;
  status: 'ACTIVE' | 'DRAINING';
  projectIds: string[];
  sandboxTier: string;
}

interface Denial {
  action: string;
  reasonCode: string;
  projectId?: string | undefined;
  resourceId: string;
}

declare module 'fastify' {
  interface FastifyRequest {
    worker: WorkerIdentity | null;
    workerDenials: Denial[] | null;
  }
}

const sha256 = (s: string) => createHash('sha256').update(s, 'utf8').digest('hex');
const newSecret = (prefix: string) => `${prefix}${randomBytes(32).toString('base64url')}`;

const workerErrors = (ok: Record<number, unknown>) => ({
  ...ok,
  400: { $ref: 'ErrorBody#' },
  401: { $ref: 'ErrorBody#' },
  403: { $ref: 'ErrorBody#' },
  404: { $ref: 'ErrorBody#' },
  409: { $ref: 'ErrorBody#' },
});

/** Fake, mediated tools of WP-05 (no real external effects). Each authorizes against the lease's granted actions. */
function fakeTools(
  fetch: EgressPolicy,
): { manifest: ToolManifest; handler: (i: unknown) => Promise<string> }[] {
  return [
    {
      manifest: {
        name: 'workspace.echo',
        version: 1,
        description: 'FAKE tool: echoes its input text (tests the mediated tool path).',
        action: 'tool.echo',
        inputSchema: Type.Object(
          { text: Type.String({ maxLength: 1000 }) },
          { additionalProperties: false },
        ),
        timeoutMs: 2000,
        maxOutputBytes: 4096,
      },
      handler: async (i) => `echo: ${(i as { text: string }).text}`,
    },
    {
      manifest: {
        name: 'net.fetch',
        version: 1,
        description:
          'FAKE egress tool: checks the URL against the egress policy and returns canned content (no real request).',
        action: 'net.fetch',
        inputSchema: Type.Object(
          { url: Type.String({ maxLength: 2000 }) },
          { additionalProperties: false },
        ),
        timeoutMs: 2000,
        maxOutputBytes: 4096,
      },
      handler: async (i) => {
        const { host } = fetch.checkUrl((i as { url: string }).url); // throws EgressDenied
        return `FAKE response from ${host} (no network request was made)`;
      },
    },
  ];
}

export function workerGatewayPlugin(opts: WorkerGatewayOptions) {
  const engine = new TaskEngine({ logger: opts.logger });
  const sessionTtl = opts.sessionTtlSeconds ?? 12 * 3600;
  const reservation = opts.attemptReservation ?? { tokens: 1000, costMicros: 0 };
  const egress = new EgressPolicy((opts.fetchAllowlist ?? []).map((host) => ({ host })));

  return async (app: FastifyInstance) => {
    app.addSchema(ErrorBody);
    app.decorateRequest('worker', null);
    app.decorateRequest('workerDenials', null);

    const deny = (req: FastifyRequest, d: Denial) => {
      if (Array.isArray(req.workerDenials) && req.workerDenials.length < 20)
        req.workerDenials.push(d);
    };

    app.addHook('onRequest', async (req) => {
      req.workerDenials = [];
      if (req.url.split('?')[0] === '/api/v1/worker/enroll') return;
      const raw = req.headers.authorization;
      const m = typeof raw === 'string' ? /^Bearer (\S+)$/.exec(raw) : null;
      const token = m?.[1];
      if (!token || !SESSION_TOKEN_RE.test(token)) {
        deny(req, {
          action: 'worker.authenticate',
          reasonCode: 'WORKER_SESSION_MISSING',
          resourceId: 'worker:session',
        });
        throw new JinxedError('UNAUTHENTICATED', 'worker session required');
      }
      const r = await withScope(opts.pool, { principalId: WORKER_GATEWAY_PRINCIPAL_ID }, (q) =>
        q.query<{
          o_session_id: string;
          o_worker_id: string;
          o_principal_id: string;
          o_organization_id: string;
          o_worker_status: 'ACTIVE' | 'DRAINING';
          o_project_ids: string[];
          o_sandbox_tier: string;
        }>('SELECT * FROM jinxed.worker_session_authenticate($1)', [sha256(token)]),
      );
      const row = r.rows[0];
      if (!row) {
        deny(req, {
          action: 'worker.authenticate',
          reasonCode: 'WORKER_SESSION_INVALID',
          resourceId: 'worker:session',
        });
        throw new JinxedError('UNAUTHENTICATED', 'worker session required');
      }
      req.worker = {
        sessionId: row.o_session_id,
        workerId: row.o_worker_id,
        principalId: row.o_principal_id,
        organizationId: row.o_organization_id,
        status: row.o_worker_status,
        projectIds: row.o_project_ids,
        sandboxTier: row.o_sandbox_tier,
      };
    });

    // Denials go to the audit chain before the response leaves (own transaction): the authenticated worker's own
    // stream, or the gateway principal's stream for unauthenticated requests. Fail closed: if a denial cannot be
    // audited, the response is 503 (every worker route is state-changing).
    app.addHook('onSend', async (req, reply, payload) => {
      const denials = req.workerDenials ?? [];
      req.workerDenials = [];
      if (denials.length === 0) return payload;
      const actor = req.worker?.principalId ?? WORKER_GATEWAY_PRINCIPAL_ID;
      try {
        await withScope(opts.pool, { principalId: actor }, async (q) => {
          for (const d of denials) {
            await appendAuditEvent(q, {
              stream: { kind: 'principal' },
              actorId: actor,
              action: d.action,
              resourceId: d.resourceId,
              decision: 'DENY',
              reasonCodes: [d.reasonCode],
              correlationId: req.id,
              payload: d.projectId ? { projectId: d.projectId } : {},
            });
          }
        });
        return payload;
      } catch (err) {
        opts.logger.error('audit.worker_denial_write_failed', { requestId: req.id, err });
        reply.code(503).header('content-type', 'application/json; charset=utf-8');
        return JSON.stringify({
          error: {
            code: 'DEPENDENCY_UNAVAILABLE',
            message: 'audit store unavailable; the request was not processed',
            requestId: req.id,
          },
        });
      }
    });

    const worker = (req: FastifyRequest): WorkerIdentity => {
      if (!req.worker) throw new JinxedError('UNAUTHENTICATED', 'worker session required');
      return req.worker;
    };

    /** Scoped transaction for ONE enrolled project of the authenticated worker. */
    const inWorkerProject = <T>(
      req: FastifyRequest,
      projectId: string,
      action: string,
      fn: (s: EngineScope, w: WorkerIdentity) => Promise<T>,
    ): Promise<T> => {
      const w = worker(req);
      if (!w.projectIds.includes(projectId)) {
        deny(req, {
          action,
          reasonCode: 'WORKER_NOT_ENROLLED',
          projectId,
          resourceId: `project:${projectId}`,
        });
        throw new JinxedError('NOT_FOUND', 'not found');
      }
      return withScope(
        opts.pool,
        {
          principalId: w.principalId,
          organizationId: w.organizationId,
          projectIds: [projectId],
          workerSessionId: w.sessionId,
        },
        (q) =>
          fn(
            {
              q,
              organizationId: w.organizationId,
              projectId,
              actorId: w.principalId,
              correlationId: req.id,
            },
            w,
          ),
      );
    };

    /**
     * Lease-bound transaction: the attempt must be one of THIS worker principal's attempts; its id and zone become the
     * transaction's context session (`jinxed.session_id` / `jinxed.zone`) — runtime-bound, not caller-declared.
     */
    const inLease = <T>(
      req: FastifyRequest,
      lease: LeaseRefBody,
      action: string,
      fn: (s: EngineScope, ref: LeaseRef) => Promise<T>,
    ): Promise<T> =>
      inWorkerProject(req, lease.projectId, action, async (s) => {
        const a = await s.q.query<{ zone: string }>(
          `SELECT zone FROM jinxed.task_attempts
           WHERE organization_id = $1 AND project_id = $2 AND id = $3 AND task_id = $4 AND holder_id = $5`,
          [s.organizationId, s.projectId, lease.attemptId, lease.taskId, s.actorId],
        );
        const zone = a.rows[0]?.zone;
        if (!zone) {
          deny(req, {
            action,
            reasonCode: 'LEASE_UNKNOWN',
            projectId: lease.projectId,
            resourceId: `task_attempt:${lease.attemptId}`,
          });
          throw new JinxedError('NOT_FOUND', 'not found');
        }
        await s.q.query(
          "SELECT set_config('jinxed.session_id', $1, true), set_config('jinxed.zone', $2, true)",
          [lease.attemptId, zone],
        );
        return fn(s, {
          taskId: lease.taskId,
          attemptId: lease.attemptId,
          fencingToken: lease.fencingToken,
        });
      });

    /** A refused lease use is audited (stale fencing, cancelled task, revoked session) and answers 409. */
    const staleLease = (
      req: FastifyRequest,
      lease: LeaseRefBody,
      action: string,
      reason: string,
    ) => {
      deny(req, {
        action,
        reasonCode: reason,
        projectId: lease.projectId,
        resourceId: `task_attempt:${lease.attemptId}`,
      });
      return new JinxedError('CONFLICT', 'lease is stale', {
        reason: 'LEASE_STALE',
        leaseReason: reason,
      });
    };

    const requireValidLease = async (
      req: FastifyRequest,
      s: EngineScope,
      ref: LeaseRef,
      lease: LeaseRefBody,
      action: string,
    ) => {
      const c = await checkLease(s.q, s.organizationId, s.projectId, s.actorId, ref, {
        lock: true,
      });
      if (c.status !== 'valid') throw staleLease(req, lease, action, c.reason ?? 'LEASE_INVALID');
      return c;
    };

    const tools = (s: EngineScope, granted: readonly string[]) =>
      new ToolGateway(
        fakeTools(egress),
        async (call, manifest): Promise<PolicyDecision> => {
          const decision = (effect: 'ALLOW' | 'DENY', reasonCodes: string[]): PolicyDecision => ({
            effect,
            policyRevision: 'worker-gateway-lease-grants-v1',
            reasonCodes,
            obligations: [],
          });
          const refuse = (code: string) => decision('DENY', [code]);
          if (!granted.includes(manifest.action)) return refuse('TOOL_ACTION_NOT_GRANTED');
          if (manifest.name === 'net.fetch') {
            // Egress policy per request (default deny): scheme, credentials, host allowlist, port, blocked ranges.
            try {
              egress.checkUrl((call.input as { url: string }).url);
            } catch (err) {
              if (err instanceof EgressDenied) return refuse(`EGRESS_${err.reason}`);
              throw err;
            }
          }
          return decision('ALLOW', []);
        },
        async (r: ToolAuditRecord) => {
          await appendAuditEvent(s.q, {
            stream: { kind: 'project', organizationId: s.organizationId, projectId: s.projectId },
            actorId: s.actorId,
            action: 'tool.invoke',
            resourceId: `tool:${r.tool}`,
            decision: r.outcome === 'ALLOWED' ? 'SUCCEEDED' : 'DENY',
            reasonCodes: r.reasonCodes,
            correlationId: s.correlationId ?? null,
            payloadDigest: r.inputDigest,
          });
        },
      );

    const handle = <B>(
      fn: (req: FastifyRequest<{ Body: B }>, reply: FastifyReply) => Promise<unknown>,
    ) => fn;

    // ---------------------------------------------------------------------------------------------------------
    app.post<{ Body: EnrollRequest }>(
      '/enroll',
      {
        schema: {
          tags: ['worker-protocol'],
          security: [], // the one-time enrollment token in the body is the credential
          summary:
            'Redeem a one-time enrollment token (issued by a project owner/admin) for a worker identity + short-lived session. Every refusal is the same 403.',
          body: EnrollRequest,
          response: workerErrors({ 201: EnrollResponse }),
        },
      },
      handle<EnrollRequest>(async (req, reply) => {
        const session = newSecret('jxw_');
        try {
          const out = await withScope(
            opts.pool,
            { principalId: WORKER_GATEWAY_PRINCIPAL_ID },
            async (q) => {
              const r = await q.query<{
                o_worker_id: string;
                o_principal_id: string;
                o_organization_id: string;
                o_session_id: string;
                o_session_expires_at: Date;
                o_project_ids: string[];
                o_sandbox_tier: 'fake' | 'process' | 'container' | 'vm';
              }>('SELECT * FROM jinxed.worker_enroll($1, $2, $3, $4, $5)', [
                sha256(req.body.token),
                req.body.name,
                JSON.stringify(req.body.capabilities),
                sha256(session),
                sessionTtl,
              ]);
              const row = r.rows[0]!;
              // The organization comes from the redeemed token (DB output), so the enrollment is audited in its stream.
              await q.query("SELECT set_config('jinxed.org_id', $1, true)", [
                row.o_organization_id,
              ]);
              await appendAuditEvent(q, {
                stream: { kind: 'org', organizationId: row.o_organization_id },
                actorId: WORKER_GATEWAY_PRINCIPAL_ID,
                action: 'worker.enroll',
                resourceId: `worker:${row.o_worker_id}`,
                decision: 'SUCCEEDED',
                correlationId: req.id,
                payload: {
                  projectIds: row.o_project_ids,
                  sandboxTier: row.o_sandbox_tier,
                  name: req.body.name,
                },
              });
              return row;
            },
          );
          return reply.status(201).send({
            workerId: out.o_worker_id,
            organizationId: out.o_organization_id,
            projectIds: out.o_project_ids,
            sandboxTier: out.o_sandbox_tier,
            session: { token: session, expiresAt: out.o_session_expires_at.toISOString() },
          });
        } catch (err) {
          if ((err as { code?: string }).code === 'JX403') {
            deny(req, {
              action: 'worker.enroll',
              reasonCode: 'ENROLLMENT_REFUSED',
              resourceId: 'worker:enrollment',
            });
            throw new JinxedError('FORBIDDEN', 'enrollment refused');
          }
          throw err;
        }
      }),
    );

    app.post(
      '/session/rotate',
      {
        schema: {
          tags: ['worker-protocol'],
          security: [{ workerSession: [] }],
          summary:
            'Rotate the worker session secret (the presented session is revoked atomically).',
          response: workerErrors({
            200: Type.Object({
              session: Type.Object({ token: Type.String(), expiresAt: Type.String() }),
            }),
          }),
        },
      },
      async (req) => {
        const w = worker(req);
        const next = newSecret('jxw_');
        const r = await withScope(
          opts.pool,
          {
            principalId: w.principalId,
            organizationId: w.organizationId,
            workerSessionId: w.sessionId,
          },
          async (q) => {
            const x = await q.query<{ o_session_id: string; o_expires_at: Date }>(
              'SELECT * FROM jinxed.worker_session_rotate($1, $2)',
              [sha256(next), sessionTtl],
            );
            await appendAuditEvent(q, {
              stream: { kind: 'org', organizationId: w.organizationId },
              actorId: w.principalId,
              action: 'worker.session_rotate',
              resourceId: `worker:${w.workerId}`,
              decision: 'SUCCEEDED',
              correlationId: req.id,
            });
            return x.rows[0]!;
          },
        );
        return { session: { token: next, expiresAt: r.o_expires_at.toISOString() } };
      },
    );

    app.post(
      '/heartbeat',
      {
        schema: {
          tags: ['worker-protocol'],
          security: [{ workerSession: [] }],
          summary:
            'Worker liveness; answers the worker status (DRAINING = finish current work, take no new leases).',
          response: workerErrors({ 200: HeartbeatResponse }),
        },
      },
      async (req) => {
        const w = worker(req);
        const status = await withScope(
          opts.pool,
          {
            principalId: w.principalId,
            organizationId: w.organizationId,
            workerSessionId: w.sessionId,
          },
          async (q) =>
            (await q.query<{ s: 'ACTIVE' | 'DRAINING' }>('SELECT jinxed.worker_heartbeat() AS s'))
              .rows[0]!.s,
        );
        return { status, projectIds: w.projectIds };
      },
    );

    app.post<{ Body: AcquireRequest }>(
      '/leases',
      {
        schema: {
          tags: ['worker-protocol'],
          security: [{ workerSession: [] }],
          summary:
            'Acquire a lease on the next eligible task of one enrolled project (or any, in order). 204 = nothing to do.',
          body: AcquireRequest,
          response: workerErrors({ 200: AcquireResponse, 204: Type.Null() }),
        },
      },
      async (req, reply) => {
        const w = worker(req);
        if (w.status !== 'ACTIVE') return reply.status(204).send();
        const projects = req.body.projectId ? [req.body.projectId] : w.projectIds;
        for (const projectId of projects) {
          const got = await inWorkerProject(req, projectId, 'task.lease_acquire', async (s) => {
            const lease = await engine.acquire(s, { ttlSeconds: req.body.ttlSeconds });
            if (!lease) return null;
            const t = await requireTask(s, lease.taskId);
            return {
              lease: {
                projectId,
                taskId: lease.taskId,
                attemptId: lease.attemptId,
                fencingToken: lease.fencingToken,
                attemptNo: lease.attemptNo,
                expiresAt: lease.expiresAt,
                grantedActions: lease.grantedActions,
              },
              task: {
                title: t.title,
                kind: t.kind,
                goal: String((t.input as { goal?: unknown }).goal ?? ''),
                details:
                  typeof (t.input as { details?: unknown }).details === 'string'
                    ? (t.input as { details: string }).details
                    : null,
                acceptanceCriteria: t.acceptance_criteria,
                timeoutSeconds: t.timeout_seconds,
                deadlineAt: t.deadline_at.toISOString(),
                zone: t.zone,
              },
            };
          });
          if (got) return got;
        }
        return reply.status(204).send();
      },
    );

    app.post<{ Body: { lease: LeaseRefBody; ttlSeconds: number } }>(
      '/leases/heartbeat',
      {
        schema: {
          tags: ['worker-protocol'],
          security: [{ workerSession: [] }],
          summary:
            'Extend the lease (fencing-token CAS). 409 LEASE_STALE = cancelled/expired/re-assigned: stop the attempt now.',
          body: LeaseHeartbeatRequest,
          response: workerErrors({ 200: Type.Object({ expiresAt: Type.String() }) }),
        },
      },
      async (req) =>
        inLease(req, req.body.lease, 'task.lease_heartbeat', async (s, ref) => {
          await requireValidLease(req, s, ref, req.body.lease, 'task.lease_heartbeat');
          return engine.heartbeat(s, ref, req.body.ttlSeconds);
        }),
    );

    app.post<{ Body: { lease: LeaseRefBody } }>(
      '/leases/start',
      {
        schema: {
          tags: ['worker-protocol'],
          security: [{ workerSession: [] }],
          summary: 'ASSIGNED → RUNNING; reserves the attempt usage on the task budget.',
          body: LeaseOnlyRequest,
          response: workerErrors({ 200: Type.Object({ taskState: Type.String() }) }),
        },
      },
      async (req) =>
        inLease(req, req.body.lease, 'task.start', async (s, ref) => {
          await requireValidLease(req, s, ref, req.body.lease, 'task.start');
          const t = await engine.start(s, ref);
          await reserve(s, {
            budgetId: t.budget_id,
            amount: reservation,
            taskId: t.id,
            attemptId: ref.attemptId,
            idempotencyKey: `attempt:${ref.attemptId}`,
          });
          return { taskState: t.state };
        }),
    );

    app.post<{ Body: ArtifactSubmitBody }>(
      '/leases/artifacts',
      {
        bodyLimit: 2 * 1024 * 1024,
        schema: {
          tags: ['worker-protocol'],
          security: [{ workerSession: [] }],
          summary:
            'Submit an output artifact of the current attempt (validated, scanned; write grant bound to the attempt session).',
          body: ArtifactSubmitRequest,
          response: workerErrors({
            201: Type.Object({ ref: Type.String(), state: Type.String(), sha256: Type.String() }),
          }),
        },
      },
      async (req, reply) => {
        const gw = opts.artifacts;
        if (!gw)
          throw new JinxedError('DEPENDENCY_UNAVAILABLE', 'artifact storage is not configured');
        const b = Buffer.from(req.body.contentBase64, 'base64');
        if (b.toString('base64').replace(/=+$/, '') !== req.body.contentBase64.replace(/=+$/, '')) {
          throw new JinxedError('VALIDATION_ERROR', 'contentBase64 is not canonical base64');
        }
        const v = await inLease(req, req.body.lease, 'artifact.upload', async (s, ref) => {
          await requireValidLease(req, s, ref, req.body.lease, 'artifact.upload');
          return gw.upload(
            {
              q: s.q,
              organizationId: s.organizationId,
              projectId: s.projectId,
              principalId: s.actorId,
              correlationId: req.id,
            },
            {
              name: req.body.name,
              mimeType: req.body.mimeType,
              classification: 'internal',
              bytes: new Uint8Array(b),
              attempt: { taskId: ref.taskId, attemptId: ref.attemptId },
            },
          );
        });
        return reply.status(201).send({ ref: v.ref, state: v.state, sha256: v.sha256 });
      },
    );

    app.post<{ Body: { lease: LeaseRefBody; tool: string; input: unknown } }>(
      '/leases/tools',
      {
        schema: {
          tags: ['worker-protocol'],
          security: [{ workerSession: [] }],
          summary:
            'Mediated tool call (allowlist, schema, per-call authorization against the lease grants, egress policy, audit). Output is untrusted data.',
          body: ToolInvokeRequest,
          response: workerErrors({ 200: Type.Unknown() }),
        },
      },
      async (req) =>
        inLease(req, req.body.lease, 'tool.invoke', async (s, ref) => {
          const c = await requireValidLease(req, s, ref, req.body.lease, 'tool.invoke');
          const t = await requireTask(s, ref.taskId);
          if (t.state !== 'RUNNING')
            throw staleLease(req, req.body.lease, 'tool.invoke', 'TASK_NOT_RUNNING');
          const r = await tools(s, c.grantedActions).invoke({
            tool: req.body.tool,
            input: req.body.input,
            principalId: s.actorId,
            organizationId: s.organizationId,
            projectId: s.projectId,
            resourceId: `task:${ref.taskId}`,
          });
          return r;
        }),
    );

    app.post<{ Body: ReportBody }>(
      '/leases/report',
      {
        schema: {
          tags: ['worker-protocol'],
          security: [{ workerSession: [] }],
          summary:
            'Report the attempt result or failure with actual usage. A stale lease is QUARANTINED (never applied).',
          body: ReportRequest,
          response: workerErrors({ 200: ReportResponse }),
        },
      },
      async (req) => {
        const b = req.body;
        if (b.outcome === 'succeeded') {
          if (!b.output || !b.criteria)
            throw new JinxedError('VALIDATION_ERROR', 'output and criteria are required');
          if (Buffer.byteLength(JSON.stringify(b.output)) > MAX_REPORT_OUTPUT_BYTES) {
            throw new JinxedError('VALIDATION_ERROR', 'output summary too large');
          }
        } else if (!b.failureKind) {
          throw new JinxedError('VALIDATION_ERROR', 'failureKind is required');
        }
        return inLease(req, b.lease, 'task.report', async (s, ref) => {
          const c = await checkLease(s.q, s.organizationId, s.projectId, s.actorId, ref, {
            lock: true,
          });
          if (c.status === 'valid') {
            // Settle the attempt's usage BEFORE the task leaves RUNNING (the holder's rights end with it).
            const t = await requireTask(s, ref.taskId);
            const open = await s.q.query<{ id: string; tokens: string; cost_micros: string }>(
              `SELECT id, tokens, cost_micros FROM jinxed.budget_reservations
               WHERE organization_id = $1 AND project_id = $2 AND idempotency_key = $3 AND status = 'RESERVED'`,
              [s.organizationId, s.projectId, `attempt:${ref.attemptId}`],
            );
            const res = open.rows[0];
            if (res) {
              await commitUsage(
                s,
                {
                  id: res.id,
                  budgetId: t.budget_id,
                  tokens: Number(res.tokens),
                  costMicros: Number(res.cost_micros),
                },
                b.usage,
                { source: 'worker', taskId: t.id, attemptId: ref.attemptId },
              );
            }
          } else {
            deny(req, {
              action: 'task.report',
              reasonCode: c.reason ?? 'LEASE_INVALID',
              projectId: b.lease.projectId,
              resourceId: `task_attempt:${b.lease.attemptId}`,
            });
          }
          const out =
            b.outcome === 'succeeded'
              ? await engine.reportSuccess(s, ref, { output: b.output!, criteria: b.criteria! })
              : await engine.reportFailure(s, ref, b.failureKind!, b.detail ?? null);
          return out.status === 'applied'
            ? { status: 'applied' as const, taskState: out.task.state, reason: null }
            : { status: 'quarantined' as const, taskState: null, reason: out.reason };
        });
      },
    );
  };
}
