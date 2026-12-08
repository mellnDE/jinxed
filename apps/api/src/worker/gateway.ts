import { createHash, randomBytes, randomUUID } from 'node:crypto';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { Type } from '@sinclair/typebox';
import { JinxedError, type PolicyDecision } from '@jinxed/contracts';
import type { ArtifactGateway } from '@jinxed/artifact-gateway';
import { appendAuditEvent } from '@jinxed/audit';
import type { Logger } from '@jinxed/observability';
import { withScope } from '@jinxed/persistence';
import {
  acknowledgeMessage,
  checkLease,
  commitUsage,
  markDelivered,
  receiveMessages,
  requireTask,
  reserve,
  sendMessage,
  SYSTEM_PRINCIPAL_ID,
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
  ReportOutput,
  ReportRequest,
  ReportResponse,
  SESSION_TOKEN_RE,
  ToolGateway,
  ToolInvokeRequest,
  type ArtifactSubmitRequest as ArtifactSubmitBody,
  ArtifactReadRequest,
  ArtifactReadResponse,
  type ArtifactReadRequest as ArtifactReadBody,
  type LeaseRefBody,
  type ReportRequest as ReportBody,
  type TaskBrief,
  type ToolAuditRecord,
  type ToolManifest,
  WorkerMessageAckRequest,
  WorkerMessagePollRequest,
  WorkerMessagePollResponse,
  WorkerMessageSendRequest,
  WorkerMessageSendResponse,
  type WorkerMessageAckRequest as WorkerMessageAckBody,
  type WorkerMessagePollRequest as WorkerMessagePollBody,
  type WorkerMessageSendRequest as WorkerMessageSendBody,
} from '@jinxed/worker-runtime';
import type pg from 'pg';
import { ErrorBody } from '../v1/schemas';
import { UnauthGuard, type UnauthGuardOptions } from './unauth-guard';
import { gitLeaseRoutes } from './git-routes';
import { registerWorkerLlmProxy, type LlmProxyConfig } from './llm-proxy';
import type { ActionBroker } from '@jinxed/action-broker';
import type { GitLifecycleService } from '@jinxed/software-lifecycle';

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
  /** Per-IP limits for unauthenticated failures (sampled audit + aggregated counts + 429), see `UnauthGuard`. */
  unauthenticated?: UnauthGuardOptions;
  /** WP-10: the API's Action Broker (with the provider executors) and Git lifecycle; absent → git routes answer 503. */
  broker?: ActionBroker | null;
  git?: GitLifecycleService | null;
  /** M2.5: control-plane credential-injecting LLM proxy config (ADR-0026). */
  llmProxy?: LlmProxyConfig;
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

const REPORT_OUTPUT_KEYS = new Set(Object.keys(ReportOutput.properties));

