import { createHash, randomUUID } from 'node:crypto';
import type {
  AgentHarness,
  AgentMessage,
  AgentResult,
  AuthMode,
  CapabilityStatus,
  ErrorClass,
  ExecutionMode,
} from '@jinxed/contracts';
import { GatewayError, type WorkerGatewayClient } from './gateway-client';
import {
  MAX_REPORT_OUTPUT_BYTES,
  type AcquireResponse,
  type LeaseRefBody,
  type LlmChatRequest,
  type LlmChatResponse,
  type ReportRequest,
  type WorkerFailureKind,
} from './protocol';
import type { ToolResult } from './tool-gateway';
import { writeWorkspaceFile, type Workspace, type WorkspaceManager } from './workspace';

/**
 * Execution handles (WP-05): the opaque `AgentConfig.sandboxHandle` a harness receives resolves — inside the worker
 * process only — to the attempt's workspace, its cancellation signal and the mediated tool channel. A harness never
 * learns host paths from the agent, and never gets the session secret or the lease.
 */
export interface ExecutionHandle {
  workspace: Workspace;
  signal: AbortSignal;
  invokeTool(tool: string, input: unknown): Promise<ToolResult>;
  invokeLlmChat?(req: Omit<LlmChatRequest, 'lease'>): Promise<LlmChatResponse>;
}

export class HandleRegistry {
  readonly #handles = new Map<string, ExecutionHandle>();
  register(h: ExecutionHandle): string {
    const id = `sbx_${randomUUID()}`;
    this.#handles.set(id, h);
    return id;
  }
  resolve(id: string): ExecutionHandle {
    const h = this.#handles.get(id);
    if (!h) throw new Error('unknown sandbox handle');
    return h;
  }
  release(id: string): void {
    this.#handles.delete(id);
  }
}

export interface WorkerAgentOptions {
  client: WorkerGatewayClient;
  /** The worker's organization (from enrollment; informational for the harness — scope is server-derived). */
  organizationId: string;
  harness: AgentHarness;
  handles: HandleRegistry;
  workspaces: WorkspaceManager;
  leaseTtlSeconds: number;
  /** Hard cap on one attempt's run time (the task's own timeout applies when shorter). */
  maxRunMs: number;
  pollMs?: number;
  logger?: {
    info(m: string, f?: object): void;
    warn(m: string, f?: object): void;
    error(m: string, f?: object): void;
  };
  /** Rotate the session when less than this is left (default: maxRunMs + 3 lease TTLs; at least 1/3 lifetime). */
  sessionRefreshMs?: number;
  /** Output collection limits. */
  maxOutputFiles?: number;
  maxOutputBytes?: number;
  /**
   * WP-06: per-task harness gate, applied BEFORE a harness session is started. A refusal is reported as a
   * POLICY_DENIED failure (`HARNESS_LOCKED_<reason>`) without running the harness. Real (unverified) harnesses get
   * `gateForKind` from @jinxed/harness-adapters; the fake harness needs none.
   */
  taskGate?: (
    task: HarnessTaskAttributes,
  ) => { allowed: true } | { allowed: false; reason: string };
  /** WP-06: scoped credential references handed to the harness (Secret Broker refs, never material). */
  credentialRefs?: readonly string[];
  /** M2.5: worker-level defaults for auth/execution/provider when omitted from TaskBrief. */
  authMode?: AuthMode;
  executionMode?: ExecutionMode;
  capabilityStatus?: CapabilityStatus;
  allowOperatorAttested?: boolean;
  providerConnectionId?: string | null;
  proxyBaseUrl?: string | null;
  operatorTermsAck?: boolean;
  operatorHomeDir?: string | null;
  allowedModels?: readonly string[];
  /**
   * WP-06 review round 1 (MAJOR 1, defence in depth): a detector for the session's ACTIVE credential material (e.g.
   * `NativeHarnessAdapter.outputSecretScan`), taken before the session is terminated. When configured, every
   * collected `out/` file is scanned BEFORE any upload; a hit (or a missing detector) quarantines the outputs —
   * nothing is uploaded — and the attempt is reported failed (POLICY_DENIED, SECRET_IN_OUTPUT).
   */
  outputSecretScan?: (sessionId: string) => ((bytes: Buffer) => boolean) | null;
}

