import type pg from 'pg';
import { withScope } from '@jinxed/persistence';
import { SYSTEM_PRINCIPAL_ID, type TaskEngine, type TickResult } from '@jinxed/task-engine';
import type { Logger } from '@jinxed/observability';
import type { OutboxRelay } from './relay';

/**
 * Scheduler control loop (WP-04). Discovers projects with due work through the single cross-project read
 * `jinxed.scheduler_due_projects()` (SECURITY DEFINER, system principal only, ids only), then works on each project in
 * its OWN RLS scope: reconcile (lease expiry, deadlines, promotion, deterministic acceptance, message TTL) and relay
 * its outbox. Every step is idempotent, so a crash or restart at any point is recovered by the next tick (T-007).
 * One failing project never blocks the others (per-project error isolation, round-robin order by id); within a
 * project, one failing item never blocks the tick (savepoints) and a failing tick never blocks the relay.
 */
export interface SchedulerTickReport {
  projects: number;
  published: number;
  failedProjects: number;
  totals: TickResult;
}

export class SchedulerLoop {
  #timer: NodeJS.Timeout | null = null;
  #busy = false;

  constructor(
    private readonly pool: pg.Pool,
    private readonly engine: TaskEngine,
    private readonly relay: OutboxRelay | null,
    private readonly opts: { logger?: Logger; projectLimit?: number } = {},
  ) {}

  async dueProjects(): Promise<{ organizationId: string; projectId: string }[]> {
    return withScope(this.pool, { principalId: SYSTEM_PRINCIPAL_ID }, async (q) =>
      (
        await q.query<{ o_organization_id: string; o_project_id: string }>(
          'SELECT o_organization_id, o_project_id FROM jinxed.scheduler_due_projects($1)',
          [this.opts.projectLimit ?? 200],
        )
      ).rows.map((r) => ({ organizationId: r.o_organization_id, projectId: r.o_project_id })),
    );
  }

  async tickOnce(): Promise<SchedulerTickReport> {
    const totals: TickResult = {
      expiredLeases: 0,
      timedOut: 0,
      budgetFailed: 0,
      retryExhausted: 0,
      orphanedAttempts: 0,
      promoted: 0,
      blocked: 0,
      verified: 0,
      completed: 0,
      expiredMessages: 0,
      skipped: 0,
    };
    const projects = await this.dueProjects();
    let published = 0;
    let failedProjects = 0;
    for (const p of projects) {
      try {
        const r = await withScope(
          this.pool,
          {
            principalId: SYSTEM_PRINCIPAL_ID,
            organizationId: p.organizationId,
            projectIds: [p.projectId],
          },
          (q) =>
            this.engine.tick({
              q,
              organizationId: p.organizationId,
              projectId: p.projectId,
              actorId: SYSTEM_PRINCIPAL_ID,
            }),
        );
        for (const k of Object.keys(totals) as (keyof TickResult)[]) totals[k] += r[k];
      } catch (err) {
        failedProjects++;
        this.opts.logger?.warn('scheduler.project_failed', { projectId: p.projectId, err });
      }
      // The relay runs independently of the reconcile result: a project whose tick failed still publishes the
      // events that were already committed (review round 1, MAJOR 2c).
      if (this.relay) {
        try {
          published += await this.relay.relayProject(p.organizationId, p.projectId);
        } catch (err) {
          failedProjects++;
          this.opts.logger?.warn('scheduler.relay_failed', { projectId: p.projectId, err });
        }
      }
    }
    return { projects: projects.length, published, failedProjects, totals };
  }

  start(intervalMs: number): void {
    if (this.#timer) return;
    this.#timer = setInterval(() => {
      if (this.#busy) return;
      this.#busy = true;
      this.tickOnce()
        .then((r) => {
          if (r.projects > 0) this.opts.logger?.info('scheduler.tick', { ...r });
        })
        .catch((err) => this.opts.logger?.error('scheduler.tick_failed', { err }))
        .finally(() => {
          this.#busy = false;
        });
    }, intervalMs);
  }

  async stop(): Promise<void> {
    if (this.#timer) clearInterval(this.#timer);
    this.#timer = null;
    while (this.#busy) await new Promise((r) => setTimeout(r, 20));
  }
}
