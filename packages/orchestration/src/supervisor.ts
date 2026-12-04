import type pg from 'pg';
import { withScope } from '@jinxed/persistence';
import type { Logger } from '@jinxed/observability';
import { SYSTEM_PRINCIPAL_ID } from '@jinxed/task-engine';
import type { OrchestrationService } from './service';
import { type OrchestrationTickResult } from './service';

/**
 * Global Supervisor (REQ-020, WP-07). It sees ONLY authorised metadata: per-project counts, lifecycle and kill-switch
 * state from the system-only definer `jinxed.supervisor_project_overview()` — never project names, goals, plans,
 * questions, results or messages (it has no project scope; RLS hides all project content from it). It decides
 * nothing about project content; it only schedules each project's own orchestration in that project's OWN scope.
 */
export interface ProjectOverview {
  organizationId: string;
  projectId: string;
  lifecycle: string;
  killSwitchEngaged: boolean;
  openRequests: number;
  plansUnderReview: number;
  plansEscalated: number;
  plansNeedingInput: number;
  activeInstances: number;
}

export const SUPERVISOR_OVERVIEW_FIELDS: readonly (keyof ProjectOverview)[] = [
  'organizationId',
  'projectId',
  'lifecycle',
  'killSwitchEngaged',
  'openRequests',
  'plansUnderReview',
  'plansEscalated',
  'plansNeedingInput',
  'activeInstances',
];

export class GlobalSupervisor {
  constructor(private readonly pool: pg.Pool) {}

  async overview(): Promise<ProjectOverview[]> {
    return withScope(this.pool, { principalId: SYSTEM_PRINCIPAL_ID }, async (q) =>
      (
        await q.query<{
          o_organization_id: string;
          o_project_id: string;
          o_lifecycle: string;
          o_kill_switch: boolean;
          o_open_requests: number;
          o_plans_under_review: number;
          o_plans_escalated: number;
          o_plans_needs_input: number;
          o_active_instances: number;
        }>('SELECT * FROM jinxed.supervisor_project_overview()')
      ).rows.map((r) => ({
        organizationId: r.o_organization_id,
        projectId: r.o_project_id,
        lifecycle: r.o_lifecycle,
        killSwitchEngaged: r.o_kill_switch,
        openRequests: r.o_open_requests,
        plansUnderReview: r.o_plans_under_review,
        plansEscalated: r.o_plans_escalated,
        plansNeedingInput: r.o_plans_needs_input,
        activeInstances: r.o_active_instances,
      })),
    );
  }

  /** Projects with orchestration work (ids only; ACTIVE, kill switch released). */
  async dueProjects(limit = 200): Promise<{ organizationId: string; projectId: string }[]> {
    return withScope(this.pool, { principalId: SYSTEM_PRINCIPAL_ID }, async (q) =>
      (
        await q.query<{ o_organization_id: string; o_project_id: string }>(
          'SELECT o_organization_id, o_project_id FROM jinxed.orchestration_due_projects($1)',
          [limit],
        )
      ).rows.map((r) => ({ organizationId: r.o_organization_id, projectId: r.o_project_id })),
    );
  }
}

export interface OrchestrationLoopReport {
  projects: number;
  failedProjects: number;
  totals: OrchestrationTickResult;
}

/**
 * Orchestration control loop (scheduler process). State lives only in the database: every tick re-derives the work
 * from the rows, so a crash/restart at any point resumes from the last committed state (plans, reviews, questions).
 * One failing project never blocks the others.
 */
export class OrchestrationLoop {
  #timer: NodeJS.Timeout | null = null;
  #busy = false;
  readonly supervisor: GlobalSupervisor;

  constructor(
    private readonly pool: pg.Pool,
    private readonly service: OrchestrationService,
    private readonly opts: { logger?: Logger; projectLimit?: number } = {},
  ) {
    this.supervisor = new GlobalSupervisor(pool);
  }

  async tickOnce(): Promise<OrchestrationLoopReport> {
    const totals: OrchestrationTickResult = {
      requests: 0,
      rejected: 0,
      questions: 0,
      underReview: 0,
      approved: 0,
      vetoed: 0,
      escalated: 0,
      materialized: 0,
      resumed: 0,
      skipped: 0,
    };
    const projects = await this.supervisor.dueProjects(this.opts.projectLimit ?? 200);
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
        for (const k of Object.keys(totals) as (keyof OrchestrationTickResult)[]) totals[k] += r[k];
      } catch (err) {
        failedProjects++;
        this.opts.logger?.warn('orchestration.project_failed', { projectId: p.projectId, err });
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
          if (r.projects > 0) this.opts.logger?.info('orchestration.tick', { ...r });
        })
        .catch((err) => this.opts.logger?.error('orchestration.tick_failed', { err }))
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
