/**
 * Chaos child process (WP-04). Runs ONE step of the real control-plane code against the real Postgres/NATS and then
 * kills itself with SIGKILL at the requested point — no graceful shutdown, no finally blocks, no flush. The parent test
 * (crash-recovery.test.ts) then recovers with fresh components and checks that nothing was lost or applied twice.
 *
 * Inputs: argv[2] = JSON (non-secret: mode, ids, bus prefix/stream); secrets only via env (JX_CHAOS_DB_URL,
 * JX_CHAOS_NATS_URL/USER/PASSWORD) so they never appear in a process listing.
 */
import pg from 'pg';
import { withScope, type Queryable } from '@jinxed/persistence';
import { SYSTEM_PRINCIPAL_ID, TaskEngine } from '@jinxed/task-engine';
import { createLogger } from '@jinxed/observability';
import {
  connectBus,
  filterSubject,
  InboxConsumer,
  OutboxRelay,
  taskProjection,
} from '@jinxed/communication';

interface Args {
  mode: 'tick-then-die' | 'die-after-publish' | 'die-after-commit' | 'lease-then-die';
  organizationId: string;
  projectId: string;
  agentId?: string;
  /** WP-05: the agent's worker session (leases are issued only to enrolled worker sessions). */
  workerSessionId?: string;
  consumer?: string;
  bus?: { prefix: string; streamName: string };
}

const args = JSON.parse(process.argv[2] ?? '{}') as Args;
const die = (): never => {
  process.kill(process.pid, 'SIGKILL');
  // Signal delivery to self can be asynchronous: block this thread so NO further JS (ack, mark, catch) runs first.
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 30_000);
  process.abort();
};
const pool = new pg.Pool({ connectionString: process.env.JX_CHAOS_DB_URL, max: 2 });
const engine = new TaskEngine({ retry: { baseDelayMs: 1, maxDelayMs: 5 } });
const sys = {
  principalId: SYSTEM_PRINCIPAL_ID,
  organizationId: args.organizationId,
  projectIds: [args.projectId],
};
const scope = (q: Queryable, actorId: string) => ({
  q,
  organizationId: args.organizationId,
  projectId: args.projectId,
  actorId,
});

async function bus() {
  return connectBus(
    {
      url: process.env.JX_CHAOS_NATS_URL!,
      user: process.env.JX_CHAOS_NATS_USER,
      password: process.env.JX_CHAOS_NATS_PASSWORD,
      name: 'jinxed-chaos-child',
    },
    { ...args.bus!, duplicateWindowMs: 60_000, maxAgeMs: 3600_000 },
  );
}

async function main() {
  switch (args.mode) {
    case 'tick-then-die': {
      // Scheduler reconciliation commits state changes + outbox rows, then the process dies before relaying.
      const r = await withScope(pool, sys, (q) => engine.tick(scope(q, SYSTEM_PRINCIPAL_ID)));
      process.stdout.write(JSON.stringify(r) + '\n');
      return die();
    }
    case 'die-after-publish': {
      const b = await bus();
      const relay = new OutboxRelay(pool, b, { hooks: { afterPublish: () => die() } });
      const n = await relay.relayProject(args.organizationId, args.projectId);
      throw new Error(`no fault point reached (published ${n})`);
    }
    case 'die-after-commit': {
      const b = await bus();
      const c = new InboxConsumer(pool, b, {
        name: args.consumer!,
        filter: filterSubject(b.cfg, 'task', {
          organizationId: args.organizationId,
          projectId: args.projectId,
        }),
        handler: taskProjection,
        ackWaitMs: 1000,
        baseBackoffMs: 50,
        hooks: { afterCommit: () => die() },
        logger: createLogger({ level: 'warn', sink: (l) => process.stderr.write(l + '\n') }),
      });
      await c.ensure();
      const out = await c.runOnce(10, 2000);
      throw new Error(`no fault point reached (outcomes: ${out.join(',') || 'none'})`);
    }
    case 'lease-then-die': {
      const agent = args.agentId!;
      const lease = await withScope(
        pool,
        {
          principalId: agent,
          organizationId: args.organizationId,
          projectIds: [args.projectId],
          workerSessionId: args.workerSessionId,
        },
        async (q) => {
          const l = await engine.acquire(scope(q, agent), { ttlSeconds: 1 });
          if (l) await engine.start(scope(q, agent), l);
          return l;
        },
      );
      process.stdout.write(JSON.stringify(lease) + '\n');
      return die();
    }
  }
}

main().catch((err) => {
  process.stderr.write(`chaos child failed: ${(err as Error).message}\n`);
  process.exit(2);
});
