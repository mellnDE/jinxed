import type pg from 'pg';
import type { Logger } from '@jinxed/observability';
import { withScope } from '@jinxed/persistence';
import { SYSTEM_PRINCIPAL_ID } from '@jinxed/task-engine';
import {
  emptyVerificationTick,
  type VerificationService,
  type VerificationTickResult,
} from './service';

export interface VerificationLoopReport {
  projects: number;
  failedProjects: number;
  totals: VerificationTickResult;
}

/**
 * Verification control loop (scheduler process, system principal). Every tick re-derives the work from the rows:
 * a crash or restart at any point resumes from the last committed state. One failing project never blocks others.
 */
export class VerificationLoop {
  #timer: NodeJS.Timeout | null = null;
  #busy = false;
  constructor(
    private readonly pool: pg.Pool,
    private readonly service: VerificationService,
    private readonly opts: { logger?: Logger; projectLimit?: number } = {},
  ) {}

  async dueProjects(limit = 200): Promise<{ organizationId: string; projectId: string }[]> {
    return withScope(this.pool, { principalId: SYSTEM_PRINCIPAL_ID }, async (q) =>
      (
        await q.query<{ o_organization_id: string; o_project_id: string }>(
          'SELECT o_organization_id, o_project_id FROM jinxed.verification_due_projects($1)',
          [limit],
        )
      ).rows.map((r) => ({ organizationId: r.o_organization_id, projectId: r.o_project_id })),
    );
  }

  async tickOnce(): Promise<VerificationLoopReport> {
    const totals = emptyVerificationTick();
    const projects = await this.dueProjects(this.opts.projectLimit ?? 200);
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
            this.service.tickProject({
              q,
              organizationId: p.organizationId,
              projectId: p.projectId,
              actorId: SYSTEM_PRINCIPAL_ID,
            }),
        );
        for (const k of Object.keys(totals) as (keyof VerificationTickResult)[]) totals[k] += r[k];
      } catch (err) {
        failedProjects++;
        this.opts.logger?.warn('verification.project_failed', { projectId: p.projectId, err });
      }
    }
    return { projects: projects.length, failedProjects, totals };
  }

  start(intervalMs: number): void {
    if (this.#timer) return;
    this.#timer = setInterval(() => {
      if (this.#busy) return;
      this.#busy = true;
      this.tickOnce()
        .then((r) => {
          if (r.totals.decided + r.totals.locked + r.totals.runsOpened > 0) {
            this.opts.logger?.info('verification.tick', { ...r });
          }
        })
        .catch((err) => this.opts.logger?.error('verification.tick_failed', { err }))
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
