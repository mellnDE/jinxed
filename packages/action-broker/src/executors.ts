import { createHmac } from 'node:crypto';
import { JinxedError } from '@jinxed/contracts';
import type { Queryable } from '@jinxed/persistence';
import { resolveRegistered, type SecretBroker } from '@jinxed/secret-broker';
import { commitUsage, reserve, type BudgetAmounts } from '@jinxed/task-engine';

/**
 * Executors are the ONLY code that performs a side effect, and only after the broker has re-checked policy, kill
 * switch, lease and approval in the same transaction. WP-03 registers exclusively internal and FAKE executors:
 * there is no real harness and no real external write before G03 (spec §18 WP-03). The registry is frozen; an
 * action without an executor is refused (EXECUTOR_UNAVAILABLE), never routed elsewhere.
 */
export interface ExecutorContext {
  q: Queryable;
  organizationId: string;
  projectId: string;
  principalId: string;
  action: string;
  resourceId: string;
  payload: Record<string, unknown>;
  payloadHash: string;
  idempotencyKey: string;
  secrets: SecretBroker;
  /** WP-04: task + attempt of a task-bound action (attempt only with a valid lease of the caller). */
  taskId?: string | null;
  attemptId?: string | null;
  /** WP-10: the resource version the request (and any approval) is bound to, e.g. the expected PR head SHA. */
  resourceVersion?: string | null;
  /** WP-10: principal kind and roles (executors re-check e.g. that only humans merge). */
  principalKind?: string;
  correlationId?: string | null;
}

/**
 * WP-10: an executor's REFUSAL — a precondition re-checked right before the side effect no longer holds (merge gate,
 * stale head, provider refused / unavailable). The broker rolls the executor back and records an audited DENY with
 * this reason code (fail closed, like BUDGET_EXCEEDED); nothing was executed.
 */
export class ExecutorRefusal extends Error {
  constructor(
    readonly reason: string,
    message = 'executor refused the action',
    readonly details: Record<string, unknown> = {},
  ) {
    super(message);
    this.name = 'ExecutorRefusal';
  }
}
export const isExecutorRefusal = (e: unknown): e is ExecutorRefusal => e instanceof ExecutorRefusal;

/**
 * WP-10: actions that a deployment may route to injected provider executors (BrokerDeps.executors). Built-in
 * executors can never be replaced, and nothing outside these families can be injected.
 */
export const INJECTABLE_ACTION_RE = /^(git|issue|pr|review|release)\.[a-z_.]+$/;

export interface Executor {
  readonly id: string;
  run(ctx: ExecutorContext): Promise<Record<string, unknown>>;
}

const noop: Executor = Object.freeze({
  id: 'internal.noop',
  async run() {
    return { ok: true };
  },
});

const SECRET_NAME_RE = /^[a-z0-9][a-z0-9-]{1,62}$/; // secret-scan:allow regex source, not a credential

/**
 * FAKE external write: records what it "wrote" to jinxed.fake_external_writes. If the payload names a project secret
 * reference (`secretName`), the credential is resolved through the Secret Broker as a short-lived, purpose-bound
 * handle and only an HMAC proof over the payload digest is stored — the material never reaches the DB, the result,
 * logs or audit (leak tests scan for the canary).
 */
const fakeExternalWrite: Executor = Object.freeze({
  id: 'fake.external_write',
  async run(c: ExecutorContext) {
    let proof: string | null = null;
    const secretName = c.payload['secretName'];
    if (secretName !== undefined) {
      if (typeof secretName !== 'string' || !SECRET_NAME_RE.test(secretName)) {
        throw new JinxedError('VALIDATION_ERROR', 'invalid secretName');
      }
      const r = await c.q.query<{
        ref: string;
        organization_id: string;
        project_id: string;
        purposes: string[];
      }>(
        `SELECT ref, organization_id, project_id, purposes FROM jinxed.secret_refs
         WHERE organization_id = $1 AND project_id = $2 AND name = $3`,
        [c.organizationId, c.projectId, secretName],
      );
      const row = r.rows[0];
      if (!row) {
        throw new JinxedError('FORBIDDEN', 'secret not available for this purpose/scope', {
          reason: 'UNKNOWN_REF',
        });
      }
      const handle = await resolveRegistered(
        c.secrets,
        {
          ref: row.ref,
          organizationId: row.organization_id,
          projectId: row.project_id,
          purposes: row.purposes,
        },
        'fake.external_write',
        { organizationId: c.organizationId, projectId: c.projectId, principalId: c.principalId },
      );
      try {
        proof = handle.use('fake.external_write', (m) =>
          createHmac('sha256', m).update(c.payloadHash).digest('hex'),
        );
      } finally {
        await c.secrets.revoke(handle.handleId);
      }
    }
    const w = await c.q.query<{ id: string }>(
      `INSERT INTO jinxed.fake_external_writes
         (organization_id, project_id, execution_key, target, payload_digest, credential_proof)
       VALUES ($1, $2, $3, $4, $5, $6) RETURNING id`,
      [c.organizationId, c.projectId, c.idempotencyKey, c.resourceId, c.payloadHash, proof],
    );
    return { fakeWriteId: w.rows[0]!.id, target: c.resourceId, credentialUsed: proof !== null };
  },
});