export function workerGatewayPlugin(opts: WorkerGatewayOptions) {
  const engine = new TaskEngine({ logger: opts.logger });
  const sessionTtl = opts.sessionTtlSeconds ?? 12 * 3600;
  const reservation = opts.attemptReservation ?? { tokens: 1000, costMicros: 0 };
  const egress = new EgressPolicy((opts.fetchAllowlist ?? []).map((host) => ({ host })));

  const guard = new UnauthGuard(opts.unauthenticated);

  /** Writes the aggregated counts of suppressed unauthenticated failures (one audit event per IP window). */
  const flushAggregates = async (force = false) => {
    const aggs = guard.drain(Date.now(), force);
    if (aggs.length === 0) return;
    try {
      await withScope(opts.pool, { principalId: WORKER_GATEWAY_PRINCIPAL_ID }, async (q) => {
        for (const a of aggs) {
          await appendAuditEvent(q, {
            stream: { kind: 'principal' },
            actorId: WORKER_GATEWAY_PRINCIPAL_ID,
            action: 'worker.authenticate',
            resourceId: `worker:unauthenticated-source:${a.source}`,
            decision: 'DENY',
            reasonCodes: ['UNAUTHENTICATED_FAILURES_AGGREGATED'],
            correlationId: randomUUID(),
            payload: { ...a },
          });
        }
      });
      for (const a of aggs)
        opts.logger.warn('worker.unauthenticated_failures_aggregated', { ...a });
    } catch (err) {
      opts.logger.error('audit.worker_denial_aggregate_write_failed', {
        err,
        windows: aggs.length,
      });
    }
  };

  return async (app: FastifyInstance) => {
    app.addSchema(ErrorBody);
    app.decorateRequest('worker', null);
    app.decorateRequest('workerDenials', null);
    const flushTimer = setInterval(() => void flushAggregates(), guard.windowMs);
    flushTimer.unref();
    app.addHook('onClose', async () => {
      clearInterval(flushTimer);
      await flushAggregates(true);
    });

    const deny = (req: FastifyRequest, d: Denial) => {
      if (Array.isArray(req.workerDenials) && req.workerDenials.length < 20)
        req.workerDenials.push(d);
    };

    app.addHook('onRequest', async (req) => {
      req.workerDenials = [];
      // Review round 2 (MAJOR): the per-IP unauthenticated-failure block applies ONLY to requests without a valid
      // worker session, so an anonymous flooder behind the same NAT/proxy IP can never starve authenticated workers.
      // Requests without a well-formed session token (and enrollments) are refused before any database work; a
      // well-formed token costs one indexed hash lookup, and only an INVALID one is then refused/counted.
      const blocked = () => {
        if (guard.blocked(req.ip)) {
          throw new JinxedError('RATE_LIMITED', 'too many unauthenticated requests');
        }
      };
      const rawPath = req.url.split('?')[0] ?? '';
      if (rawPath === '/api/v1/worker/enroll' || rawPath.startsWith('/api/v1/worker/llm/proxy/')) {
        blocked();
        return;
      }
      const raw = req.headers.authorization;
      const m = typeof raw === 'string' ? /^Bearer (\S+)$/.exec(raw) : null;
      const token = m?.[1];
      if (!token || !SESSION_TOKEN_RE.test(token)) {
        blocked();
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
        blocked();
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
      let denials = req.workerDenials ?? [];
      req.workerDenials = [];
      if (denials.length === 0) return payload;
      const actor = req.worker?.principalId ?? WORKER_GATEWAY_PRINCIPAL_ID;
      if (!req.worker) {
        // Unauthenticated: sampled individual audit, the rest is aggregated per IP window (MINOR 10).
        denials = denials.filter((d) => guard.record(req.ip, d.reasonCode) === 'audit');
        if (denials.length === 0) return payload;
      }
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
        // Review round 1 (MAJOR 3): every lease-bound worker call is a write; none is served while the project's
        // kill switch is engaged (409 → the worker stops its sandbox). The DB refuses extension/output as well.
        const ks = await s.q.query<{ e: boolean }>(
          'SELECT jinxed.kill_switch_engaged($1, $2) AS e',
          [s.organizationId, s.projectId],
        );
        if (ks.rows[0]?.e !== false) throw staleLease(req, lease, action, 'KILL_SWITCH_ENGAGED');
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
      // 'update' for endpoints that write the task (heartbeat, start): a FOR SHARE check followed by the engine's
      // FOR UPDATE deadlocks against a concurrent request doing the same (review round 2 m5)
      lock: true | 'update' = true,
    ) => {
      const c = await checkLease(s.q, s.organizationId, s.projectId, s.actorId, ref, { lock });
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
                  // WP-06: the declared harness (equal to the token's grant, enforced by worker_enroll)
                  harness:
                    typeof req.body.capabilities.harness === 'string'
                      ? req.body.capabilities.harness.slice(0, 40)
                      : null,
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
            // WP-07: answers to the Primary's clarification questions (answered by humans; server-derived).
            const answers =
              t.orchestration_role === 'primary_orchestrator'
                ? (
                    await s.q.query<{ key: string; question: string; answer: string }>(
                      `SELECT qn.key, qn.text AS question, qn.answer FROM jinxed.orchestration_questions qn
                       JOIN jinxed.orchestration_plans pl ON pl.id = qn.plan_id
                       WHERE qn.organization_id = $1 AND qn.project_id = $2 AND qn.request_task_id = $3
                         AND qn.status = 'ANSWERED' AND pl.status = 'ANSWERED'
                       ORDER BY pl.round, qn.key LIMIT 5`,
                      [s.organizationId, s.projectId, t.id],
                    )
                  ).rows
                : [];
            const wRow = (
              await s.q.query<{
                auth_mode: string;
                execution_mode: string;
                capability_status: string;
                provider_connection_id: string | null;
              }>(
                `SELECT auth_mode, execution_mode, capability_status, provider_connection_id
                 FROM jinxed.workers WHERE id = $1`,
                [w.workerId],
              )
            ).rows[0];
            const allowOperatorAttested =
              (
                await s.q.query<{ allow_operator_attested: boolean }>(
                  `SELECT allow_operator_attested FROM jinxed.projects
                   WHERE organization_id = $1 AND id = $2`,
                  [s.organizationId, s.projectId],
                )
              ).rows[0]?.allow_operator_attested ?? false;
            const reviewRound = t.verification_run_id
              ? ((
                  await s.q.query<{ round: number }>(
                    `SELECT round FROM jinxed.verification_runs
                     WHERE organization_id = $1 AND project_id = $2 AND id = $3`,
                    [s.organizationId, s.projectId, t.verification_run_id],
                  )
                ).rows[0]?.round ?? null)
              : null;
            const reworkFeedback =
              t.zone === 'A_EXECUTION'
                ? ((
                    await s.q.query<{ fb: TaskBrief['reworkFeedback'] }>(
                      'SELECT jinxed.task_rework_feedback($1, $2, $3) AS fb',
                      [s.organizationId, s.projectId, t.id],
                    )
                  ).rows[0]?.fb ?? null)
                : null;
            const taskBrief: TaskBrief = {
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
              // WP-08: a verification attempt runs in its verification role (B/C/D); else the WP-07 role
              ...(t.verification_role
                ? { role: t.verification_role }
                : t.orchestration_role
                  ? { role: t.orchestration_role }
                  : {}),
              ...(answers.length > 0 ? { answers } : {}),
              // WP-06: sensitivity attributes for the worker's harness gate (server-derived)
              classification: t.classification,
              riskClass: t.risk_class,
              requestedCapabilities: t.requested_capabilities,
              // M2.5: verification context, provider routing metadata, and rework feedback
              verificationRole: t.verification_role,
              verificationSubjectId: t.verification_subject_id,
              reviewRound,
              reworkFeedback,
              providerConnectionId: wRow?.provider_connection_id ?? null,
              ...(wRow
                ? {
                    authMode: wRow.auth_mode,
                    executionMode: wRow.execution_mode,
                    capabilityStatus: wRow.capability_status,
                  }
                : {}),
              allowOperatorAttested,
            };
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
              task: taskBrief,
            };
          });
          if (got) {
            if (got.task.providerConnectionId) {
              const connRow = await withScope(
                opts.pool,
                {
                  principalId: WORKER_GATEWAY_PRINCIPAL_ID,
                  organizationId: w.organizationId,
                  projectIds: [projectId],
                },
                async (gq) =>
                  (
                    await gq.query<{
                      o_default_model: string | null;
                      o_conn_allowed_models: string[] | null;
                      o_grant_allowed_models: string[] | null;
                    }>(
                      `SELECT o_default_model, o_conn_allowed_models, o_grant_allowed_models
                       FROM jinxed.worker_provider_connection_get($1, $2, $3)`,
                      [w.organizationId, projectId, got.task.providerConnectionId],
                    )
                  ).rows[0],
              );
              if (connRow) {
                const cm = connRow.o_conn_allowed_models ?? [];
                const gm = connRow.o_grant_allowed_models ?? [];
                let resolved: string[] = [];
                if (cm.length > 0 && gm.length > 0) {
                  const gSet = new Set(gm);
                  resolved = cm.filter((m) => gSet.has(m));
                } else {
                  resolved = gm.length > 0 ? gm : cm;
                }
                if (resolved.length === 0 && connRow.o_default_model) {
                  resolved = [connRow.o_default_model];
                }
                if (resolved.length > 0) got.task.allowedModels = resolved;
              }
            }
            return got;
          }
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
          await requireValidLease(req, s, ref, req.body.lease, 'task.lease_heartbeat', 'update');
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
          await requireValidLease(req, s, ref, req.body.lease, 'task.start', 'update');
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

    app.post<{ Body: WorkerMessageSendBody }>(
      '/messages/send',
      {
        schema: {
          tags: ['worker-protocol'],
          security: [{ workerSession: [] }],
          summary:
            'M2.5: send an inter-agent message within the leased project (never Zone B blind).',
          body: WorkerMessageSendRequest,
          response: workerErrors({ 201: WorkerMessageSendResponse }),
        },
      },
      async (req, reply) => {
        const scopeIds = await inLease(req, req.body.lease, 'message.send', async (s, ref) => {
          await requireValidLease(req, s, ref, req.body.lease, 'message.send');
          const sender = await requireTask(s, ref.taskId);
          if (sender.zone === 'B_BLIND') {
            deny(req, {
              action: 'message.send',
              reasonCode: 'ZONE_BLIND_DENIED',
              projectId: s.projectId,
              resourceId: `task:${ref.taskId}`,
            });
            throw new JinxedError('FORBIDDEN', 'blind zone messaging is forbidden', {
              reason: 'ZONE_BLIND_DENIED',
            });
          }
          return { orgId: s.organizationId, projectId: s.projectId };
        });
        const rawRecipientId =
          typeof req.body.message.recipientId === 'string' ? req.body.message.recipientId : '';
        const match = /^task:([0-9a-f-]{36})$/.exec(rawRecipientId);
        if (match) {
          const recipientZone = await withScope(
            opts.pool,
            {
              principalId: SYSTEM_PRINCIPAL_ID,
              organizationId: scopeIds.orgId,
              projectIds: [scopeIds.projectId],
            },
            async (sq) =>
              (
                await sq.query<{ zone: string }>(
                  `SELECT zone FROM jinxed.tasks
                   WHERE organization_id = $1 AND project_id = $2 AND id = $3`,
                  [scopeIds.orgId, scopeIds.projectId, match[1]!],
                )
              ).rows[0]?.zone ?? null,
          );
          if (recipientZone === 'B_BLIND') {
            deny(req, {
              action: 'message.send',
              reasonCode: 'ZONE_BLIND_DENIED',
              projectId: req.body.lease.projectId,
              resourceId: `task:${match[1]!}`,
            });
            throw new JinxedError('FORBIDDEN', 'blind zone messaging is forbidden', {
              reason: 'ZONE_BLIND_DENIED',
            });
          }
        }
        const sent = await inLease(req, req.body.lease, 'message.send', async (s, ref) => {
          await requireValidLease(req, s, ref, req.body.lease, 'message.send');
          return sendMessage(
            s,
            ref,
            req.body.message as unknown as Parameters<typeof sendMessage>[2],
          );
        });
        return reply.status(201).send(sent);
      },
    );

    app.post<{ Body: WorkerMessagePollBody }>(
      '/messages/poll',
      {
        schema: {
          tags: ['worker-protocol'],
          security: [{ workerSession: [] }],
          summary:
            'M2.5: deliver and poll messages addressed to the leased task (never Zone B blind).',
          body: WorkerMessagePollRequest,
          response: workerErrors({ 200: WorkerMessagePollResponse }),
        },
      },
      async (req) => {
        const scopeIds = await inLease(req, req.body.lease, 'message.poll', async (s, ref) => {
          await requireValidLease(req, s, ref, req.body.lease, 'message.poll');
          const t = await requireTask(s, ref.taskId);
          if (t.zone === 'B_BLIND') {
            deny(req, {
              action: 'message.poll',
              reasonCode: 'ZONE_BLIND_DENIED',
              projectId: s.projectId,
              resourceId: `task:${ref.taskId}`,
            });
            throw new JinxedError('FORBIDDEN', 'blind zone messaging is forbidden', {
              reason: 'ZONE_BLIND_DENIED',
            });
          }
          return { orgId: s.organizationId, projectId: s.projectId, taskId: ref.taskId };
        });
        await withScope(
          opts.pool,
          {
            principalId: SYSTEM_PRINCIPAL_ID,
            organizationId: scopeIds.orgId,
            projectIds: [scopeIds.projectId],
          },
          async (sq) => {
            const sysScope: EngineScope = {
              q: sq,
              organizationId: scopeIds.orgId,
              projectId: scopeIds.projectId,
              actorId: SYSTEM_PRINCIPAL_ID,
            };
            const queued = await sq.query<{ id: string }>(
              `SELECT id FROM jinxed.agent_messages
               WHERE organization_id = $1 AND project_id = $2 AND recipient_task_id = $3
                 AND delivery_status = 'QUEUED' AND expires_at > now()
               ORDER BY created_at, id LIMIT 100`,
              [scopeIds.orgId, scopeIds.projectId, scopeIds.taskId],
            );
            for (const row of queued.rows) {
              await markDelivered(sysScope, row.id);
            }
          },
        );
        const messages = await inLease(req, req.body.lease, 'message.poll', async (s, ref) => {
          await requireValidLease(req, s, ref, req.body.lease, 'message.poll');
          return receiveMessages(s, ref);
        });
        return { messages: messages as unknown as Record<string, unknown>[] };
      },
    );

    app.post<{ Body: WorkerMessageAckBody }>(
      '/messages/ack',
      {
        schema: {
          tags: ['worker-protocol'],
          security: [{ workerSession: [] }],
          summary: 'M2.5: acknowledge a delivered inter-agent message (never Zone B blind).',
          body: WorkerMessageAckRequest,
          response: workerErrors({
            200: Type.Object({ acknowledged: Type.Boolean() }, { additionalProperties: false }),
          }),
        },
      },
      async (req) => {
        await inLease(req, req.body.lease, 'message.ack', async (s, ref) => {
          await requireValidLease(req, s, ref, req.body.lease, 'message.ack', 'update');
          const t = await requireTask(s, ref.taskId);
          if (t.zone === 'B_BLIND') {
            deny(req, {
              action: 'message.ack',
              reasonCode: 'ZONE_BLIND_DENIED',
              projectId: s.projectId,
              resourceId: `task:${ref.taskId}`,
            });
            throw new JinxedError('FORBIDDEN', 'blind zone messaging is forbidden', {
              reason: 'ZONE_BLIND_DENIED',
            });
          }
          await acknowledgeMessage(s, ref, req.body.messageId);
        });
        return { acknowledged: true };
      },
    );

    app.post<{ Body: ArtifactReadBody }>(
      '/leases/artifacts/read',
      {
        schema: {
          tags: ['worker-protocol'],
          security: [{ workerSession: [] }],
          summary:
            "WP-08: read ONE candidate artifact of the attempt's verification run — zone C/D attempts after the blind lock only. Anything else (zone A/B, before the lock, foreign or guessed refs) is an identical 404.",
          body: ArtifactReadRequest,
          response: workerErrors({ 200: ArtifactReadResponse }),
        },
      },
      async (req) => {
        const gw = opts.artifacts;
        if (!gw)
          throw new JinxedError('DEPENDENCY_UNAVAILABLE', 'artifact storage is not configured');
        const versionId = req.body.ref.slice('artifact:'.length);
        return inLease(req, req.body.lease, 'artifact.read', async (s, ref) => {
          await requireValidLease(req, s, ref, req.body.lease, 'artifact.read');
          const r = await s.q.query<{
            o_version_id: string;
            o_name: string;
            o_sha256: string;
            o_object_key: string;
            o_mime_type: string;
          }>('SELECT * FROM jinxed.zone_candidate_artifact($1, $2, $3, $4)', [
            s.organizationId,
            s.projectId,
            ref.attemptId,
            versionId,
          ]);
          const row = r.rows[0];
          const bytes = row ? await gw.readVerifiedObject(row.o_object_key, row.o_sha256) : null;
          if (!row || !bytes) {
            // zone A/B, before the lock, a guessed / foreign ref or tampered bytes: one answer, audited denial
            deny(req, {
              action: 'artifact.read',
              reasonCode: row ? 'ARTIFACT_INTEGRITY_FAILURE' : 'ZONE_ACCESS_DENIED',
              projectId: req.body.lease.projectId,
              resourceId: `task_attempt:${req.body.lease.attemptId}`,
            });
            throw new JinxedError('NOT_FOUND', 'not found');
          }
          // access history (contamination checks read it): who read which execution output
          await appendAuditEvent(s.q, {
            stream: { kind: 'project', organizationId: s.organizationId, projectId: s.projectId },
            actorId: s.actorId,
            action: 'artifact.read',
            resourceId: `artifact_version:${row.o_version_id}`,
            decision: 'SUCCEEDED',
            reasonCodes: [],
            correlationId: req.id,
            payloadDigest: row.o_sha256,
          });
          return {
            ref: req.body.ref,
            name: row.o_name,
            mimeType: row.o_mime_type,
            sha256: row.o_sha256,
            contentBase64: Buffer.from(bytes).toString('base64'),
          };
        });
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

    gitLeaseRoutes(
      app,
      { broker: opts.broker ?? null, git: opts.git ?? null },
      {
        inLease,
        requireValidLease,
        staleLease,
        deny,
        workerErrors: workerErrors as never,
      },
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
        // Review round 1 (MAJOR 2): reserved / unknown keys in the worker's output claims (`trust`, `provenance`,
        // `usage`, …) are REJECTED (audited), not silently stripped by schema coercion.
        preValidation: async (req) => {
          const body = req.body as {
            output?: unknown;
            lease?: { attemptId?: unknown; projectId?: unknown };
          };
          const out = body?.output;
          if (!out || typeof out !== 'object' || Array.isArray(out)) return;
          const extra = Object.keys(out).filter((k) => !REPORT_OUTPUT_KEYS.has(k));
          if (extra.length === 0) return;
          const uuid = (v: unknown) =>
            typeof v === 'string' && /^[0-9a-f-]{36}$/.test(v) ? v : undefined;
          const projectId = uuid(body.lease?.projectId);
          deny(req, {
            action: 'task.report',
            reasonCode: 'REPORT_RESERVED_KEY',
            ...(projectId ? { projectId } : {}),
            resourceId: `task_attempt:${uuid(body.lease?.attemptId) ?? 'unknown'}`,
          });
          throw new JinxedError(
            'VALIDATION_ERROR',
            'output may only contain summary, artifacts, rejectedOutputs and proposal',
          );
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
          const w = worker(req);
          // the report writes the task (engine reportSuccess/reportFailure lock it FOR UPDATE): take the write lock
          // here already — a FOR SHARE check would deadlock against a concurrent lease write (review round 3, m-a)
          const c = await checkLease(s.q, s.organizationId, s.projectId, s.actorId, ref, {
            lock: 'update',
          });
          // Review round 1 (MAJOR 2): the stored result is BUILT HERE. The worker's claims are kept as untrusted
          // data; trust and provenance come from the server-side worker record; artifact refs must be outputs
          // registered by THIS attempt (write grant bound to the attempt session).
          const claimed = b.output?.artifacts ?? [];
          if (claimed.length > 0) {
            const ids = claimed.map((r) => r.slice('artifact:'.length));
            const own = await s.q.query<{ ids: string[] }>(
              'SELECT jinxed.attempt_output_artifacts($1, $2, $3, $4::uuid[])::text[] AS ids',
              [s.organizationId, s.projectId, ref.attemptId, ids],
            );
            const mine = new Set(own.rows[0]?.ids ?? []);
            if (ids.some((id) => !mine.has(id))) {
              deny(req, {
                action: 'task.report',
                reasonCode: 'ARTIFACT_REF_NOT_OF_ATTEMPT',
                projectId: b.lease.projectId,
                resourceId: `task_attempt:${b.lease.attemptId}`,
              });
              throw new JinxedError(
                'VALIDATION_ERROR',
                'output artifacts must be outputs of this attempt',
              );
            }
          }
          const rec = await s.q.query<{ harness: string; model_family: string | null }>(
            'SELECT harness, model_family FROM jinxed.workers WHERE organization_id = $1 AND id = $2',
            [s.organizationId, w.workerId],
          );
          if (b.output?.proposal !== undefined) {
            // WP-07: a structured proposal/verdict is accepted on orchestration attempts only.
            const t = await requireTask(s, ref.taskId);
            if (
              t.orchestration_role !== 'primary_orchestrator' &&
              t.orchestration_role !== 'co_orchestrator' &&
              t.verification_role === null
            ) {
              deny(req, {
                action: 'task.report',
                reasonCode: 'PROPOSAL_NOT_ORCHESTRATION_TASK',
                projectId: b.lease.projectId,
                resourceId: `task_attempt:${b.lease.attemptId}`,
              });
              throw new JinxedError(
                'VALIDATION_ERROR',
                'proposal is only accepted on orchestration tasks',
              );
            }
          }
          const harness = rec.rows[0]?.harness;
          if (!harness) throw new JinxedError('FORBIDDEN', 'worker record unavailable');
          let charged: 'reservation' | 'reported' = 'reservation';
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
              // Usage floor (ADR-0020 "Worker-reported usage"): self-reported usage is not metered by the platform,
              // so it never settles BELOW the attempt reservation. Only a report above it is charged as reported
              // (overrun handling as for any usage); otherwise the reservation is charged in full (usage unknown).
              const r = { tokens: Number(res.tokens), costMicros: Number(res.cost_micros) };
              const above =
                b.usage !== null &&
                (b.usage.tokens > r.tokens || b.usage.costMicros > r.costMicros);
              if (above) charged = 'reported';
              await commitUsage(
                s,
                { id: res.id, budgetId: t.budget_id, ...r },
                above
                  ? {
                      tokens: Math.max(b.usage!.tokens, r.tokens),
                      costMicros: Math.max(b.usage!.costMicros, r.costMicros),
                    }
                  : null,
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
          const output = {
            summary: b.output?.summary ?? '',
            artifacts: claimed,
            rejectedOutputs: b.output?.rejectedOutputs ?? [],
            ...(b.output?.proposal !== undefined ? { proposal: b.output.proposal } : {}),
            trust: 'untrusted',
            provenance: {
              source: 'worker-gateway',
              workerId: w.workerId,
              attemptId: ref.attemptId,
              harness,
              fake: harness === 'fake',
              // WP-08: operator-granted model family (fake grants are `fake:`-prefixed; null = unknown)
              modelFamily: rec.rows[0]?.model_family ?? null,
            },
            usage: {
              reported: b.usage,
              charged,
              rule: 'worker-usage-floor-v1',
            },
          };
          const out =
            b.outcome === 'succeeded'
              ? await engine.reportSuccess(s, ref, { output, criteria: b.criteria! })
              : await engine.reportFailure(s, ref, b.failureKind!, b.detail ?? null);
          return out.status === 'applied'
            ? { status: 'applied' as const, taskState: out.task.state, reason: null }
            : { status: 'quarantined' as const, taskState: null, reason: out.reason };
        });
      },
    );

    if (opts.llmProxy) {
      registerWorkerLlmProxy(app, {
        pool: opts.pool,
        logger: opts.logger,
        cfg: opts.llmProxy,
        assertActiveLeaseAndFetchConn: async (req, lease, action, connectionId) => {
          const w = worker(req);
          const verified = await inLease(req, lease, action, async (s, ref) => {
            await requireValidLease(req, s, ref, lease, action, true);
            return { organizationId: s.organizationId, projectId: s.projectId };
          });
          const conn = await withScope(
            opts.pool,
            {
              principalId: WORKER_GATEWAY_PRINCIPAL_ID,
              organizationId: verified.organizationId,
              projectIds: [verified.projectId],
            },
            async (q) => {
              const r = await q.query<Record<string, unknown>>(
                'SELECT * FROM jinxed.worker_provider_connection_get($1, $2, $3)',
                [verified.organizationId, verified.projectId, connectionId],
              );
              return r.rows[0] ?? null;
            },
          );
          return {
            organizationId: verified.organizationId,
            projectId: verified.projectId,
            workerId: w.workerId,
            principalId: w.principalId,
            conn: conn as never,
          };
        },
      });
    }
  };
}
