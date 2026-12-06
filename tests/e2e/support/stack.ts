/**
 * G09 end-to-end stack: the REAL API (Fastify, dev authenticator — test profile only) on a socket, over a fresh,
 * migrated and seeded database on the compose Postgres, plus the production scheduler / verification / orchestration
 * loops and FAKE-harness workers in docker sandboxes. Nothing is mocked between the browser and the database.
 *
 * Started by Playwright as a webServer. A loopback-only control endpoint lets the suite start workers for a project
 * (workers are real enrolled processes, like `apps/worker`, but in-process here) and read DB-derived counts to
 * cross-check the Global Command Center. The stack never runs the NATS outbox relay (documented gap).
 */
import { chmod, mkdtemp, rm } from 'node:fs/promises';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import pg from 'pg';
import { join } from 'node:path';
import { SchedulerLoop } from '@jinxed/communication';
import { FakeHarness, prepareFakeAgentTools } from '@jinxed/harness-adapters';
import { OrchestrationLoop, OrchestrationService } from '@jinxed/orchestration';
import { TaskEngine } from '@jinxed/task-engine';
import { VerificationLoop, VerificationService } from '@jinxed/verification';
import {
  ContainerSandbox,
  HandleRegistry,
  WorkerAgent,
  WorkerGatewayClient,
  WorkspaceManager,
} from '@jinxed/worker-runtime';
import { createTestApi, SEED } from '../../support/api';

const API_PORT = Number(process.env.JINXED_E2E_API_PORT ?? 4610);
const CONTROL_PORT = Number(process.env.JINXED_E2E_CONTROL_PORT ?? 4612);

const api = await createTestApi({
  sse: { pollIntervalMs: 250, maxStreamMs: 10 * 60_000 },
  worker: { fetchAllowlist: ['docs.example.test'] },
});
const baseUrl = await api.app.listen({ port: API_PORT, host: '127.0.0.1' });
const root = await mkdtemp(join(tmpdir(), 'jinxed-e2e-'));
await chmod(root, 0o711);
const toolsDir = join(root, 'tools');
await prepareFakeAgentTools(toolsDir);

const abort = new AbortController();
const running: Promise<unknown>[] = [];
const agents: WorkerAgent[] = [];
const log = (msg: string, extra: Record<string, unknown> = {}) =>
  // stderr: piped into the Playwright output (stdout is ignored), so a stuck loop or worker is diagnosable.
  process.stderr.write(`${JSON.stringify({ at: new Date().toISOString(), msg, ...extra })}\n`);

// ------------------------------------------------------------------------------------------- production loops
const engine = new TaskEngine();
const scheduler = new SchedulerLoop(api.db.appPool, engine, null);
const verification = new VerificationLoop(api.db.appPool, new VerificationService({ engine }));
const orchestration = new OrchestrationLoop(api.db.appPool, new OrchestrationService({ engine }));
running.push(
  (async () => {
    while (!abort.signal.aborted) {
      for (const [name, loop] of [
        ['scheduler', scheduler],
        ['verification', verification],
        ['orchestration', orchestration],
      ] as const) {
        try {
          await loop.tickOnce();
        } catch (err) {
          log('loop.error', { loop: name, error: String(err) });
        }
      }
      await new Promise((r) => setTimeout(r, 300));
    }
  })(),
);

// ------------------------------------------------------------------------------------------------- workers
async function issue(projectId: string, servesRole?: 'co_orchestrator'): Promise<string> {
  const r = await api.as('alice').post(`/api/v1/projects/${projectId}/worker-enrollment-tokens`, {
    sandboxTier: 'container',
    ...(servesRole ? { servesRole } : {}),
  });
  if (r.statusCode !== 201) throw new Error(`token: ${r.statusCode} ${r.body}`);
  return r.json().token as string;
}

async function startWorker(token: string, name: string): Promise<string> {
  const client = new WorkerGatewayClient(baseUrl);
  const e = await client.enroll(token, name, { harness: 'fake' });
  const handles = new HandleRegistry();
  const workspaces = new WorkspaceManager(join(root, `ws-${e.workerId}`), {
    quotaBytes: 64 * 1024 * 1024,
  });
  await workspaces.init();
  const sandbox = new ContainerSandbox({ group: 'jinxed-e2e' });
  sandbox.bind?.(e.workerId);
  const agent = new WorkerAgent({
    client,
    organizationId: e.organizationId,
    harness: new FakeHarness({ sandbox, handles, toolsDir, limits: { wallMs: 20_000 } }),
    handles,
    workspaces,
    leaseTtlSeconds: 30,
    maxRunMs: 60_000,
    pollMs: 250,
    // attempt errors are otherwise swallowed by the run loop (a lost lease would only show as LOST after the TTL)
    logger: {
      info: (m, f) => log(m, { worker: name, ...f }),
      warn: (m, f) => log(m, { worker: name, ...f }),
      error: (m, f) => log(m, { worker: name, ...f }),
    },
  });
  agents.push(agent);
  running.push(agent.run(abort.signal).catch((err) => log('worker.error', { error: String(err) })));
  return e.workerId;
}

/**
 * Three general workers (any of them executes or reviews; the server keeps executor and reviewers apart, spec §9) and
 * one Co-Orchestrator worker. Names carry no role: which worker held which session is decided by the scheduler.
 */
