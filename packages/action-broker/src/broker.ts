import {
  JinxedError,
  type ActionRequest,
  type Classification,
  type PolicyDecision,
  type RiskClass,
} from '@jinxed/contracts';
import { appendAuditEvent, canonicalJson, payloadDigest } from '@jinxed/audit';
import type { Queryable } from '@jinxed/persistence';
import {
  evaluate,
  policyRevision,
  type Evaluation,
  type PolicyContext,
  type PrincipalKind,
  type ProjectRoleName,
} from '@jinxed/policy-engine';
import type { SecretBroker } from '@jinxed/secret-broker';
import { budgetState, checkLease, type LeaseRef } from '@jinxed/task-engine';
import { checkInjectedExecutors, executorFor, isExecutorRefusal, type Executor } from './executors';
import { loadProjectPolicyState, type ProjectPolicyState } from './policy-context';

/**
 * Action Broker (spec §8.1/§8.3/§14, ADR-0003): the single path from "an actor wants X" to a side effect.
 *
 * submit() runs inside ONE scoped transaction (RLS applies):
 *   1. serialize on (project, idempotency key); an already executed key returns the RECORDED result (no new side
 *      effect) — a different action/resource/payload under the same key is a CONFLICT;
 *   2. load policy state from the DB and evaluate (§8.3 check path, DENY > REQUIRE_APPROVAL > ALLOW);
 *   3. REQUIRE_APPROVAL without approval → create an approval bound to payload hash, resource+version, policy
 *      revision, principal, project and expiry; with `approvalId` → consume it single-use (DB re-checks binding);
 *   4. RIGHT BEFORE EXECUTION: take the project's kill-switch lock (shared), reload state and re-evaluate; the
 *      decision must still not be DENY and the policy revision must be unchanged;
 *   5. run the (internal/fake) executor and record the execution under UNIQUE (project, idempotency_key).
 * Every decision is written to the hash-chained audit stream of the project.
 */
export interface BrokerPrincipal {
  id: string;
  kind: PrincipalKind;
  projectRoles: readonly ProjectRoleName[];
}

export interface SubmitInput {
  action: string;
  resourceId: string;
  resourceVersion?: string | undefined;
  payload: Record<string, unknown>;
  riskClass?: RiskClass | undefined;
  classification?: Classification | undefined;
  idempotencyKey: string;
  taskId?: string | null | undefined;
  approvalId?: string | null | undefined;
  approvalTtlSeconds?: number | undefined;
  /**
   * WP-09 review round 1 (M1): store the canonical payload on a requested approval so the approver sees WHAT they
   * approve. Only for payloads that carry no secrets (governance changes); never for agent-supplied payloads.
   */
  previewPayload?: boolean | undefined;
  /**
   * WP-09 review round 2 (m4): the key is the CLIENT's Idempotency-Key (default). A key that already carried a request
   * for a different action/resource/version/payload is refused (CONFLICT IDEMPOTENCY_KEY_REUSED) even before any
   * execution exists — never a second request under the same key. false only for a server-derived key (autonomy:
   * one key per target revision), where a different proposal is bound and refused by its approval instead.
   */
  clientKey?: boolean | undefined;
}

export interface ApprovalView {
  id: string;
  action: string;
  resourceId: string;
  resourceVersion: string | null;
  payloadHash: string;
  policyRevision: string;
  riskClass: string;
  obligations: string[];
  reasonCodes: string[];
  requestedBy: string;
  status: 'requested' | 'approved' | 'denied' | 'expired' | 'revoked' | 'consumed';
  expiresAt: string;
  decidedBy: string | null;
  decidedAt: string | null;
  version: number;
  createdAt: string;
  /** Canonical payload the approval is bound to; only set when it re-hashes to `payloadHash` (M1). */
  payloadPreview: Record<string, unknown> | null;
}

export interface ExecutionView {
  id: string;
  action: string;
  resourceId: string;
  idempotencyKey: string;
  executor: string;
  status: 'SUCCEEDED' | 'FAILED';
  result: Record<string, unknown>;
  approvalId: string | null;
  policyRevision: string;
  createdAt: string;
}

export type SubmitOutcome =
  | { status: 'executed'; replayed: boolean; decision: PolicyDecision; execution: ExecutionView }
  | { status: 'approval_required'; decision: PolicyDecision; approval: ApprovalView }
  | { status: 'denied'; decision: PolicyDecision };

export interface BrokerDeps {
  secrets: SecretBroker;
  now?: () => Date;
  /** WP-10: provider executors for git./issue./pr./review./release. actions (never overrides a built-in). */
  executors?: Readonly<Record<string, Executor>>;
}