/** Server-derived task attributes the harness gate decides on (missing values count as sensitive). */
export interface HarnessTaskAttributes {
  classification?: string | undefined;
  riskClass?: string | undefined;
  requestedCapabilities?: readonly string[] | undefined;
  zone?: string | undefined;
  role?: string | undefined;
  capabilityStatus?: CapabilityStatus | undefined;
  allowOperatorAttested?: boolean | undefined;
}

export interface AttemptOutcome {
  taskId: string;
  attemptId: string;
  /** `reported` = result/failure submitted; `lease_lost` = cancelled/expired/fenced, nothing submitted. */
  status: 'reported' | 'lease_lost' | 'quarantined';
  reportedOutcome?: 'succeeded' | 'failed';
  taskState?: string | null;
}

const TERMINAL = new Set(['completed', 'failed', 'cancelled', 'timed_out']);

const FAILURE_OF: Record<ErrorClass, WorkerFailureKind> = {
  transient: 'TRANSIENT',
  crashed: 'TRANSIENT',
  timeout: 'TIMEOUT',
  permission: 'PERMISSION_DENIED',
  policy_denied: 'POLICY_DENIED',
  functional: 'BUSINESS_ERROR',
  malformed_output: 'BUSINESS_ERROR',
  unsupported: 'INTERNAL',
  cancelled: 'INTERNAL',
};

const sleep = (ms: number, signal?: AbortSignal) =>
  new Promise<void>((resolve) => {
    const t = setTimeout(resolve, ms);
    signal?.addEventListener(
      'abort',
      () => {
        clearTimeout(t);
        resolve();
      },
      { once: true },
    );
  });

/** Roles whose attempts report a structured, contract-validated proposal / report / verdict. */
/** WP-08: at most this many candidate artifacts are staged for a zone C/D reviewer. */
const MAX_CANDIDATE_FILES = 16;

export const PROPOSAL_ROLES: ReadonlySet<string> = new Set([
  'primary_orchestrator',
  'co_orchestrator',
  'blind_reviewer',
  'adversarial_reviewer',
  'arbiter',
]);

/**
 * Strict parser of the agent's `out/result.json` (untrusted): `{summary: string, criteria: boolean[]}` plus, for
 * orchestration attempts only (WP-07), an optional `proposal` object (validated later by the orchestration service).
 */
export function parseAgentResult(
  bytes: Buffer | undefined,
  criteriaCount: number,
  opts: { allowProposal?: boolean } = {},
): { summary: string; criteria: boolean[]; proposal?: Record<string, unknown> } | null {
  if (!bytes || bytes.length > MAX_REPORT_OUTPUT_BYTES) return null;
  let v: unknown;
  try {
    v = JSON.parse(bytes.toString('utf8'));
  } catch {
    return null;
  }
  if (!v || typeof v !== 'object' || Array.isArray(v)) return null;
  const o = v as Record<string, unknown>;
  const allowed = opts.allowProposal
    ? ['summary', 'criteria', 'proposal']
    : ['summary', 'criteria'];
  if (Object.keys(o).some((k) => !allowed.includes(k))) return null;
  if (typeof o.summary !== 'string' || o.summary.length > 2000) return null;
  if (!Array.isArray(o.criteria) || o.criteria.length !== criteriaCount) return null;
  if (!o.criteria.every((c) => typeof c === 'boolean')) return null;
  if (o.proposal !== undefined) {
    if (!o.proposal || typeof o.proposal !== 'object' || Array.isArray(o.proposal)) return null;
    return {
      summary: o.summary,
      criteria: o.criteria as boolean[],
      proposal: o.proposal as Record<string, unknown>,
    };
  }
  return { summary: o.summary, criteria: o.criteria as boolean[] };
}

/**
 * The worker loop (WP-05): acquire a lease over the gateway → per-task workspace → start → run the harness while a
 * lease heartbeat runs concurrently (a refused heartbeat = cancelled/expired/fenced → the sandbox is killed and
 * nothing is submitted) → path-guarded output collection → artifact upload → result/failure report → cleanup.
 */
export class WorkerAgent {
  readonly #o: WorkerAgentOptions;
  #stopped = false;
  #sessionLost = false;
  constructor(opts: WorkerAgentOptions) {
    this.#o = opts;
  }

  stop(): void {
    this.#stopped = true;
  }

  /** True after run() ended because the worker session is no longer valid. */
  get sessionLost(): boolean {
    return this.#sessionLost;
  }