async function startProjectWorkers(projectId: string): Promise<string[]> {
  const ids: string[] = [];
  for (let i = 0; i < 3; i++)
    ids.push(await startWorker(await issue(projectId), `e2e-worker-${i}`));
  ids.push(await startWorker(await issue(projectId, 'co_orchestrator'), 'e2e-co-orchestrator'));
  return ids;
}

// -------------------------------------------------------------------------------------------- control API
async function body(req: IncomingMessage): Promise<Record<string, unknown>> {
  let s = '';
  for await (const chunk of req) s += String(chunk);
  return s ? (JSON.parse(s) as Record<string, unknown>) : {};
}
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

async function counts(user: keyof typeof SEED.users) {
  const db = new pg.Client({ connectionString: api.db.adminUrl });
  await db.connect();
  try {
    const ids = (
      await db.query<{ project_id: string }>(
        `SELECT project_id FROM jinxed.project_memberships WHERE user_id = $1 AND revoked_at IS NULL`,
        [SEED.users[user].id],
      )
    ).rows.map((r) => r.project_id);
    const tasks = (
      await db.query<{ state: string; c: number }>(
        `SELECT state, count(*)::int AS c FROM jinxed.tasks WHERE project_id = ANY($1::uuid[]) GROUP BY state`,
        [ids],
      )
    ).rows;
    const active = (
      await db.query<{ c: number }>(
        `SELECT count(*)::int AS c FROM jinxed.projects WHERE id = ANY($1::uuid[]) AND lifecycle = 'ACTIVE'`,
        [ids],
      )
    ).rows[0]!.c;
    const approvals = (
      await db.query<{ c: number }>(
        `SELECT count(*)::int AS c FROM jinxed.approvals WHERE project_id = ANY($1::uuid[]) AND status = 'requested'
           AND expires_at > now()`,
        [ids],
      )
    ).rows[0]!.c;
    return {
      memberProjects: ids.length,
      activeProjects: active,
      tasks: Object.fromEntries(tasks.map((t) => [t.state, t.c])),
      openApprovals: approvals,
    };
  } finally {
    await db.end();
  }
}

const control = createServer((req: IncomingMessage, res: ServerResponse) => {
  const send = (status: number, json: unknown) => {
    res.writeHead(status, { 'content-type': 'application/json' });
    res.end(JSON.stringify(json));
  };
  void (async () => {
    try {
      const url = new URL(req.url ?? '/', 'http://control');
      if (req.method === 'GET' && url.pathname === '/ready')
        return send(200, { ready: true, api: baseUrl });
      if (req.method === 'POST' && url.pathname === '/workers') {
        const b = await body(req);
        if (typeof b.projectId !== 'string' || !UUID.test(b.projectId))
          return send(400, { error: 'projectId' });
        return send(201, { workerIds: await startProjectWorkers(b.projectId) });
      }
      if (req.method === 'GET' && url.pathname === '/counts') {
        const user = url.searchParams.get('user') ?? '';
        if (!Object.hasOwn(SEED.users, user)) return send(400, { error: 'user' });
        return send(200, await counts(user as keyof typeof SEED.users));
      }
      send(404, { error: 'not found' });
    } catch (err) {
      send(500, { error: String(err) });
    }
  })();
});
control.listen(CONTROL_PORT, '127.0.0.1');
log('e2e stack ready', { api: baseUrl, control: CONTROL_PORT, database: api.db.name });

// Diagnostics (WP-09 review round 2, m5): every attempt that ends LOST (lease expired without a report) is logged
// with its timing and worker while the stack runs, so a flake is diagnosable from the gate output.
const reported = new Set<string>();
async function reportLost() {
  const c = new pg.Client({ connectionString: api.db.adminUrl });
  try {
    await c.connect();
    const lost = await c.query<{ id: string }>(
      `SELECT a.id, a.zone, a.attempt_no, w.name AS worker, a.created_at, a.started_at, a.heartbeat_at,
              a.lease_expires_at, a.finished_at, a.failure_kind
         FROM jinxed.task_attempts a LEFT JOIN jinxed.workers w ON w.id = a.worker_id
        WHERE a.status = 'LOST' ORDER BY a.created_at`,
    );
    for (const r of lost.rows) {
      if (reported.has(r.id)) continue;
      reported.add(r.id);
      log('attempt.lost', r as unknown as Record<string, unknown>);
    }
  } catch (err) {
    log('attempt.lost_query_failed', { error: String(err) });
  } finally {
    await c.end().catch(() => undefined);
  }
}
// API errors (an unhandled 500 answers DEPENDENCY_UNAVAILABLE without detail) go to the gate output as well.
let apiLogsSeen = 0;
function reportApiErrors() {
  for (; apiLogsSeen < api.logs.length; apiLogsSeen++) {
    const l = api.logs[apiLogsSeen]!;
    if (l.level === 'error') log('api.error', l);
  }
}
const lostTimer = setInterval(() => {
  reportApiErrors();
  void reportLost();
}, 2_000);

let closing = false;
async function shutdown() {
  if (closing) return;
  closing = true;
  abort.abort();
  clearInterval(lostTimer);
  for (const a of agents) a.stop();
  control.close();
  await Promise.race([Promise.allSettled(running), new Promise((r) => setTimeout(r, 10_000))]);
  reportApiErrors();
  await reportLost();
  await api.close();
  await new WorkspaceManager(root).init().catch(() => undefined);
  await rm(root, { recursive: true, force: true });
  process.exit(0);
}
process.on('SIGTERM', () => void shutdown());
process.on('SIGINT', () => void shutdown());
