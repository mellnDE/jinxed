import type { EventEnvelope } from '@jinxed/contracts';
import { markDelivered, type EngineScope } from '@jinxed/task-engine';

/**
 * Consumer effects (WP-04). Both run inside the consumer's inbox transaction under the event's project scope.
 *
 * task-projection: maintains jinxed.task_state_counts (tasks per state). The increment is deliberately NOT
 * idempotent on its own — duplicate deliveries are neutralised by the inbox, which the chaos tests verify by
 * comparing the read model with the canonical tasks table.
 */
export async function taskProjection(s: EngineScope, e: EventEnvelope): Promise<void> {
  if (e.type !== 'task.state_changed') return;
  const p = e.payload as { from?: unknown; to?: unknown };
  const bump = async (state: unknown, delta: number) => {
    if (typeof state !== 'string' || !/^[A-Z_]{3,20}$/.test(state)) return;
    await s.q.query(
      `INSERT INTO jinxed.task_state_counts (organization_id, project_id, state, n) VALUES ($1, $2, $3, $4)
       ON CONFLICT (organization_id, project_id, state) DO UPDATE SET n = jinxed.task_state_counts.n + $4`,
      [s.organizationId, s.projectId, state, delta],
    );
  };
  await bump(p.from, -1);
  await bump(p.to, 1);
}

/** message-delivery: QUEUED → DELIVERED for the addressed message (state-guarded, idempotent anyway). */
export async function messageDelivery(s: EngineScope, e: EventEnvelope): Promise<void> {
  if (e.type !== 'message.delivery_changed') return;
  const p = e.payload as { messageId?: unknown; status?: unknown };
  if (p.status !== 'QUEUED' || typeof p.messageId !== 'string') return;
  await markDelivered(s, p.messageId);
}