export interface BrokerCall {
  q: Queryable;
  organizationId: string;
  projectId: string;
  principal: BrokerPrincipal;
  correlationId?: string | null;
  /**
   * WP-04: the lease the caller holds for `taskId` (server-derived from the authenticated worker session, never from a
   * request body). Task-bound actions need a VALID lease of this principal; agent capabilities come only from it.
   */
  lease?: LeaseRef | null;
}

/** Budget/lease facts for the BUDGET_LEASE stage (ADR-0016), loaded from the task engine; fail closed. */
export interface RuntimeState {
  budget: PolicyContext['budget'];
  lease: PolicyContext['lease'];
  /** Capabilities granted with a valid lease (agent principals have no others). */
  capabilities: readonly string[];
}

export const UNAVAILABLE_RUNTIME: RuntimeState = Object.freeze({
  budget: 'unavailable',
  lease: 'unavailable',
  capabilities: [],
});

/**
 * Loads the runtime state for one evaluation inside the caller's transaction. The task row is locked FOR SHARE while
 * the lease is checked, so a concurrent cancel/expiry (FOR UPDATE + epoch bump) cannot slip between the re-check and
 * the execution. Any error → `unavailable` (the engine then denies).
 */
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export async function loadRuntimeState(
  call: BrokerCall,
  taskId: string | null,
): Promise<RuntimeState> {
  if (taskId !== null && !UUID_RE.test(taskId)) return UNAVAILABLE_RUNTIME;
  // Savepoint: a failing lookup must not abort the caller's transaction (it only makes the state unavailable).
  await call.q.query('SAVEPOINT jx_runtime');
  try {
    const out = await loadRuntimeStateUnsafe(call, taskId);
    await call.q.query('RELEASE SAVEPOINT jx_runtime');
    return out;
  } catch {
    await call.q.query('ROLLBACK TO SAVEPOINT jx_runtime');
    return UNAVAILABLE_RUNTIME;
  }
}

async function loadRuntimeStateUnsafe(
  call: BrokerCall,
  taskId: string | null,
): Promise<RuntimeState> {
  const budget = await budgetState(call.q, call.organizationId, call.projectId, taskId);
  if (taskId === null || !call.lease || call.lease.taskId !== taskId) {
    return { budget, lease: 'missing', capabilities: [] };
  }
  const lease = await checkLease(
    call.q,
    call.organizationId,
    call.projectId,
    call.principal.id,
    call.lease,
    { lock: true },
  );
  return {
    budget,
    lease: lease.status,
    capabilities: lease.status === 'valid' ? lease.grantedActions : [],
  };
}

export const DEFAULT_APPROVAL_TTL_SECONDS = 3600;
export const MAX_APPROVAL_TTL_SECONDS = 86_400;
const IDEMPOTENCY_KEY_RE = /^[A-Za-z0-9._:-]{8,200}$/;

interface ApprovalRow {
  id: string;
  action: string;
  resource_id: string;
  resource_version: string | null;
  payload_hash: string;
  policy_revision: string;
  risk_class: string;
  obligations: string[];
  reason_codes: string[];
  requested_by: string;
  status: ApprovalView['status'];
  expires_at: Date;
  decided_by: string | null;
  decided_at: Date | null;
  version: number;
  created_at: Date;
  payload_preview: Record<string, unknown> | null;
}

export const APPROVAL_COLUMNS = `id, action, resource_id, resource_version, payload_hash, policy_revision, risk_class,
  obligations, reason_codes, requested_by, status, expires_at, decided_by, decided_at, version, created_at,
  payload_preview`;

/**
 * Largest canonical payload stored as an approval preview. The column bound (migration 0030) is twice this, which
 * covers the jsonb encoding overhead. A governance payload above it is refused (never approved on the hash alone).
 */
export const MAX_PREVIEW_BYTES = 65_536;

export function toApprovalView(r: ApprovalRow, now: Date): ApprovalView {
  // `expired` is derived: an undecided/approved approval past expires_at is reported (and treated) as expired.
  const expired = (r.status === 'requested' || r.status === 'approved') && r.expires_at <= now;
  return {
    id: r.id,
    action: r.action,
    resourceId: r.resource_id,
    resourceVersion: r.resource_version,
    payloadHash: r.payload_hash,
    policyRevision: r.policy_revision,
    riskClass: r.risk_class,
    obligations: [...r.obligations],
    reasonCodes: [...r.reason_codes],
    requestedBy: r.requested_by,
    status: expired ? 'expired' : r.status,
    expiresAt: r.expires_at.toISOString(),
    decidedBy: r.decided_by,
    decidedAt: r.decided_at ? r.decided_at.toISOString() : null,
    version: r.version,
    createdAt: r.created_at.toISOString(),
    // Never trust a stored preview blindly: it is shown only if it is exactly the bound payload.
    payloadPreview:
      r.payload_preview && payloadDigest(r.payload_preview) === r.payload_hash
        ? r.payload_preview
        : null,
  };
}

