import type pg from 'pg';
import { headers as natsHeaders } from 'nats';
import { withScope } from '@jinxed/persistence';
import { SYSTEM_PRINCIPAL_ID } from '@jinxed/task-engine';
import type { Logger } from '@jinxed/observability';
import { toBusSubject, type Bus } from './bus';

/**
 * Outbox relay (ADR-0004). Runs as the system principal, ONE project scope per transaction (RLS applies).
 *
 *   SELECT pending rows FOR UPDATE SKIP LOCKED → publish each with Nats-Msg-Id = outbox.id → mark PUBLISHED → COMMIT
 *
 * Crash after the state change committed but before publish: the row is still PENDING and is published by the next
 * relay run (T-007). Crash after publish but before COMMIT: the row is published again; JetStream drops it inside the
 * duplicate window (same msg id) and consumers dedupe via the inbox beyond it — at-least-once delivery, exactly-once
 * EFFECT. Publish failures back off exponentially; after `maxAttempts` the row is DEAD and recorded as dead letter.
 */
export interface RelayHooks {
  /** Test-only fault injection point (chaos tests kill the process here). Never set in production code paths. */
  afterPublish?: (outboxId: string) => void | Promise<void>;
}

export interface RelayOptions {
  batchSize?: number;
  maxAttempts?: number;
  baseBackoffMs?: number;
  publishTimeoutMs?: number;
  hooks?: RelayHooks;
  logger?: Logger;
}

interface OutboxRow {
  id: string;
  subject: string;
  envelope: Record<string, unknown>;
  attempts: number;
}

export class OutboxRelay {
  readonly #batch: number;
  readonly #maxAttempts: number;
  readonly #base: number;
  readonly #timeout: number;
  constructor(
    private readonly pool: pg.Pool,
    private readonly bus: Bus,
    private readonly opts: RelayOptions = {},
  ) {
    this.#batch = opts.batchSize ?? 100;
    this.#maxAttempts = opts.maxAttempts ?? 10;
    this.#base = opts.baseBackoffMs ?? 500;
    this.#timeout = opts.publishTimeoutMs ?? 5000;
  }

  /** Relays due outbox rows of one project; returns how many were published. */
  async relayProject(organizationId: string, projectId: string): Promise<number> {
    return withScope(
      this.pool,
      { principalId: SYSTEM_PRINCIPAL_ID, organizationId, projectIds: [projectId] },
      async (q) => {
        const rows = (
          await q.query<OutboxRow>(
            `SELECT id, subject, envelope, attempts FROM jinxed.outbox
             WHERE organization_id = $1 AND project_id = $2 AND status = 'PENDING' AND next_attempt_at <= now()
             ORDER BY created_at, id LIMIT $3 FOR UPDATE SKIP LOCKED`,
            [organizationId, projectId, this.#batch],
          )
        ).rows;
        let published = 0;
        for (const row of rows) {
          try {
            const h = natsHeaders();
            h.set('Jinxed-Event-Type', String(row.envelope.type ?? ''));
            await this.bus.js.publish(
              toBusSubject(this.bus.cfg, row.subject),
              JSON.stringify(row.envelope),
              { msgID: row.id, timeout: this.#timeout, headers: h },
            );
            await this.opts.hooks?.afterPublish?.(row.id);
            await q.query(
              `UPDATE jinxed.outbox SET status = 'PUBLISHED', published_at = now(), attempts = attempts + 1,
                 last_error = NULL
               WHERE organization_id = $1 AND project_id = $2 AND id = $3`,
              [organizationId, projectId, row.id],
            );
            published++;
          } catch (err) {
            const attempts = row.attempts + 1;
            const dead = attempts >= this.#maxAttempts;
            const message = String((err as Error)?.message ?? 'publish failed').slice(0, 200);
            this.opts.logger?.warn('outbox.publish_failed', { outboxId: row.id, attempts, dead });
            await q.query(
              `UPDATE jinxed.outbox SET attempts = $4, last_error = $5, status = $6,
                 next_attempt_at = now() + make_interval(secs => $7)
               WHERE organization_id = $1 AND project_id = $2 AND id = $3`,
              [
                organizationId,
                projectId,
                row.id,
                attempts,
                message,
                dead ? 'DEAD' : 'PENDING',
                Math.min((this.#base * 2 ** (attempts - 1)) / 1000, 300),
              ],
            );
            if (dead) {
              await q.query(
                `INSERT INTO jinxed.dead_letters (organization_id, project_id, source, message_id, subject, reason,
                   deliveries)
                 VALUES ($1, $2, 'relay', $3, $4, 'PUBLISH_FAILED', $5)
                 ON CONFLICT DO NOTHING`,
                [organizationId, projectId, row.id, row.subject, attempts],
              );
            }
          }
        }
        return published;
      },
    );
  }

  /**
   * DLQ runbook helper: puts a DEAD outbox row back to PENDING (attempts reset) and resolves its dead letter.
   * Runs under the caller's (operator's) scope.
   */
  static async requeueDead(
    pool: pg.Pool,
    scope: { principalId: string; organizationId: string; projectId: string },
    outboxId: string,
  ): Promise<boolean> {
    return withScope(
      pool,
      {
        principalId: scope.principalId,
        organizationId: scope.organizationId,
        projectIds: [scope.projectId],
      },
      async (q) => {
        const r = await q.query(
          `UPDATE jinxed.outbox SET status = 'PENDING', attempts = 0, next_attempt_at = now(), last_error = NULL
           WHERE organization_id = $1 AND project_id = $2 AND id = $3 AND status = 'DEAD'`,
          [scope.organizationId, scope.projectId, outboxId],
        );
        await q.query(
          `UPDATE jinxed.dead_letters SET resolved_at = now(), resolved_by = $4
           WHERE organization_id = $1 AND project_id = $2 AND source = 'relay' AND message_id = $3
             AND resolved_at IS NULL`,
          [scope.organizationId, scope.projectId, outboxId, scope.principalId],
        );
        return r.rowCount === 1;
      },
    );
  }
}