/**
 * FAKE model invocation (WP-04 fake usage accounting, §7.2). No provider is called. Before the "call" the worst case
 * (`maxTokens`) is reserved atomically on the TASK budget — the hard limit refuses it under any concurrency
 * (BUDGET_EXCEEDED, no side effect). Afterwards the deterministic fake usage is committed and the rest released; with
 * `unknownUsage` nothing is invented: the full reservation is charged (usage_known = false). Fake mode costs 0.
 */
const fakeModelInvoke: Executor = Object.freeze({
  id: 'fake.model.invoke',
  async run(c: ExecutorContext) {
    if (!c.taskId || !c.attemptId) {
      throw new JinxedError('VALIDATION_ERROR', 'fake.model.invoke requires a task lease');
    }
    const maxTokens = c.payload['maxTokens'];
    const prompt = c.payload['prompt'];
    const unknownUsage = c.payload['unknownUsage'] === true;
    if (
      !Number.isInteger(maxTokens) ||
      (maxTokens as number) < 1 ||
      (maxTokens as number) > 100_000
    ) {
      throw new JinxedError('VALIDATION_ERROR', 'maxTokens must be an integer 1..100000');
    }
    if (typeof prompt !== 'string' || prompt.length > 20_000) {
      throw new JinxedError(
        'VALIDATION_ERROR',
        'prompt must be a string of at most 20000 characters',
      );
    }
    const t = await c.q.query<{ budget_id: string }>(
      'SELECT budget_id FROM jinxed.tasks WHERE organization_id = $1 AND project_id = $2 AND id = $3',
      [c.organizationId, c.projectId, c.taskId],
    );
    if (!t.rows[0]) throw new JinxedError('NOT_FOUND', 'not found');
    const s = {
      q: c.q,
      organizationId: c.organizationId,
      projectId: c.projectId,
      actorId: c.principalId,
    };
    const reservation = await reserve(s, {
      budgetId: t.rows[0].budget_id,
      amount: { tokens: maxTokens as number, costMicros: 0 },
      taskId: c.taskId,
      attemptId: c.attemptId,
      idempotencyKey: c.idempotencyKey,
    });
    const actual: BudgetAmounts | null = unknownUsage
      ? null
      : { tokens: Math.min(maxTokens as number, Math.ceil(prompt.length / 4) + 16), costMicros: 0 };
    const settled = await commitUsage(s, reservation, actual, {
      source: 'fake',
      taskId: c.taskId,
      attemptId: c.attemptId,
    });
    return {
      fake: true,
      output: 'FAKE completion (no model was called)',
      usage: {
        estimatedTokens: maxTokens,
        chargedTokens: settled.chargedTokens,
        chargedCostMicros: settled.chargedCostMicros,
        usageKnown: settled.usageKnown,
      },
    };
  },
});

export const EXECUTORS: Readonly<Record<string, Executor>> = Object.freeze({
  'internal.noop': noop,
  'fake.external_write': fakeExternalWrite,
  'fake.model.invoke': fakeModelInvoke,
});

export const executorFor = (
  action: string,
  injected: Readonly<Record<string, Executor>> = {},
): Executor | undefined =>
  Object.hasOwn(EXECUTORS, action)
    ? EXECUTORS[action]
    : INJECTABLE_ACTION_RE.test(action) && Object.hasOwn(injected, action)
      ? injected[action]
      : undefined;

/** Validates an injected executor map (constructor of the broker): fail fast on overrides / foreign actions. */
export function checkInjectedExecutors(
  m: Readonly<Record<string, Executor>>,
): Readonly<Record<string, Executor>> {
  for (const k of Object.keys(m)) {
    if (Object.hasOwn(EXECUTORS, k) || !INJECTABLE_ACTION_RE.test(k)) {
      throw new Error(`executor for ${k} cannot be injected`);
    }
  }
  return Object.freeze({ ...m });
}
