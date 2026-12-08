import { randomUUID } from 'node:crypto';
import { posix } from 'node:path';
import {
  AdversarialReviewReport,
  ArbitrationVerdict,
  BlindReviewReport,
  CoReviewVerdict,
  isValid,
  PlanProposal,
  type AgentConfig,
  type AgentEvent,
  type AgentEventKind,
  type AgentHarness,
  type AgentMessage,
  type AgentResult,
  type AgentRunState,
  type AgentSession,
  type AgentStatus,
  type ErrorClass,
  type HarnessCapabilities,
  type HealthStatus,
  type Usage,
} from '@jinxed/contracts';
import {
  PathGuardError,
  writeFileInRoot,
  type LlmChatMessage,
  type LlmChatResponse,
  type ToolResult,
} from '@jinxed/worker-runtime';
import { capabilityEntry, type ModelApiAdapterId } from '../capabilities';
import { SENSITIVE_ROLES, harnessMayRunSensitive } from '../gate';
import { HarnessError, unsupported } from '../native/errors';
import { Redactor } from '../native/redact';
import { buildRolePrompt, outputSchemaForRole } from '../prompts/role-prompts';
import { ALL_WORKSPACE_TOOLS, executeWorkspaceTool, resolvePermittedTools } from './tools';

export interface ModelApiHandleLike {
  workspace: { dir: string };
  signal: AbortSignal;
  invokeTool?(tool: string, input: unknown): Promise<ToolResult>;
  invokeLlmChat?(req: {
    providerConnectionId: string;
    model?: string;
    messages: LlmChatMessage[];
    tools?: Array<{ name: string; description: string; inputSchema: Record<string, unknown> }>;
    maxTokens?: number;
    temperature?: number;
    jsonSchema?: Record<string, unknown>;
  }): Promise<LlmChatResponse>;
}

export interface ModelApiHandleResolver {
  resolve(id: string): ModelApiHandleLike;
}

export type ModelApiChatFn = (
  req: {
    organizationId: string;
    projectId: string;
    taskId: string;
    attemptId: string;
    sessionId: string;
    providerConnectionId: string;
    model?: string;
    messages: LlmChatMessage[];
    tools?: Array<{ name: string; description: string; inputSchema: Record<string, unknown> }>;
    maxTokens?: number;
    temperature?: number;
    jsonSchema?: Record<string, unknown>;
  },
  signal: AbortSignal,
) => Promise<LlmChatResponse>;

export interface ModelApiHarnessOptions {
  adapterId: ModelApiAdapterId;
  handles: ModelApiHandleResolver;
  llmChat?: ModelApiChatFn;
  maxTurns?: number;
  allowOperatorAttested?: boolean;
  defaultProviderConnectionId?: string | null;
}