interface ExecutionRow {
  id: string;
  action: string;
  resource_id: string;
  payload_hash: string;
  idempotency_key: string;
  executor: string;
  executed_by: string;
  status: 'SUCCEEDED' | 'FAILED';
  result: Record<string, unknown>;
  approval_id: string | null;
  policy_revision: string;
  created_at: Date;
  /** Only present when loaded for the idempotency check (from the originating action request). */
  resource_version?: string | null;
}

const toExecutionView = (r: ExecutionRow): ExecutionView => ({
  id: r.id,
  action: r.action,
  resourceId: r.resource_id,
  idempotencyKey: r.idempotency_key,
  executor: r.executor,
  status: r.status,
  result: r.result,
  approvalId: r.approval_id,
  policyRevision: r.policy_revision,
  createdAt: r.created_at.toISOString(),
});

export function buildPolicyContext(
  call: Pick<BrokerCall, 'organizationId' | 'projectId' | 'principal'>,
  state: ProjectPolicyState | null,
  now: Date,
  runtime: RuntimeState = UNAVAILABLE_RUNTIME,
): PolicyContext {
  return {
    principal: {
      id: call.principal.id,
      kind: call.principal.kind,
      authenticated: true,
      projectRoles: call.principal.projectRoles,
      // Agents act only through a valid lease; its grants are their only capabilities (WP-04).
      capabilities: call.principal.kind === 'human' ? [] : runtime.capabilities,
    },
    scope: { organizationId: call.organizationId, projectId: call.projectId },
    project: { lifecycle: state?.lifecycle ?? 'UNKNOWN' },
    autonomy: state?.autonomy ?? null,
    bindings: state?.bindings ?? null,
    killSwitch: state?.killSwitch ?? null,
    // WP-04: real budget state of the task (or project root) budget and the presented lease (fail closed).
    budget: runtime.budget,
    lease: runtime.lease,
    now,
  };
}

export function toActionRequest(call: BrokerCall, input: SubmitInput): ActionRequest {
  return {
    principalId: call.principal.id,
    organizationId: call.organizationId,
    projectId: call.projectId,
    taskId: input.taskId ?? null,
    attemptId:
      call.lease && input.taskId && call.lease.taskId === input.taskId
        ? call.lease.attemptId
        : null,
    action: input.action,
    resourceId: input.resourceId,
    ...(input.resourceVersion !== undefined ? { resourceVersion: input.resourceVersion } : {}),
    payloadHash: payloadDigest(input.payload),
    riskClass: input.riskClass ?? 'low',
    classification: input.classification ?? 'internal',
    idempotencyKey: input.idempotencyKey,
  };
}

/** The preview stored with a governance approval: the exact payload (size checked on submit). */
function previewOf(input: SubmitInput): Record<string, unknown> | null {
  return input.previewPayload ? input.payload : null;
}

/** Pure evaluation against the persisted state (used by submit and by the simulate endpoint). */
export async function evaluateAgainstDb(
  call: BrokerCall,
  req: ActionRequest,
  now: Date,
): Promise<{ evaluation: Evaluation; state: ProjectPolicyState | null }> {
  let state: ProjectPolicyState | null;
  try {
    state = await loadProjectPolicyState(call.q, call.organizationId, call.projectId);
  } catch {
    state = null;
  }
  const runtime = await loadRuntimeState(call, req.taskId);
  return { evaluation: evaluate(req, buildPolicyContext(call, state, now, runtime)), state };
}

/** Serializes submit/re-check against kill-switch changes of the same project. */
export async function lockKillSwitch(
  q: Queryable,
  projectId: string,
  mode: 'shared' | 'exclusive',
): Promise<void> {
  await q.query(
    mode === 'shared'
      ? 'SELECT pg_advisory_xact_lock_shared(hashtextextended($1, 0))'
      : 'SELECT pg_advisory_xact_lock(hashtextextended($1, 0))',
    [`killswitch:${projectId}`],
  );
}

export class ActionBroker {
  readonly #now: () => Date;
  readonly #injected: Readonly<Record<string, Executor>>;
  constructor(private readonly deps: BrokerDeps) {
    this.#now = deps.now ?? (() => new Date());
    this.#injected = checkInjectedExecutors(deps.executors ?? {});
  }

