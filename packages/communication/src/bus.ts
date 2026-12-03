import {
  AckPolicy,
  connect,
  DiscardPolicy,
  nanos,
  RetentionPolicy,
  StorageType,
  type ConnectionOptions,
  type JetStreamClient,
  type JetStreamManager,
  type NatsConnection,
} from 'nats';

/**
 * JetStream topology (ADR-0004, ADR-0019). The DB stores canonical subjects `jinxed.<org>.<project>.<stream>`; the
 * bus maps the leading `jinxed` to a configurable PREFIX (default `jinxed`) so isolated test runs can share one NATS
 * server without overlapping stream subjects. Only control-plane services connect (credentials required; workers
 * and agents never receive broker credentials and NATS refuses anonymous clients).
 */
export interface BusConfig {
  prefix: string;
  streamName: string;
  /** JetStream duplicate window: a re-published outbox row (same Nats-Msg-Id) inside it is dropped by the server. */
  duplicateWindowMs: number;
  maxAgeMs: number;
}

export const DEFAULT_BUS: BusConfig = {
  prefix: 'jinxed',
  streamName: 'JINXED_EVENTS',
  duplicateWindowMs: 2 * 60_000,
  maxAgeMs: 7 * 24 * 3600_000,
};

// One token (`jinxed`) or two dot-separated tokens (`jxt.<run>`, isolated test runs): the NATS permissions of the
// control identity allow publishing exactly `jinxed.*.*.*` and `jxt.*.*.*.*` (infrastructure/nats, ADR-0020).
const PREFIX_RE = /^[a-z][a-z0-9_]{1,30}(\.[a-z0-9_]{1,30})?$/;
const STREAM_RE = /^[A-Z][A-Z0-9_]{1,62}$/;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
export const BUS_STREAMS = ['task', 'message', 'budget', 'delegation'] as const;
export type BusStream = (typeof BUS_STREAMS)[number];

export function validateBusConfig(c: BusConfig): BusConfig {
  if (!PREFIX_RE.test(c.prefix)) throw new Error('invalid bus prefix');
  if (!STREAM_RE.test(c.streamName)) throw new Error('invalid stream name');
  return c;
}

/** Canonical DB subject → bus subject (prefix mapping only; scope tokens are re-validated). */
export function toBusSubject(cfg: BusConfig, canonical: string): string {
  const p = parseCanonical(canonical, 'jinxed');
  if (!p) throw new Error('invalid canonical subject');
  return `${cfg.prefix}.${p.organizationId}.${p.projectId}.${p.stream}`;
}

export interface ParsedSubject {
  organizationId: string;
  projectId: string;
  stream: BusStream;
}

/** Parses `<prefix>.<orgUuid>.<projectUuid>.<stream>`; anything else (wildcards, extra tokens) → null. */
export function parseCanonical(subject: string, prefix: string): ParsedSubject | null {
  if (!subject.startsWith(`${prefix}.`)) return null;
  const parts = subject.slice(prefix.length + 1).split('.');
  if (parts.length !== 3) return null;
  const [org, project, stream] = parts as [string, string, string];
  if (!UUID_RE.test(org) || !UUID_RE.test(project)) return null;
  if (!(BUS_STREAMS as readonly string[]).includes(stream)) return null;
  return { organizationId: org, projectId: project, stream: stream as BusStream };
}

/** Filter subject for a consumer: all projects (`*`) or exactly one project (isolation by subject). */
export function filterSubject(
  cfg: BusConfig,
  stream: BusStream | '*',
  scope?: { organizationId: string; projectId: string },
): string {
  if (scope && (!UUID_RE.test(scope.organizationId) || !UUID_RE.test(scope.projectId))) {
    throw new Error('invalid scope');
  }
  return scope
    ? `${cfg.prefix}.${scope.organizationId}.${scope.projectId}.${stream}`
    : `${cfg.prefix}.*.*.${stream}`;
}

export interface Bus {
  nc: NatsConnection;
  js: JetStreamClient;
  jsm: JetStreamManager;
  cfg: BusConfig;
  close(): Promise<void>;
}

