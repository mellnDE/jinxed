import { createHash } from 'node:crypto';
import type pg from 'pg';
import type { JsMsg } from 'nats';
import { EventEnvelope, isValid } from '@jinxed/contracts';
import { withScope } from '@jinxed/persistence';
import { SYSTEM_PRINCIPAL_ID, type EngineScope } from '@jinxed/task-engine';
import type { Logger } from '@jinxed/observability';
import { ensureConsumer, parseCanonical, type Bus } from './bus';

/**
 * Idempotent JetStream consumer (ADR-0004). For every delivered message:
 *  1. the subject must be `<prefix>.<org>.<project>.<stream>`; the envelope must validate against the frozen v1
 *     `EventEnvelope` contract and name the SAME org/project as the subject and eventId = Nats-Msg-Id — otherwise it is
 *     dead-lettered (forged/misrouted scope is never processed); the event type must belong to the subject's
 *     stream (TYPE_STREAM_MISMATCH otherwise);
 *  2. in ONE transaction under that project's RLS scope (system principal): insert (consumer, eventId) into
 *     jinxed.inbox_dedup — if it already exists the message is a duplicate and the effect is skipped — then run the
 *     handler's effect; COMMIT; then ack.
 * A crash between COMMIT and ack redelivers the message; the inbox row makes the redelivery a no-op. Handler failures
 * are nak'ed with exponential backoff; after `maxDeliver` deliveries the message is dead-lettered and terminated.
 */
export type Handler = (s: EngineScope, envelope: EventEnvelope) => Promise<void>;

export interface ConsumerHooks {
  /** Test-only fault injection: after the effect committed, before the ack. */
  afterCommit?: (eventId: string) => void | Promise<void>;
}

export interface InboxConsumerOptions {
  name: string;
  /**
   * WP-05 (G05 obligation 2): the restricted connection used to PULL and ack (runtime consumer identity, pull rights
   * only on its own durables). The constructor's `bus` (control identity) only creates/updates the durable consumer.
   * Absent → pulls on `bus` (test harness identities only; the control identity has no pull rights).
   */
  pullBus?: Bus;
  filter: string;
  handler: Handler;
  maxDeliver?: number;
  ackWaitMs?: number;
  baseBackoffMs?: number;
  hooks?: ConsumerHooks;
  logger?: Logger;
}

export type ProcessOutcome = 'processed' | 'duplicate' | 'dead_lettered' | 'retry' | 'rejected';

const NAME_RE = /^[a-z][a-z0-9-]{1,62}$/;

export class InboxConsumer {
  readonly name: string;
  readonly #maxDeliver: number;
  readonly #ackWait: number;
  readonly #base: number;
  #running = false;
  #loop: Promise<void> | null = null;

  constructor(
    private readonly pool: pg.Pool,
    private readonly bus: Bus,
    private readonly opts: InboxConsumerOptions,
  ) {
    if (typeof opts.name !== 'string' || !NAME_RE.test(opts.name))
      throw new Error('invalid consumer name');
    this.name = opts.name;
    this.#maxDeliver = opts.maxDeliver ?? 5;
    this.#ackWait = opts.ackWaitMs ?? 30_000;
    this.#base = opts.baseBackoffMs ?? 1000;
  }

  async ensure(): Promise<void> {
    await ensureConsumer(this.bus, {
      durable: this.name,
      filter: this.opts.filter,
      // One more than our own dead-letter threshold so the server never drops a message silently.
      maxDeliver: this.#maxDeliver + 1,
      ackWaitMs: this.#ackWait,
    });
  }

  /** Pulls and processes up to `max` messages (waits at most `expiresMs`). Returns the outcomes. */
  async runOnce(max = 50, expiresMs = 1000): Promise<ProcessOutcome[]> {
    const b = this.opts.pullBus ?? this.bus;
    const c = await b.js.consumers.get(b.cfg.streamName, this.name);
    // JetStream requires a pull expiry of at least 1s.
    const msgs = await c.fetch({ max_messages: max, expires: Math.max(1000, expiresMs) });
    const out: ProcessOutcome[] = [];
    for await (const m of msgs) out.push(await this.process(m));
    return out;
  }