  async submit(call: BrokerCall, input: SubmitInput): Promise<SubmitOutcome> {
    if (!IDEMPOTENCY_KEY_RE.test(input.idempotencyKey)) {
      throw new JinxedError('VALIDATION_ERROR', 'invalid idempotency key');
    }
    const ttl = input.approvalTtlSeconds ?? DEFAULT_APPROVAL_TTL_SECONDS;
    if (!Number.isInteger(ttl) || ttl < 1 || ttl > MAX_APPROVAL_TTL_SECONDS) {
      throw new JinxedError('VALIDATION_ERROR', 'approvalTtlSeconds out of range');
    }
    const { q, organizationId, projectId, principal } = call;
    const req = toActionRequest(call, input);

    // 1. Idempotency: one execution per (project, key); concurrent submits with the same key serialize here.
    await q.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [
      `action:${organizationId}:${projectId}:${input.idempotencyKey}`,
    ]);
    const prev = await this.#execution(q, organizationId, projectId, input.idempotencyKey);
    if (!prev) await this.#assertKeyBinding(q, organizationId, projectId, input, req, principal.id);
    if (prev) {
      if (
        prev.action !== req.action ||
        prev.resource_id !== req.resourceId ||
        prev.payload_hash !== req.payloadHash ||
        (prev.resource_version ?? null) !== (req.resourceVersion ?? null) ||
        prev.executed_by !== principal.id
      ) {
        throw new JinxedError(
          'CONFLICT',
          'idempotency key was already used for a different action',
          {
            reason: 'IDEMPOTENCY_KEY_REUSED',
          },
        );
      }
      const decision: PolicyDecision = {
        effect: 'ALLOW',
        policyRevision: prev.policy_revision,
        reasonCodes: ['IDEMPOTENT_REPLAY'],
        obligations: [],
      };
      return { status: 'executed', replayed: true, decision, execution: toExecutionView(prev) };
    }

