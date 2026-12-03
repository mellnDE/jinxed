import { createHmac } from 'node:crypto';
import { JinxedError } from '@jinxed/contracts';
import type { Queryable } from '@jinxed/persistence';
import { resolveRegistered, type SecretBroker } from '@jinxed/secret-broker';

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
}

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

export const EXECUTORS: Readonly<Record<string, Executor>> = Object.freeze({
  'internal.noop': noop,
  'fake.external_write': fakeExternalWrite,
});

export const executorFor = (action: string): Executor | undefined =>
  Object.hasOwn(EXECUTORS, action) ? EXECUTORS[action] : undefined;