interface ModelApiSession {
  config: AgentConfig;
  session: AgentSession;
  workspaceDir: string;
  handle: ModelApiHandleLike;
  abort: AbortController;
  state: AgentRunState;
  status: AgentResult['status'] | null;
  errorClass: ErrorClass | null;
  events: AgentEvent[];
  waiters: Array<() => void>;
  updatedAt: string;
  inputTokens: number;
  outputTokens: number;
  sawActualUsage: boolean;
  observedModel: string | null;
  deadlineTimer: NodeJS.Timeout | null;
  redactor: Redactor;
  runPromise: Promise<void> | null;
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const TERMINAL: ReadonlySet<AgentRunState> = new Set([
  'completed',
  'failed',
  'cancelled',
  'timed_out',
]);
const PROPOSAL_ROLES = new Set([
  'primary_orchestrator',
  'co_orchestrator',
  'blind_reviewer',
  'adversarial_reviewer',
  'arbiter',
]);

function extractJsonObject(raw: string): Record<string, unknown> | null {
  let trimmed = raw.trim();
  if (trimmed.startsWith('```')) {
    trimmed = trimmed
      .replace(/^```(?:json)?\s*/i, '')
      .replace(/```\s*$/i, '')
      .trim();
  }
  const first = trimmed.indexOf('{');
  const last = trimmed.lastIndexOf('}');
  if (first >= 0 && last > first) {
    trimmed = trimmed.slice(first, last + 1);
  }
  try {
    const parsed = JSON.parse(trimmed) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    return parsed as Record<string, unknown>;
  } catch {
    return null;
  }
}

function validateStructuredResult(
  obj: Record<string, unknown>,
  criteriaCount: number,
  normalizedRole: string,
): { ok: true; value: Record<string, unknown> } | { ok: false; reason: string } {
  const allowsProposal = PROPOSAL_ROLES.has(normalizedRole);
  const allowedKeys = allowsProposal
    ? ['summary', 'criteria', 'proposal']
    : ['summary', 'criteria'];
  for (const k of Object.keys(obj)) {
    if (!allowedKeys.includes(k)) {
      return { ok: false, reason: `unexpected field ${k}` };
    }
  }
  if (typeof obj.summary !== 'string' || obj.summary.length === 0 || obj.summary.length > 2000) {
    return { ok: false, reason: 'summary must be a non-empty string <= 2000 chars' };
  }
  if (
    !Array.isArray(obj.criteria) ||
    obj.criteria.length !== criteriaCount ||
    !obj.criteria.every((c) => typeof c === 'boolean')
  ) {
    return {
      ok: false,
      reason: `criteria must be boolean[${criteriaCount}]`,
    };
  }
  if (allowsProposal) {
    const prop = obj.proposal;
    if (!prop || typeof prop !== 'object' || Array.isArray(prop)) {
      return { ok: false, reason: `role ${normalizedRole} requires a proposal object` };
    }
    const validProposal =
      normalizedRole === 'primary_orchestrator'
        ? isValid(PlanProposal, prop)
        : normalizedRole === 'co_orchestrator'
          ? isValid(CoReviewVerdict, prop)
          : normalizedRole === 'blind_reviewer'
            ? isValid(BlindReviewReport, prop)
            : normalizedRole === 'adversarial_reviewer'
              ? isValid(AdversarialReviewReport, prop)
              : normalizedRole === 'arbiter'
                ? isValid(ArbitrationVerdict, prop)
                : true;
    if (!validProposal) {
      return { ok: false, reason: `proposal does not match ${normalizedRole} contract schema` };
    }
  }
  return { ok: true, value: obj };
}

export class ModelApiHarness implements AgentHarness {
  readonly adapterId: ModelApiAdapterId;
  readonly #o: ModelApiHarnessOptions;
  readonly #sessions = new Map<string, ModelApiSession>();

  constructor(opts: ModelApiHarnessOptions) {
    this.adapterId = opts.adapterId;
    capabilityEntry(opts.adapterId);
    this.#o = opts;
  }

  async describe(): Promise<HarnessCapabilities> {
    return { ...capabilityEntry(this.adapterId).capabilities };
  }

  async healthCheck(): Promise<HealthStatus> {
    return {
      status: 'healthy',
      detail: `${this.adapterId}: proxy-mediated API harness (${capabilityEntry(this.adapterId).validation})`,
      checkedAt: new Date().toISOString(),
    };
  }