/**
 * Reply-inbox prefixes of the runtime identities (review round 1, BLOCKER 1): each identity may subscribe ONLY below
 * its own prefix (infrastructure/nats/nats-dev.conf), so no identity can read another one's JetStream API replies or
 * pulled messages, and nobody subscribes to the shared `_INBOX.>`.
 */
export const CONTROL_INBOX_PREFIX = '_INBOX_JXCTL';
export const CONSUMER_INBOX_PREFIX = '_INBOX_JXCON';
const INBOX_PREFIX_RE = /^_INBOX_[A-Z0-9]{2,16}$/;

export async function connectBus(
  opts: {
    url: string;
    user?: string | undefined;
    password?: string | undefined;
    name?: string;
    inboxPrefix?: string;
  },
  cfg: BusConfig = DEFAULT_BUS,
): Promise<Bus> {
  validateBusConfig(cfg);
  const co: ConnectionOptions = {
    servers: opts.url,
    name: opts.name ?? 'jinxed-control-plane',
    timeout: 3000,
    maxReconnectAttempts: -1,
  };
  if (opts.user !== undefined) co.user = opts.user;
  if (opts.password !== undefined) co.pass = opts.password;
  if (opts.inboxPrefix !== undefined) {
    if (!INBOX_PREFIX_RE.test(opts.inboxPrefix)) throw new Error('invalid inbox prefix');
    co.inboxPrefix = opts.inboxPrefix;
  }
  const nc = await connect(co);
  const jsm = await nc.jetstreamManager();
  return {
    nc,
    js: nc.jetstream(),
    jsm,
    cfg,
    async close() {
      await nc.drain().catch(() => nc.close());
    },
  };
}

/** Creates (or updates) the event stream. File storage, limits retention, duplicate window for dedup. */
export async function ensureStream(bus: Bus): Promise<void> {
  const config = {
    name: bus.cfg.streamName,
    subjects: [`${bus.cfg.prefix}.*.*.*`],
    storage: StorageType.File,
    retention: RetentionPolicy.Limits,
    discard: DiscardPolicy.Old,
    duplicate_window: nanos(bus.cfg.duplicateWindowMs),
    max_age: nanos(bus.cfg.maxAgeMs),
    num_replicas: 1,
  };
  try {
    await bus.jsm.streams.info(bus.cfg.streamName);
    await bus.jsm.streams.update(bus.cfg.streamName, config);
  } catch (err) {
    if (!/stream not found/i.test(String((err as Error).message))) throw err;
    await bus.jsm.streams.add(config);
  }
}

export interface ConsumerSpec {
  durable: string;
  filter: string;
  maxDeliver: number;
  ackWaitMs: number;
}

/** The runtime durables (pull consumers) with their provisioned configuration — `pnpm bus:provision` creates them. */
export function runtimeConsumerSpecs(cfg: BusConfig): ConsumerSpec[] {
  return [
    // maxDeliver: one more than the inbox consumer's own dead-letter threshold (5), so the server never drops silently.
    {
      durable: 'task-projection',
      filter: filterSubject(cfg, 'task'),
      maxDeliver: 6,
      ackWaitMs: 30_000,
    },
    {
      durable: 'message-delivery',
      filter: filterSubject(cfg, 'message'),
      maxDeliver: 6,
      ackWaitMs: 30_000,
    },
  ];
}

/** Creates the durable pull consumer, or updates it in place when it exists with a different config (redeploy). */
export async function ensureConsumer(bus: Bus, spec: ConsumerSpec): Promise<void> {
  const cfg = {
    filter_subject: spec.filter,
    max_deliver: spec.maxDeliver,
    ack_wait: nanos(spec.ackWaitMs),
  };
  try {
    // PULL consumer only: never a deliver_subject (push delivery would bypass the per-durable pull permissions).
    await bus.jsm.consumers.add(bus.cfg.streamName, {
      durable_name: spec.durable,
      ack_policy: AckPolicy.Explicit,
      ...cfg,
    });
  } catch (err) {
    if (!/consumer already exists/i.test(String((err as Error).message))) throw err;
    await bus.jsm.consumers.update(bus.cfg.streamName, spec.durable, cfg);
  }
}