    // 2. Evaluate.
    const now = this.#now();
    const first = (await evaluateAgainstDb(call, req, now)).evaluation;
    const requestId = await this.#recordRequest(call, req, first);
    if (first.decision.effect === 'DENY') {
      await this.#audit(
        call,
        req,
        'DENY',
        first.decision.reasonCodes,
        first.decision.policyRevision,
      );
      return { status: 'denied', decision: first.decision };
    }

    // 3. Approval.
    let approvalId: string | null = null;
    if (first.decision.effect === 'REQUIRE_APPROVAL') {
      if (!input.approvalId) {
        const approval = await this.#requestApproval(call, req, first, requestId, ttl, now);
        return { status: 'approval_required', decision: first.decision, approval };
      }
      const r = await consumeApproval(q, organizationId, projectId, input.approvalId, req, {
        policyRevision: first.decision.policyRevision,
        effectiveRisk: first.effectiveRisk ?? 'critical',
        obligations: first.decision.obligations,
      });
      if (r !== 'OK') {
        const decision = deny(first.decision.policyRevision, r);
        await this.#audit(call, req, 'DENY', decision.reasonCodes, decision.policyRevision);
        return { status: 'denied', decision };
      }
      approvalId = input.approvalId;
    }

    // 4. Re-check right before execution, serialized against kill-switch changes.
    await lockKillSwitch(q, projectId, 'shared');
    const second = (await evaluateAgainstDb(call, req, this.#now())).evaluation;
    if (
      second.decision.effect === 'DENY' ||
      second.decision.policyRevision !== first.decision.policyRevision ||
      (second.decision.effect === 'REQUIRE_APPROVAL' && approvalId === null)
    ) {
      const decision =
        second.decision.effect === 'DENY'
          ? second.decision
          : deny(second.decision.policyRevision, 'POLICY_CHANGED_BEFORE_EXECUTION');
      // Fail closed: nothing is executed. A consumed approval stays consumed (it was bound to the old revision);
      // the caller needs a fresh approval under the current policy.
      await this.#audit(call, req, 'DENY', decision.reasonCodes, decision.policyRevision);
      return { status: 'denied', decision };
    }

    // 5. Execute (internal/fake only) and record.
    const executor = executorFor(req.action, this.#injected);
    if (!executor) {
      const decision = deny(second.decision.policyRevision, 'EXECUTOR_UNAVAILABLE');
      await this.#audit(call, req, 'DENY', decision.reasonCodes, decision.policyRevision);
      return { status: 'denied', decision };
    }
    let result: Record<string, unknown>;
    await q.query('SAVEPOINT jx_executor');
    try {
      result = await executor.run({
        q,
        organizationId,
        projectId,
        principalId: principal.id,
        action: req.action,
        resourceId: req.resourceId,
        payload: input.payload,
        payloadHash: req.payloadHash,
        idempotencyKey: input.idempotencyKey,
        secrets: this.deps.secrets,
        taskId: req.taskId,
        attemptId: call.lease && call.lease.taskId === req.taskId ? call.lease.attemptId : null,
        resourceVersion: req.resourceVersion ?? null,
        principalKind: principal.kind,
        correlationId: call.correlationId ?? null,
      });
      await q.query('RELEASE SAVEPOINT jx_executor');
    } catch (err) {
      await q.query('ROLLBACK TO SAVEPOINT jx_executor');
      // The hard budget limit refused the reservation (e.g. a concurrent invocation took the rest): no side effect,
      // the denial is recorded like any other policy denial (fail closed, audited).
      if (err instanceof JinxedError && err.code === 'BUDGET_EXCEEDED') {
        const decision = deny(second.decision.policyRevision, 'BUDGET_EXCEEDED');
        await this.#audit(call, req, 'DENY', decision.reasonCodes, decision.policyRevision);
        return { status: 'denied', decision };
      }
      // WP-10: a precondition re-checked by the executor right before the side effect failed (merge gate, stale
      // head, provider refusal): nothing was executed; recorded as an audited denial with the executor's reason.
      if (isExecutorRefusal(err)) {
        const extra = Array.isArray(err.details['reasons'])
          ? (err.details['reasons'] as unknown[]).filter(
              (x): x is string => typeof x === 'string' && /^[A-Z][A-Z0-9_]{1,63}$/.test(x),
            )
          : [];
        const decision: PolicyDecision = {
          ...deny(second.decision.policyRevision, err.reason),
          reasonCodes: [...new Set([err.reason, ...extra])].slice(0, 20),
        };
        await this.#audit(call, req, 'DENY', decision.reasonCodes, decision.policyRevision);
        return { status: 'denied', decision };
      }
      throw err;
    }
    const execution = await this.#recordExecution(
      call,
      req,
      requestId,
      approvalId,
      executor.id,
      result,
      second.decision.policyRevision,
    );
    return { status: 'executed', replayed: false, decision: second.decision, execution };
  }

  /**
   * Human control-plane GOVERNANCE changes (policy bindings, raising autonomy): not subject to the preset matrix
   * (otherwise a project in Observe could never be reconfigured), but (ADR-0016):
   *  - only human principals (HARD_DENY_POLICY_SELF_MODIFICATION for agents/services),
   *  - LOOSENING requires a second human's approval (four-eyes; obligation EXTERNAL_APPROVAL → owner/admin
   *    approver, never the requester), bound to payload hash, resource version and the CURRENT policy revision,
   *  - the change is applied by the trusted `apply` callback in the same transaction, recorded idempotently as an
   *    `internal.governance` execution and audited.
   */
  async submitGovernance(
    call: BrokerCall,
    input: SubmitInput & { action: 'policy.modify' | 'autonomy.modify' },
    apply: (q: Queryable) => Promise<Record<string, unknown>>,
  ): Promise<SubmitOutcome> {
    if (!IDEMPOTENCY_KEY_RE.test(input.idempotencyKey)) {
      throw new JinxedError('VALIDATION_ERROR', 'invalid idempotency key');
    }
    // WP-09 review round 2 (m2): an approver must see the governance payload it approves, never the hash alone.
    if (
      input.previewPayload &&
      Buffer.byteLength(canonicalJson(input.payload)) > MAX_PREVIEW_BYTES
    ) {
      throw new JinxedError('VALIDATION_ERROR', 'governance payload too large to review', {
        reason: 'PAYLOAD_TOO_LARGE_FOR_REVIEW',
        maxBytes: MAX_PREVIEW_BYTES,
      });
    }
    const { q, organizationId, projectId, principal } = call;
    const req = { ...toActionRequest(call, input), riskClass: 'critical' as const };
    await q.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [
      `action:${organizationId}:${projectId}:${input.idempotencyKey}`,
    ]);
    const prev = await this.#execution(q, organizationId, projectId, input.idempotencyKey);
    if (!prev) await this.#assertKeyBinding(q, organizationId, projectId, input, req, principal.id);
    if (prev) {
      if (
        prev.action !== req.action ||
        prev.resource_id !== req.resourceId ||
        prev.payload_hash !== req.payloadHash ||
        (prev.resource_version ?? null) !== (req.resourceVersion ?? null) ||
        prev.executed_by !== principal.id
      ) {
        throw new JinxedError(
          'CONFLICT',
          'idempotency key was already used for a different action',
          {
            reason: 'IDEMPOTENCY_KEY_REUSED',
          },
        );
      }
      return {
        status: 'executed',
        replayed: true,
        decision: {
          effect: 'ALLOW',
          policyRevision: prev.policy_revision,
          reasonCodes: ['IDEMPOTENT_REPLAY'],
          obligations: [],
        },
        execution: toExecutionView(prev),
      };
    }
    let state: ProjectPolicyState | null = null;
    try {
      state = await loadProjectPolicyState(q, organizationId, projectId);
    } catch {
      state = null;
    }
    const revision =
      state?.autonomy && state.bindings ? policyRevision(state.autonomy, state.bindings) : null;
    const ev = (decision: PolicyDecision): Evaluation => ({
      decision,
      trace: [],
      effectiveRisk: 'critical',
      category: 'governance',
    });
    let decision: PolicyDecision;
    if (principal.kind !== 'human') {
      decision = deny(revision ?? 'unavailable', 'HARD_DENY_POLICY_SELF_MODIFICATION');
    } else if (
      !principal.projectRoles.some((r) => r === 'project_owner' || r === 'project_admin')
    ) {
      decision = deny(revision ?? 'unavailable', 'ROLE_NOT_PERMITTED');
    } else if (revision === null) {
      decision = deny('unavailable', 'POLICY_UNAVAILABLE');
    } else {
      decision = {
        effect: 'REQUIRE_APPROVAL',
        policyRevision: revision,
        reasonCodes: ['GOVERNANCE_LOOSENING_REQUIRES_APPROVAL'],
        obligations: ['EXTERNAL_APPROVAL'],
      };
    }
    const requestId = await this.#recordRequest(call, req, ev(decision));
    if (decision.effect === 'DENY') {
      await this.#audit(call, req, 'DENY', decision.reasonCodes, decision.policyRevision);
      return { status: 'denied', decision };
    }
    const now = this.#now();
    if (!input.approvalId) {
      const ttl = input.approvalTtlSeconds ?? DEFAULT_APPROVAL_TTL_SECONDS;
      const approval = await this.#requestApproval(
        call,
        req,
        ev(decision),
        requestId,
        ttl,
        now,
        previewOf(input),
      );
      return { status: 'approval_required', decision, approval };
    }
    const r = await consumeApproval(q, organizationId, projectId, input.approvalId, req, {
      policyRevision: decision.policyRevision,
      effectiveRisk: 'critical',
      obligations: decision.obligations,
    });
    if (r !== 'OK') {
      const d = deny(decision.policyRevision, r);
      await this.#audit(call, req, 'DENY', d.reasonCodes, d.policyRevision);
      return { status: 'denied', decision: d };
    }
    const result = await apply(q);
    const allowed: PolicyDecision = {
      effect: 'ALLOW',
      policyRevision: decision.policyRevision,
      reasonCodes: ['GOVERNANCE_APPROVED'],
      obligations: [],
    };
    const execution = await this.#recordExecution(
      call,
      req,
      requestId,
      input.approvalId,
      'internal.governance',
      result,
      decision.policyRevision,
    );
    return { status: 'executed', replayed: false, decision: allowed, execution };
  }

  async #recordExecution(
    call: BrokerCall,
    req: ActionRequest,
    requestId: string,
    approvalId: string | null,
    executorId: string,
    result: Record<string, unknown>,
    revision: string,
  ): Promise<ExecutionView> {
    const ins = await call.q.query<ExecutionRow>(
      `INSERT INTO jinxed.action_executions
         (organization_id, project_id, action_request_id, approval_id, idempotency_key, action, resource_id,
          payload_hash, executor, executed_by, status, result, result_digest, policy_revision)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, 'SUCCEEDED', $11, $12, $13)
       RETURNING id, action, resource_id, payload_hash, idempotency_key, executor, executed_by, status, result,
                 approval_id, policy_revision, created_at`,
      [
        req.organizationId,
        req.projectId,
        requestId,
        approvalId,
        req.idempotencyKey,
        req.action,
        req.resourceId,
        req.payloadHash,
        executorId,
        req.principalId,
        JSON.stringify(result),
        payloadDigest(result),
        revision,
      ],
    );
    const execution = ins.rows[0]!;
    await appendAuditEvent(call.q, {
      stream: { kind: 'project', organizationId: req.organizationId, projectId: req.projectId },
      actorId: req.principalId,
      action: req.action,
      resourceId: `action_execution:${execution.id}`,
      decision: 'SUCCEEDED',
      reasonCodes: approvalId ? ['APPROVAL_CONSUMED'] : [],
      correlationId: call.correlationId ?? null,
      policyRevision: revision,
      payloadDigest: req.payloadHash,
    });
    return toExecutionView(execution);
  }

  /** Explicit approval request for an action (POST /approvals): only valid when policy says REQUIRE_APPROVAL. */
  async requestApproval(call: BrokerCall, input: SubmitInput): Promise<SubmitOutcome> {
    const ttl = input.approvalTtlSeconds ?? DEFAULT_APPROVAL_TTL_SECONDS;
    if (!Number.isInteger(ttl) || ttl < 1 || ttl > MAX_APPROVAL_TTL_SECONDS) {
      throw new JinxedError('VALIDATION_ERROR', 'approvalTtlSeconds out of range');
    }
    if (!IDEMPOTENCY_KEY_RE.test(input.idempotencyKey)) {
      throw new JinxedError('VALIDATION_ERROR', 'invalid idempotency key');
    }
    const req = toActionRequest(call, input);
    const now = this.#now();
    const ev = (await evaluateAgainstDb(call, req, now)).evaluation;
    const requestId = await this.#recordRequest(call, req, ev);
    if (ev.decision.effect === 'DENY') {
      await this.#audit(call, req, 'DENY', ev.decision.reasonCodes, ev.decision.policyRevision);
      return { status: 'denied', decision: ev.decision };
    }
    if (ev.decision.effect === 'ALLOW') {
      throw new JinxedError('CONFLICT', 'this action does not require an approval', {
        reason: 'APPROVAL_NOT_REQUIRED',
      });
    }
    const approval = await this.#requestApproval(call, req, ev, requestId, ttl, now);
    return { status: 'approval_required', decision: ev.decision, approval };
  }

  /** m4: a client key binds its first request (same principal, action, resource, version and payload hash). */
  async #assertKeyBinding(
    q: Queryable,
    org: string,
    project: string,
    input: SubmitInput,
    req: ActionRequest,
    principalId: string,
  ) {
    if (input.clientKey === false) return;
    const r = await q.query<{ c: number }>(
      `SELECT count(*)::int AS c FROM jinxed.action_requests
        WHERE organization_id = $1 AND project_id = $2 AND idempotency_key = $3
          AND (principal_id <> $4 OR action <> $5 OR resource_id <> $6 OR payload_hash <> $7
               OR resource_version IS DISTINCT FROM $8)`,
      [
        org,
        project,
        input.idempotencyKey,
        principalId,
        req.action,
        req.resourceId,
        req.payloadHash,
        req.resourceVersion ?? null,
      ],
    );
    if (r.rows[0]!.c > 0) {
      throw new JinxedError('CONFLICT', 'idempotency key was already used for a different action', {
        reason: 'IDEMPOTENCY_KEY_REUSED',
      });
    }
  }

  async #execution(q: Queryable, org: string, project: string, key: string) {
    const r = await q.query<ExecutionRow>(
      `SELECT e.id, e.action, e.resource_id, e.payload_hash, e.idempotency_key, e.executor, e.executed_by, e.status,
              e.result, e.approval_id, e.policy_revision, e.created_at, r.resource_version
       FROM jinxed.action_executions e JOIN jinxed.action_requests r
         ON r.organization_id = e.organization_id AND r.project_id = e.project_id AND r.id = e.action_request_id
       WHERE e.organization_id = $1 AND e.project_id = $2 AND e.idempotency_key = $3`,
      [org, project, key],
    );
    return r.rows[0] ?? null;
  }

  async #recordRequest(call: BrokerCall, req: ActionRequest, ev: Evaluation): Promise<string> {
    const r = await call.q.query<{ id: string }>(
      `INSERT INTO jinxed.action_requests
         (organization_id, project_id, principal_id, task_id, attempt_id, action, resource_id, resource_version,
          payload_hash, risk_class, effective_risk, classification, idempotency_key, decision, policy_revision,
          reason_codes, obligations)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17) RETURNING id`,
      [
        req.organizationId,
        req.projectId,
        req.principalId,
        req.taskId,
        req.attemptId,
        req.action,
        req.resourceId,
        req.resourceVersion ?? null,
        req.payloadHash,
        req.riskClass,
        ev.effectiveRisk,
        req.classification,
        req.idempotencyKey,
        ev.decision.effect,
        ev.decision.policyRevision,
        ev.decision.reasonCodes,
        ev.decision.obligations,
      ],
    );
    return r.rows[0]!.id;
  }

  async #requestApproval(
    call: BrokerCall,
    req: ActionRequest,
    ev: Evaluation,
    requestId: string,
    ttlSeconds: number,
    now: Date,
    preview: Record<string, unknown> | null = null,
  ): Promise<ApprovalView> {
    // A pending approval for the same principal + key + payload is returned instead of creating a duplicate.
    const existing = await call.q.query<ApprovalRow>(
      `SELECT ${APPROVAL_COLUMNS.split(',')
        .map((c) => `a.${c.trim()}`)
        .join(', ')}
       FROM jinxed.approvals a JOIN jinxed.action_requests r
         ON r.organization_id = a.organization_id AND r.project_id = a.project_id AND r.id = a.action_request_id
       WHERE a.organization_id = $1 AND a.project_id = $2 AND a.requested_by = $3 AND r.idempotency_key = $4
         AND a.payload_hash = $5 AND a.policy_revision = $6 AND a.status IN ('requested', 'approved')
         AND a.expires_at > now()
         -- WP-03 follow-up 2: only an approval that covers the CURRENT decision is reused (same effective risk and
         -- classification, approved obligations ⊇ current); a higher-risk re-request gets a fresh approval.
         AND a.risk_class = $7 AND a.classification = $8 AND a.obligations @> $9::text[]
       ORDER BY a.created_at DESC LIMIT 1`,
      [
        req.organizationId,
        req.projectId,
        req.principalId,
        req.idempotencyKey,
        req.payloadHash,
        ev.decision.policyRevision,
        ev.effectiveRisk ?? 'critical',
        req.classification,
        [...ev.decision.obligations],
      ],
    );
    if (existing.rows[0]) return toApprovalView(existing.rows[0], now);
    const r = await call.q.query<ApprovalRow>(
      `INSERT INTO jinxed.approvals
         (organization_id, project_id, action_request_id, action, resource_id, resource_version, payload_hash,
          policy_revision, risk_class, obligations, reason_codes, requested_by, expires_at, classification,
          payload_preview)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, now() + make_interval(secs => $13), $14, $15)
       RETURNING ${APPROVAL_COLUMNS}`,
      [
        req.organizationId,
        req.projectId,
        requestId,
        req.action,
        req.resourceId,
        req.resourceVersion ?? null,
        req.payloadHash,
        ev.decision.policyRevision,
        ev.effectiveRisk ?? 'critical',
        ev.decision.obligations,
        ev.decision.reasonCodes,
        req.principalId,
        ttlSeconds,
        req.classification,
        preview,
      ],
    );
    const a = r.rows[0]!;
    await appendAuditEvent(call.q, {
      stream: { kind: 'project', organizationId: req.organizationId, projectId: req.projectId },
      actorId: req.principalId,
      action: 'approval.request',
      resourceId: `approval:${a.id}`,
      resourceVersion: a.version,
      decision: 'REQUIRE_APPROVAL',
      reasonCodes: ev.decision.reasonCodes,
      correlationId: call.correlationId ?? null,
      policyRevision: ev.decision.policyRevision,
      payloadDigest: req.payloadHash,
    });
    return toApprovalView(a, now);
  }

  async #audit(
    call: BrokerCall,
    req: ActionRequest,
    decision: 'DENY',
    reasonCodes: readonly string[],
    policyRevision: string,
  ): Promise<void> {
    await appendAuditEvent(call.q, {
      stream: { kind: 'project', organizationId: req.organizationId, projectId: req.projectId },
      actorId: req.principalId,
      action: req.action,
      resourceId: `action_request:${req.idempotencyKey}`,
      decision,
      reasonCodes,
      correlationId: call.correlationId ?? null,
      policyRevision,
      payloadDigest: req.payloadHash,
    });
  }
}

const deny = (policyRevision: string, reason: string): PolicyDecision => ({
  effect: 'DENY',
  policyRevision,
  reasonCodes: [reason],
  obligations: [],
});

/**
 * Single-use consumption (DB function, migration 0010): besides principal/payload/resource/revision/expiry the
 * approval must still cover the CURRENT decision — no higher effective risk or classification, no obligation that
 * was not approved, and an approver who (still) holds the role the current obligations require.
 */
async function consumeApproval(
  q: Queryable,
  organizationId: string,
  projectId: string,
  approvalId: string,
  req: ActionRequest,
  current: { policyRevision: string; effectiveRisk: RiskClass; obligations: readonly string[] },
): Promise<string> {
  const consumed = await q.query<{ r: string }>(
    'SELECT jinxed.approval_consume($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11) AS r',
    [
      organizationId,
      projectId,
      approvalId,
      req.action,
      req.resourceId,
      req.resourceVersion ?? null,
      req.payloadHash,
      current.policyRevision,
      current.effectiveRisk,
      req.classification,
      [...current.obligations],
    ],
  );
  return consumed.rows[0]?.r ?? 'APPROVAL_NOT_FOUND';
}