  start(pollMs = 250): void {
    if (this.#running) return;
    this.#running = true;
    this.#loop = (async () => {
      while (this.#running) {
        try {
          const n = await this.runOnce(50, 1000);
          if (n.length === 0) await new Promise((r) => setTimeout(r, pollMs));
        } catch (err) {
          this.opts.logger?.warn('consumer.loop_error', { consumer: this.name, err });
          await new Promise((r) => setTimeout(r, Math.max(pollMs, 1000)));
        }
      }
    })();
  }

  async stop(): Promise<void> {
    this.#running = false;
    await this.#loop;
  }

  async process(m: JsMsg): Promise<ProcessOutcome> {
    const scope = parseCanonical(m.subject, this.bus.cfg.prefix);
    if (!scope) {
      // Not attributable to a project (only a credentialed control-plane client could publish this): drop + log.
      this.opts.logger?.error('consumer.unattributable_subject', {
        consumer: this.name,
        seq: m.seq,
      });
      m.term('invalid subject');
      return 'rejected';
    }
    let envelope: unknown;
    try {
      envelope = JSON.parse(new TextDecoder().decode(m.data));
    } catch {
      envelope = null;
    }
    const msgId = m.headers?.get('Nats-Msg-Id') ?? '';
    const digest = createHash('sha256').update(m.data).digest('hex');
    if (!isValid(EventEnvelope, envelope)) {
      return this.#deadLetter(m, scope, null, 'INVALID_ENVELOPE', digest);
    }
    const env = envelope as EventEnvelope;
    if (
      env.organizationId !== scope.organizationId ||
      env.projectId !== scope.projectId ||
      env.eventId !== msgId
    ) {
      return this.#deadLetter(m, scope, null, 'SCOPE_MISMATCH', digest);
    }
    // The event type must belong to the stream it arrived on (task.* on .task, message.* on .message, …).
    if (env.type.split('.')[0] !== scope.stream) {
      return this.#deadLetter(m, scope, null, 'TYPE_STREAM_MISMATCH', digest);
    }
    try {
      const fresh = await withScope(
        this.pool,
        {
          principalId: SYSTEM_PRINCIPAL_ID,
          organizationId: scope.organizationId,
          projectIds: [scope.projectId],
        },
        async (q) => {
          const ins = await q.query(
            `INSERT INTO jinxed.inbox_dedup (consumer, message_id, organization_id, project_id)
             VALUES ($1, $2, $3, $4) ON CONFLICT (consumer, organization_id, project_id, message_id) DO NOTHING`,
            [this.name, env.eventId, scope.organizationId, scope.projectId],
          );
          if (ins.rowCount !== 1) return false;
          await this.opts.handler(
            {
              q,
              organizationId: scope.organizationId,
              projectId: scope.projectId,
              actorId: SYSTEM_PRINCIPAL_ID,
              correlationId: env.correlationId,
            },
            env,
          );
          return true;
        },
      );
      await this.opts.hooks?.afterCommit?.(env.eventId);
      m.ack();
      return fresh ? 'processed' : 'duplicate';
    } catch (err) {
      const deliveries = m.info.redeliveryCount;
      this.opts.logger?.warn('consumer.handler_failed', {
        consumer: this.name,
        eventId: env.eventId,
        deliveries,
        err,
      });
      if (deliveries >= this.#maxDeliver) {
        return this.#deadLetter(m, scope, env.eventId, 'HANDLER_FAILED', digest);
      }
      m.nak(Math.min(this.#base * 2 ** (deliveries - 1), 60_000));
      return 'retry';
    }
  }

  async #deadLetter(
    m: JsMsg,
    scope: { organizationId: string; projectId: string },
    eventId: string | null,
    reason: string,
    digest: string,
  ): Promise<ProcessOutcome> {
    try {
      await withScope(
        this.pool,
        {
          principalId: SYSTEM_PRINCIPAL_ID,
          organizationId: scope.organizationId,
          projectIds: [scope.projectId],
        },
        (q) =>
          q.query(
            `INSERT INTO jinxed.dead_letters (organization_id, project_id, source, consumer, message_id, subject, reason,
               deliveries, envelope_digest)
             VALUES ($1, $2, 'consumer', $3, $4, $5, $6, $7, $8) ON CONFLICT DO NOTHING`,
            [
              scope.organizationId,
              scope.projectId,
              this.name,
              eventId,
              m.subject.slice(0, 300),
              reason,
              m.info.redeliveryCount,
              digest,
            ],
          ),
      );
    } catch (err) {
      // e.g. the subject names a project that does not exist: nothing to attribute it to.
      this.opts.logger?.error('consumer.dead_letter_failed', { consumer: this.name, reason, err });
    }
    m.term(reason);
    return 'dead_lettered';
  }
}