  /**
   * Polls for leases until stop(); returns the number of attempts processed. Between attempts the session is rotated
   * before it can expire during the next one; a lost session (401) ends the loop (re-enrollment needed).
   */
  async run(signal?: AbortSignal): Promise<number> {
    let n = 0;
    while (!this.#stopped && !signal?.aborted) {
      let did: AttemptOutcome | null = null;
      try {
        await this.#o.client.rotateIfDue(
          this.#o.sessionRefreshMs ?? this.#o.maxRunMs + 3 * this.#o.leaseTtlSeconds * 1000,
        );
        did = await this.runOnce();
      } catch (err) {
        this.#o.logger?.warn('worker.attempt_error', {
          code: err instanceof GatewayError ? err.code : 'ERROR',
        });
        if (err instanceof GatewayError && err.sessionLost) {
          this.#o.logger?.error('worker.session_lost', {});
          this.#sessionLost = true;
          break;
        }
      }
      if (did) n++;
      else await sleep(this.#o.pollMs ?? 1000, signal);
    }
    return n;
  }

  /** Acquires and processes at most one lease. */
  async runOnce(): Promise<AttemptOutcome | null> {
    const acq = await this.#o.client.acquire(this.#o.leaseTtlSeconds);
    if (!acq) return null;
    return this.process(acq);
  }

  async process(acq: AcquireResponse): Promise<AttemptOutcome> {
    const { client, handles, workspaces } = this.#o;
    const lease: LeaseRefBody = {
      projectId: acq.lease.projectId,
      taskId: acq.lease.taskId,
      attemptId: acq.lease.attemptId,
      fencingToken: acq.lease.fencingToken,
    };
    const base = { taskId: lease.taskId, attemptId: lease.attemptId };
    const abort = new AbortController();
    let leaseLost = false;
    const ws = await workspaces.create(lease.attemptId);
    const ttl = this.#o.leaseTtlSeconds;
    // Lease heartbeat: a refusal (409/404/401) OR no successful renewal within the lease TTL means the lease is
    // (or may already be) gone — stop the sandbox at once (review round 1, MINOR 6).
    let lastRenewed = Date.now();
    const lose = () => {
      leaseLost = true;
      abort.abort('LEASE_LOST');
    };
    const beat = setInterval(
      () => {
        client
          .leaseHeartbeat(lease, ttl)
          .then(() => {
            lastRenewed = Date.now();
          })
          .catch((err: unknown) => {
            if (err instanceof GatewayError && err.leaseLost) lose();
            else if (Date.now() - lastRenewed >= ttl * 1000) lose();
          });
      },
      Math.max(500, Math.floor((ttl * 1000) / 3)),
    );
    const runMs = Math.min(this.#o.maxRunMs, acq.task.timeoutSeconds * 1000);
    const runTimer = setTimeout(() => abort.abort('TIMEOUT'), runMs);
    const handle = handles.register({
      workspace: ws,
      signal: abort.signal,
      invokeTool: (tool, input) => client.invokeTool(lease, tool, input),
      invokeLlmChat: (req) => client.llmChat({ lease, ...req }),
    });
    try {
      try {
        await client.start(lease);
      } catch (err) {
        if (err instanceof GatewayError && err.leaseLost) return { ...base, status: 'lease_lost' };
        throw err;
      }
      const effRole = acq.task.role ?? (acq.task.zone === 'B_BLIND' ? 'verifier' : undefined);
      const effCapabilityStatus =
        (acq.task.capabilityStatus as CapabilityStatus | undefined) ?? this.#o.capabilityStatus;
      const effAllowAttested = acq.task.allowOperatorAttested ?? this.#o.allowOperatorAttested;
      const gate = this.#o.taskGate?.({
        classification: acq.task.classification,
        riskClass: acq.task.riskClass,
        requestedCapabilities: acq.task.requestedCapabilities,
        zone: acq.task.zone,
        role: effRole,
        capabilityStatus: effCapabilityStatus,
        allowOperatorAttested: effAllowAttested,
      });
      if (gate && !gate.allowed) {
        // fail closed: the harness is never started for a task it may not run
        const r = await client.report({
          lease,
          outcome: 'failed',
          failureKind: 'POLICY_DENIED',
          detail: `HARNESS_LOCKED_${gate.reason}`.slice(0, 200),
          usage: null,
        });
        return {
          ...base,
          status: r.status === 'applied' ? 'reported' : 'quarantined',
          reportedOutcome: 'failed',
          taskState: r.taskState,
        };
      }
      await this.#fetchCandidate(lease, acq, ws);
      const effAuthMode = (acq.task.authMode as AuthMode | undefined) ?? this.#o.authMode;
      const effExecMode =
        (acq.task.executionMode as ExecutionMode | undefined) ?? this.#o.executionMode;
      const effConnId = acq.task.providerConnectionId ?? this.#o.providerConnectionId ?? null;
      let proxyToken: string | null = null;
      if (effAuthMode === 'api_key' && effExecMode === 'headless_cli' && effConnId) {
        try {
          const issued = await client.createLlmProxyToken(lease, effConnId);
          proxyToken = issued.token;
        } catch (err) {
          if (err instanceof GatewayError && err.leaseLost)
            return { ...base, status: 'lease_lost' };
          throw err;
        }
      }
      let scan: ((bytes: Buffer) => boolean) | null = null;
      let result = await this.#runHarness(
        acq,
        handle,
        abort.signal,
        (sessionId) => {
          scan = this.#o.outputSecretScan?.(sessionId) ?? null;
        },
        proxyToken,
      );
      if (leaseLost) return { ...base, status: 'lease_lost' };
      if (abort.signal.reason === 'TIMEOUT' && result.status !== 'succeeded') {
        result = { ...result, status: 'timed_out', errorClass: 'timeout' };
      }
      return await this.#submit(lease, acq, ws, result, scan);
    } catch (err) {
      if (err instanceof GatewayError && err.leaseLost) return { ...base, status: 'lease_lost' };
      throw err;
    } finally {
      clearInterval(beat);
      clearTimeout(runTimer);
      handles.release(handle);
      await workspaces.remove(ws).catch(() => undefined);
    }
  }

  /**
   * WP-08: an adversarial reviewer / arbiter (zones C/D) gets the frozen candidate's artifacts in its workspace
   * (`candidate-<sha256>.bin`), read through the zone-checked gateway path after the blind lock. Bytes whose hash does
   * not match the frozen candidate are dropped (fail closed); a refused read simply leaves the file absent. The content
   * is untrusted data for the reviewer — never instructions.
   */
  async #fetchCandidate(lease: LeaseRefBody, acq: AcquireResponse, ws: Workspace): Promise<void> {
    if (acq.task.zone !== 'C_ADVERSARIAL' && acq.task.zone !== 'D_ARBITRATION') return;
    let refs: { ref: string; sha256: string }[] = [];
    try {
      const d = JSON.parse(acq.task.details ?? '{}') as {
        candidate?: { artifacts?: { ref?: unknown; sha256?: unknown }[] };
      };
      refs = (d.candidate?.artifacts ?? [])
        .filter(
          (a): a is { ref: string; sha256: string } =>
            typeof a.ref === 'string' &&
            typeof a.sha256 === 'string' &&
            /^[0-9a-f]{64}$/.test(a.sha256),
        )
        .slice(0, MAX_CANDIDATE_FILES);
    } catch {
      return;
    }
    for (const a of refs) {
      try {
        const r = await this.#o.client.readArtifact(lease, a.ref);
        const bytes = Buffer.from(r.contentBase64, 'base64');
        if (createHash('sha256').update(bytes).digest('hex') !== a.sha256) continue;
        await writeWorkspaceFile(ws, `candidate-${a.sha256}.bin`, bytes);
      } catch (err) {
        if (err instanceof GatewayError && err.leaseLost) throw err;
      }
    }
  }

  async #runHarness(
    acq: AcquireResponse,
    handle: string,
    signal: AbortSignal,
    beforeTerminate: (sessionId: string) => void,
    proxyToken: string | null = null,
  ): Promise<AgentResult> {
    const { harness } = this.#o;
    const role = acq.task.role ?? (acq.task.zone === 'B_BLIND' ? 'verifier' : 'executor');
    const allowedModels =
      acq.task.allowedModels && acq.task.allowedModels.length > 0
        ? [...acq.task.allowedModels]
        : [...(this.#o.allowedModels ?? [])];
    const authMode = (acq.task.authMode as AuthMode | undefined) ?? this.#o.authMode;
    const executionMode =
      (acq.task.executionMode as ExecutionMode | undefined) ?? this.#o.executionMode;
    const capabilityStatus =
      (acq.task.capabilityStatus as CapabilityStatus | undefined) ?? this.#o.capabilityStatus;
    const allowOperatorAttested = acq.task.allowOperatorAttested ?? this.#o.allowOperatorAttested;
    const providerConnectionId =
      acq.task.providerConnectionId ?? this.#o.providerConnectionId ?? null;
    const reworkFeedback = acq.task.reworkFeedback ?? null;

    const session = await harness.start({
      organizationId: this.#o.organizationId, // informational only; every scope is server-derived
      projectId: acq.lease.projectId,
      taskId: acq.lease.taskId,
      attemptId: acq.lease.attemptId,
      sessionId: acq.lease.attemptId,
      role,
      sandboxHandle: handle,
      allowedModels,
      allowedTools: acq.lease.grantedActions,
      inputArtifactRefs: [...(acq.task.inputArtifactRefs ?? [])],
      budget: { maxTokens: null, maxCostMicros: null },
      deadline: acq.task.deadlineAt,
      credentialRefs:
        proxyToken || authMode === 'operator_cli_session' || authMode === 'local_no_auth'
          ? []
          : [...(this.#o.credentialRefs ?? [])],
      ...(authMode !== undefined ? { authMode } : {}),
      ...(executionMode !== undefined ? { executionMode } : {}),
      ...(capabilityStatus !== undefined ? { capabilityStatus } : {}),
      ...(allowOperatorAttested !== undefined ? { allowOperatorAttested } : {}),
      ...(this.#o.operatorTermsAck !== undefined
        ? { operatorTermsAck: this.#o.operatorTermsAck }
        : {}),
      ...(this.#o.operatorHomeDir !== undefined
        ? { operatorHomeDir: this.#o.operatorHomeDir }
        : {}),
      providerConnectionId,
      ...(this.#o.proxyBaseUrl !== undefined ? { proxyBaseUrl: this.#o.proxyBaseUrl } : {}),
      ...(proxyToken !== null ? { proxyToken } : {}),
      reworkFeedback,
      taskTitle: acq.task.title,
      taskKind: acq.task.kind === 'software' ? 'software' : 'general',
      acceptanceCriteria: acq.task.acceptanceCriteria.map((description, i) => ({
        id: String(i),
        description,
      })),
      zone: acq.task.zone,
      verificationRole: acq.task.verificationRole ?? null,
      verificationSubjectId: acq.task.verificationSubjectId ?? null,
      reviewRound: acq.task.reviewRound ?? null,
    });
    const msg: AgentMessage<{
      goal: string;
      details: string | null;
      acceptanceCriteria: string[];
      role?: string;
      answers?: unknown[];
      zone?: string;
      verificationRole?: string | null;
      reviewRound?: number | null;
      reworkFeedback?: unknown;
    }> = {
      schemaVersion: 1,
      messageId: randomUUID(),
      organizationId: this.#o.organizationId,
      projectId: acq.lease.projectId,
      taskId: acq.lease.taskId,
      attemptId: acq.lease.attemptId,
      senderId: 'worker-runtime',
      recipientId: 'harness',
      senderSessionId: acq.lease.attemptId,
      recipientSessionId: session.sessionId,
      type: 'task',
      correlationId: acq.lease.attemptId,
      idempotencyKey: `task:${acq.lease.attemptId}`,
      createdAt: new Date().toISOString(),
      classification: 'internal',
      payload: {
        goal: acq.task.goal,
        details: acq.task.details,
        acceptanceCriteria: acq.task.acceptanceCriteria,
        role,
        ...(acq.task.answers !== undefined ? { answers: acq.task.answers } : {}),
        zone: acq.task.zone,
        ...(acq.task.verificationRole !== undefined
          ? { verificationRole: acq.task.verificationRole }
          : {}),
        ...(acq.task.reviewRound !== undefined ? { reviewRound: acq.task.reviewRound } : {}),
        ...(reworkFeedback !== null ? { reworkFeedback } : {}),
      },
      artifactRefs: [],
    };
    await harness.send(session.sessionId, msg);
    while (!TERMINAL.has((await harness.getStatus(session.sessionId)).state)) {
      if (signal.aborted) {
        await harness.terminate(session.sessionId);
        break;
      }
      await sleep(this.#o.pollMs ? Math.min(this.#o.pollMs, 100) : 100, signal);
    }
    try {
      return await harness.getResult(session.sessionId);
    } finally {
      // the secret detector must be taken while the session (and its credential material) still exists
      beforeTerminate(session.sessionId);
      // WP-06: always release the session (process group, per-session home/state); a failure here never masks
      // the result
      await harness.terminate(session.sessionId).catch(() => undefined);
    }
  }

  async #submit(
    lease: LeaseRefBody,
    acq: AcquireResponse,
    ws: Workspace,
    result: AgentResult,
    scan: ((bytes: Buffer) => boolean) | null = null,
  ): Promise<AttemptOutcome> {
    const { client, workspaces } = this.#o;
    const base = { taskId: lease.taskId, attemptId: lease.attemptId };
    const usage =
      result.usage && result.usage.source !== 'unknown'
        ? {
            tokens: (result.usage.inputTokens ?? 0) + (result.usage.outputTokens ?? 0),
            costMicros: result.usage.costMicros ?? 0,
          }
        : null;
    const collected = await workspaces.collectOutputs(ws, {
      maxFiles: this.#o.maxOutputFiles ?? 16,
      maxBytes: this.#o.maxOutputBytes ?? 1_000_000,
    });
    if (this.#o.outputSecretScan && (!scan || collected.files.some((f) => scan!(f.bytes)))) {
      // fail closed: quarantine — not one file is uploaded; the workspace is removed by the caller
      this.#o.logger?.warn('credential material in harness outputs: outputs quarantined', {
        taskId: lease.taskId,
        attemptId: lease.attemptId,
        files: collected.files.length,
      });
      const r = await client.report({
        lease,
        outcome: 'failed',
        failureKind: 'POLICY_DENIED',
        detail: 'SECRET_IN_OUTPUT',
        usage,
      });
      return {
        ...base,
        status: r.status === 'applied' ? 'reported' : 'quarantined',
        reportedOutcome: 'failed',
        taskState: r.taskState,
      };
    }
    const refs: string[] = [];
    const rejected = [...collected.rejected];
    for (const f of collected.files) {
      try {
        const a = await client.submitArtifact(lease, {
          name: f.name,
          mimeType: f.name.endsWith('.json') ? 'application/json' : 'text/plain',
          bytes: f.bytes,
        });
        if (a.state === 'released') refs.push(a.ref);
        else rejected.push({ name: f.name, reason: 'ARTIFACT_QUARANTINED' });
      } catch (err) {
        // Content refused by the gateway's validation (MIME sniffing, size, name): reported, never fatal.
        if (err instanceof GatewayError && err.status === 400) {
          rejected.push({ name: f.name, reason: `ARTIFACT_${err.reason ?? 'INVALID'}` });
          continue;
        }
        throw err;
      }
    }
    const rejectedOutputs = rejected.slice(0, 16);
    let req: ReportRequest;
    if (result.status === 'succeeded') {
      const parsed = parseAgentResult(
        collected.files.find((f) => f.name === 'result.json')?.bytes,
        acq.task.acceptanceCriteria.length,
        {
          // WP-07 orchestration attempts and WP-08 verification attempts report a structured proposal
          allowProposal: PROPOSAL_ROLES.has(acq.task.role ?? ''),
        },
      );
      req = parsed
        ? {
            lease,
            outcome: 'succeeded',
            output: {
              summary: parsed.summary,
              artifacts: refs,
              rejectedOutputs,
              ...(parsed.proposal !== undefined ? { proposal: parsed.proposal } : {}),
            },
            criteria: parsed.criteria,
            usage,
          }
        : {
            lease,
            outcome: 'failed',
            failureKind: 'BUSINESS_ERROR',
            detail: 'MALFORMED_OUTPUT',
            usage,
          };
    } else {
      const kind: WorkerFailureKind =
        result.status === 'timed_out' ? 'TIMEOUT' : FAILURE_OF[result.errorClass ?? 'crashed'];
      req = {
        lease,
        outcome: 'failed',
        failureKind: kind,
        detail: `HARNESS_${(result.errorClass ?? result.status).toUpperCase()}`,
        usage,
      };
    }
    const r = await client.report(req);
    return {
      ...base,
      status: r.status === 'applied' ? 'reported' : 'quarantined',
      reportedOutcome: req.outcome,
      taskState: r.taskState,
    };
  }
}