  async start(config: AgentConfig): Promise<AgentSession> {
    for (const id of [
      config.organizationId,
      config.projectId,
      config.taskId,
      config.attemptId,
      config.sessionId,
    ]) {
      if (typeof id !== 'string' || !UUID_RE.test(id)) {
        throw new HarnessError('INVALID_CONFIG', 'IDS');
      }
    }
    const dl = Date.parse(config.deadline);
    if (!Number.isFinite(dl) || dl <= Date.now()) {
      throw new HarnessError('INVALID_CONFIG', 'DEADLINE');
    }
    if (this.#sessions.has(config.sessionId)) {
      throw new HarnessError('SESSION_STATE', 'DUPLICATE');
    }
    const entry = capabilityEntry(this.adapterId);
    const caps = await this.describe();
    const effectiveCap =
      config.capabilityStatus ??
      (this.#o.allowOperatorAttested ? 'operator_attested' : entry.validation);
    if (
      SENSITIVE_ROLES.has(config.role) &&
      !harnessMayRunSensitive({
        validation: entry.validation,
        capabilities: caps,
        capabilityStatus: effectiveCap,
        allowOperatorAttested:
          config.allowOperatorAttested ?? this.#o.allowOperatorAttested ?? false,
      })
    ) {
      throw new HarnessError('LOCKED_SENSITIVE', 'CAPABILITY_UNVERIFIED');
    }

    const handle = this.#o.handles.resolve(config.sandboxHandle);
    if (handle.signal.aborted) {
      throw new HarnessError('SESSION_STATE', 'HANDLE_ABORTED');
    }
    if (!posix.isAbsolute(handle.workspace.dir)) {
      throw new HarnessError('INVALID_CONFIG', 'WORKSPACE');
    }
    const redactor = new Redactor(config.proxyToken ? [config.proxyToken] : []);
    const s: ModelApiSession = {
      config,
      session: {
        sessionId: config.sessionId,
        attemptId: config.attemptId,
        providerSessionId: `model-api:${randomUUID()}`,
        startedAt: new Date().toISOString(),
      },
      workspaceDir: handle.workspace.dir,
      handle,
      abort: new AbortController(),
      state: 'starting',
      status: null,
      errorClass: null,
      events: [],
      waiters: [],
      updatedAt: new Date().toISOString(),
      inputTokens: 0,
      outputTokens: 0,
      sawActualUsage: false,
      observedModel: config.allowedModels[0] ?? null,
      deadlineTimer: null,
      redactor,
      runPromise: null,
    };

    const dlMs = Math.min(2 ** 31 - 1, Math.max(1, dl - Date.now()));
    s.deadlineTimer = setTimeout(() => {
      if (!TERMINAL.has(s.state)) {
        s.abort.abort('DEADLINE');
        this.#finish(s, 'timed_out', 'timeout');
      }
    }, dlMs);
    s.deadlineTimer.unref?.();

    handle.signal.addEventListener(
      'abort',
      () => {
        s.abort.abort('HANDLE_ABORTED');
        if (!TERMINAL.has(s.state)) this.#finish(s, 'cancelled', 'cancelled');
      },
      { once: true },
    );

    this.#sessions.set(config.sessionId, s);
    this.#event(s, 'status', { phase: 'started', harness: this.adapterId, fake: false });
    return { ...s.session };
  }

  async send(sessionId: string, message: AgentMessage): Promise<void> {
    const s = this.#get(sessionId);
    if (message.type !== 'task') throw new HarnessError('SESSION_STATE', 'ONLY_TASK_MESSAGES');
    if (s.state !== 'starting') throw new HarnessError('SESSION_STATE', 'NOT_READY');
    if (
      message.organizationId !== s.config.organizationId ||
      message.projectId !== s.config.projectId ||
      message.attemptId !== s.config.attemptId ||
      message.recipientSessionId !== s.config.sessionId
    ) {
      throw new HarnessError('SESSION_STATE', 'MESSAGE_SCOPE_MISMATCH');
    }
    const p = message.payload as Record<string, unknown> | null;
    if (
      !p ||
      typeof p.goal !== 'string' ||
      !Array.isArray(p.acceptanceCriteria) ||
      !p.acceptanceCriteria.every((c) => typeof c === 'string')
    ) {
      throw new HarnessError('INVALID_CONFIG', 'TASK_PAYLOAD');
    }
    const task = {
      goal: p.goal,
      details: typeof p.details === 'string' ? p.details : null,
      acceptanceCriteria: p.acceptanceCriteria as string[],
      role: typeof p.role === 'string' ? p.role : s.config.role,
      answers: Array.isArray(p.answers) ? p.answers : [],
      reworkFeedback:
        p.reworkFeedback && typeof p.reworkFeedback === 'object'
          ? (p.reworkFeedback as AgentConfig['reworkFeedback'])
          : (s.config.reworkFeedback ?? null),
    };
    try {
      await writeFileInRoot(s.workspaceDir, 'task.json', JSON.stringify(task), { mode: 0o644 });
    } catch (err) {
      const reason = err instanceof PathGuardError ? err.reason : 'IO_ERROR';
      this.#finish(s, 'failed', 'policy_denied');
      throw new HarnessError('UNSAFE_WORKSPACE', `TASK_FILE_${reason}`);
    }

    s.state = 'running';
    this.#touch(s);
    s.runPromise = this.#runLoop(s, task);
  }

  async getStatus(sessionId: string): Promise<AgentStatus> {
    const s = this.#get(sessionId);
    return { sessionId, state: s.state, updatedAt: s.updatedAt };
  }

  async getResult(sessionId: string): Promise<AgentResult> {
    const s = this.#get(sessionId);
    if (!TERMINAL.has(s.state) || !s.status) throw new HarnessError('SESSION_STATE', 'NOT_DONE');
    const authMode =
      s.config.authMode ??
      (this.adapterId === 'ollama' || this.adapterId === 'vllm' ? 'local_no_auth' : 'api_key');
    const usage: Usage | null = s.sawActualUsage
      ? {
          inputTokens: s.inputTokens,
          outputTokens: s.outputTokens,
          costMicros: null,
          currency: null,
          priceRevision: null,
          source: 'actual',
        }
      : {
          inputTokens: null,
          outputTokens: null,
          costMicros: null,
          currency: null,
          priceRevision: null,
          source: 'unknown',
        };
    return {
      status: s.status,
      attemptId: s.config.attemptId,
      sessionId: s.config.sessionId,
      providerSessionId: s.session.providerSessionId,
      outputArtifactRefs: [],
      claimRefs: [],
      errorClass: s.errorClass,
      usage,
      provenance: {
        harness: this.adapterId,
        harnessVersion: '1',
        modelFamily: s.observedModel ? (s.observedModel.split(':')[0] ?? s.observedModel) : null,
        model: s.observedModel,
        fake: false,
        completedAt: s.updatedAt,
        authMode,
        executionMode: s.config.executionMode ?? 'proxy_api',
        providerId: s.config.providerConnectionId ?? this.#o.defaultProviderConnectionId ?? null,
        billingSource: authMode === 'local_no_auth' ? 'local_no_auth' : 'api_key',
      },
    };
  }

  async interrupt(sessionId: string): Promise<void> {
    const s = this.#get(sessionId);
    if (TERMINAL.has(s.state)) return;
    s.abort.abort('INTERRUPT');
    this.#finish(s, 'cancelled', 'cancelled');
    await s.runPromise?.catch(() => undefined);
  }

  async terminate(sessionId: string): Promise<void> {
    const s = this.#sessions.get(sessionId);
    if (!s) return;
    if (!TERMINAL.has(s.state)) {
      s.abort.abort('TERMINATE');
      this.#finish(s, 'cancelled', 'cancelled');
    }
    if (s.deadlineTimer) clearTimeout(s.deadlineTimer);
    await s.runPromise?.catch(() => undefined);
    this.#sessions.delete(sessionId);
    this.#touch(s);
  }

  async *stream(sessionId: string, cursor?: string): AsyncIterable<AgentEvent> {
    const s = this.#get(sessionId);
    let next = cursor === undefined ? 0 : Number.parseInt(cursor, 10);
    if (!Number.isInteger(next) || next < 0) throw new HarnessError('INVALID_CONFIG', 'CURSOR');
    for (;;) {
      while (next < s.events.length) yield s.events[next++]!;
      if (TERMINAL.has(s.state)) return;
      if (!this.#sessions.has(sessionId)) return;
      await new Promise<void>((r) => {
        s.waiters.push(r);
        setTimeout(r, 150).unref?.();
      });
    }
  }

  async resume(): Promise<AgentSession> {
    throw unsupported('resume');
  }

  outputSecretScan(sessionId: string): ((bytes: Buffer) => boolean) | null {
    const s = this.#sessions.get(sessionId);
    if (!s) return null;
    return (bytes) => s.redactor.containsBytes(bytes);
  }

  async #runLoop(
    s: ModelApiSession,
    task: {
      goal: string;
      details: string | null;
      acceptanceCriteria: string[];
      role: string;
      answers: unknown[];
      reworkFeedback: AgentConfig['reworkFeedback'];
    },
  ): Promise<void> {
    const providerConnectionId =
      s.config.providerConnectionId ?? this.#o.defaultProviderConnectionId ?? null;
    const chatFn = this.#o.llmChat;
    const handleChat = s.handle.invokeLlmChat;
    if (!providerConnectionId || (!chatFn && !handleChat)) {
      this.#event(s, 'error', { reason: 'PROVIDER_CONNECTION_REQUIRED' });
      this.#finish(s, 'failed', 'policy_denied');
      return;
    }

    const prompt = buildRolePrompt({
      role: task.role,
      goal: task.goal,
      details: task.details,
      acceptanceCriteria: task.acceptanceCriteria,
      taskTitle: s.config.taskTitle ?? null,
      taskKind: s.config.taskKind ?? 'general',
      zone: s.config.zone ?? null,
      verificationRole: s.config.verificationRole ?? null,
      reviewRound: s.config.reviewRound ?? null,
      reworkFeedback: task.reworkFeedback ?? null,
      answers: task.answers,
    });

    const permitted = resolvePermittedTools({
      role: prompt.normalizedRole,
      ...(s.config.zone ? { zone: s.config.zone } : {}),
      allowedTools: s.config.allowedTools,
    });
    const tools = permitted.map((name) => ALL_WORKSPACE_TOOLS[name]);
    const messages: LlmChatMessage[] = [
      { role: 'system', content: prompt.systemPrompt },
      { role: 'user', content: prompt.userPrompt },
    ];

    const maxTurns = this.#o.maxTurns ?? 16;
    let schemaRetried = false;
    const jsonSchema =
      s.config.outputJsonSchema ??
      outputSchemaForRole(prompt.normalizedRole, task.acceptanceCriteria.length);

    try {
      for (let turn = 0; turn < maxTurns; turn++) {
        if (s.abort.signal.aborted || TERMINAL.has(s.state)) return;

        const reqPayload = {
          providerConnectionId,
          ...(s.config.allowedModels[0] ? { model: s.config.allowedModels[0] } : {}),
          messages,
          ...(tools.length > 0 ? { tools } : {}),
          ...(s.config.budget.maxTokens
            ? { maxTokens: Math.min(s.config.budget.maxTokens, 16_384) }
            : {}),
          jsonSchema,
        };

        const res = chatFn
          ? await chatFn(
              {
                organizationId: s.config.organizationId,
                projectId: s.config.projectId,
                taskId: s.config.taskId,
                attemptId: s.config.attemptId,
                sessionId: s.config.sessionId,
                ...reqPayload,
              },
              s.abort.signal,
            )
          : await handleChat!(reqPayload);

        if (s.abort.signal.aborted || TERMINAL.has(s.state)) return;

        s.observedModel = res.model || s.observedModel;
        if (res.usage.source === 'actual') {
          s.sawActualUsage = true;
          s.inputTokens += res.usage.inputTokens ?? 0;
          s.outputTokens += res.usage.outputTokens ?? 0;
        }
        this.#event(s, 'usage', {
          inputTokens: res.usage.inputTokens,
          outputTokens: res.usage.outputTokens,
          source: res.usage.source,
        });

        const safeText = s.redactor.scrub(res.content ?? '');
        if (safeText) {
          this.#event(s, 'output', { text: safeText.slice(0, 2048) });
        }

        if (res.toolCalls && res.toolCalls.length > 0) {
          messages.push({ role: 'assistant', content: safeText });
          for (const tc of res.toolCalls) {
            if (s.abort.signal.aborted || TERMINAL.has(s.state)) return;
            this.#event(s, 'tool_call', { tool: tc.name });
            const toolOut = await executeWorkspaceTool({
              workspaceDir: s.workspaceDir,
              permitted,
              invokeGatewayTool: s.handle.invokeTool,
              name: tc.name,
              args: tc.arguments,
              redact: (txt) => s.redactor.scrub(txt),
            });
            this.#event(s, 'tool_result', { tool: tc.name, ok: toolOut.ok });
            messages.push({
              role: 'tool',
              name: tc.name,
              toolCallId: tc.id,
              content: toolOut.output,
            });
          }
          continue;
        }

        const extracted = extractJsonObject(safeText);
        if (!extracted) {
          if (!schemaRetried) {
            schemaRetried = true;
            messages.push({ role: 'assistant', content: safeText });
            messages.push({
              role: 'user',
              content:
                'Your response was not valid JSON. Reply ONLY with one valid JSON object matching the role schema.',
            });
            continue;
          }
          this.#event(s, 'error', { reason: 'MALFORMED_JSON_OUTPUT' });
          this.#finish(s, 'failed', 'malformed_output');
          return;
        }

        const check = validateStructuredResult(
          extracted,
          task.acceptanceCriteria.length,
          prompt.normalizedRole,
        );
        if (!check.ok) {
          if (!schemaRetried) {
            schemaRetried = true;
            messages.push({ role: 'assistant', content: safeText });
            messages.push({
              role: 'user',
              content: `Schema validation failed: ${check.reason}. Reply ONLY with valid JSON fixing this error.`,
            });
            continue;
          }
          this.#event(s, 'error', { reason: 'SCHEMA_VALIDATION_FAILED', detail: check.reason });
          this.#finish(s, 'failed', 'malformed_output');
          return;
        }

        await writeFileInRoot(s.workspaceDir, 'out/result.json', JSON.stringify(check.value), {
          mode: 0o644,
          mkdirs: true,
        });
        this.#finish(s, 'succeeded', null);
        return;
      }

      this.#event(s, 'error', { reason: 'MAX_TURNS_EXCEEDED' });
      this.#finish(s, 'failed', 'functional');
    } catch (err) {
      if (s.abort.signal.aborted || TERMINAL.has(s.state)) return;
      const code = (err as { code?: string; status?: number }).code ?? '';
      const status = (err as { status?: number }).status;
      if (status === 403 || code === 'FORBIDDEN') {
        this.#event(s, 'error', { reason: 'POLICY_DENIED' });
        this.#finish(s, 'failed', 'policy_denied');
      } else if (status === 408 || code === 'TIMEOUT') {
        this.#finish(s, 'timed_out', 'timeout');
      } else {
        this.#event(s, 'error', {
          reason: s.redactor.scrub((err as Error).message ?? 'LLM_ERROR').slice(0, 200),
        });
        this.#finish(s, 'failed', 'transient');
      }
    }
  }

  #get(sessionId: string): ModelApiSession {
    const s = this.#sessions.get(sessionId);
    if (!s) throw new HarnessError('UNKNOWN_SESSION');
    return s;
  }

  #touch(s: ModelApiSession): void {
    s.updatedAt = new Date().toISOString();
    const w = s.waiters.splice(0);
    for (const fn of w) fn();
  }

  #event(s: ModelApiSession, kind: AgentEventKind, data: Record<string, unknown>): void {
    s.events.push({
      cursor: String(s.events.length + 1),
      sessionId: s.session.sessionId,
      kind,
      at: new Date().toISOString(),
      data,
    });
    this.#touch(s);
  }

  #finish(s: ModelApiSession, status: AgentResult['status'], errorClass: ErrorClass | null): void {
    if (TERMINAL.has(s.state)) return;
    if (s.deadlineTimer) clearTimeout(s.deadlineTimer);
    s.deadlineTimer = null;
    s.status = status;
    s.errorClass = errorClass;
    s.state = status === 'succeeded' ? 'completed' : status === 'timed_out' ? 'timed_out' : status;
    this.#event(s, 'status', { phase: 'ended', status, errorClass });
    this.#touch(s);
  }
}
