import { join } from 'node:path';
import {
  FAKE_ADAPTER_ID,
  createSelectedWorkerHarness,
  gateForKind,
  getHarnessOutputSecretScan,
  prepareFakeAgentTools,
} from '@jinxed/harness-adapters';
import { createLogger } from '@jinxed/observability';
import {
  ContainerSandbox,
  HandleRegistry,
  ProcessSandbox,
  WorkerAgent,
  WorkerGatewayClient,
  WorkspaceManager,
  type Sandbox,
} from '@jinxed/worker-runtime';
import { loadWorkerConfig } from './config';

// Execution plane (WP-05, ADR-0020). Holds NO database, broker or storage credentials (startup refuses them): it talks
// only to the worker gateway over HTTP with its own short-lived session. Without an enrollment token it idles.
const cfg = loadWorkerConfig(process.env);
// The token is a one-time secret: drop it from the environment as soon as it is read.
delete process.env.JINXED_WORKER_ENROLLMENT_TOKEN;
const logger = createLogger({
  level: cfg.logLevel,
  base: { service: 'worker', worker: cfg.workerName },
});

const TIER_RANK = { fake: 0, process: 1, container: 2, vm: 3 } as const;

function chooseSandbox(): Sandbox {
  if (cfg.sandbox === 'process') {
    if (!ProcessSandbox.available())
      throw new Error('process sandbox unavailable (needs root on Linux)');
    return new ProcessSandbox();
  }
  if (!ContainerSandbox.available()) {
    throw new Error(
      'container sandbox unavailable (docker + pinned image required); refusing to run',
    );
  }
  return new ContainerSandbox({ group: cfg.workerName });
}

async function probe(): Promise<void> {
  try {
    const res = await fetch(new URL('/health/live', cfg.gatewayUrl), {
      signal: AbortSignal.timeout(2000),
    });
    logger.info('control plane probe', { status: res.status, enrolled: false });
  } catch (err) {
    logger.warn('control plane unreachable', { err });
  }
}

let stopping = false;
const timers: NodeJS.Timeout[] = [];
let agent: WorkerAgent | null = null;
const stop = () => {
  if (stopping) process.exit(0);
  stopping = true;
  for (const t of timers) clearInterval(t);
  agent?.stop();
  logger.info('worker stopping');
  setTimeout(() => process.exit(0), 15_000).unref();
};
process.on('SIGTERM', stop);
process.on('SIGINT', stop);

if (!cfg.enrollmentToken) {
  logger.info('no enrollment token: idle (probe only)');
  await probe();
  timers.push(setInterval(probe, cfg.heartbeatMs));
} else {
  const sandbox = chooseSandbox();
  const client = new WorkerGatewayClient(cfg.gatewayUrl);
  const enrolled = await client.enroll(cfg.enrollmentToken, cfg.workerName, {
    sandbox: sandbox.kind,
    harness: cfg.harness,
  });
  // Never run tasks with weaker isolation than the tier the platform enrolled us for.
  if (TIER_RANK[sandbox.kind as 'process' | 'container'] < TIER_RANK[enrolled.sandboxTier]) {
    logger.error('sandbox weaker than the enrolled tier; refusing to work', {
      sandbox: sandbox.kind,
      tier: enrolled.sandboxTier,
    });
    process.exit(1);
  }
  sandbox.bind?.(enrolled.workerId);
  if (sandbox instanceof ContainerSandbox) {
    // Only containers of provably DEAD worker processes of this group / worker id (never a live instance's).
    const reaped = sandbox.reapOrphans();
    if (reaped > 0) logger.warn('removed orphaned sandboxes of a dead worker process', { reaped });
  }
  logger.info('worker enrolled', {
    workerId: enrolled.workerId,
    projects: enrolled.projectIds.length,
    tier: enrolled.sandboxTier,
    sandbox: sandbox.kind,
    harness: cfg.harness,
  });
  const workspaces = new WorkspaceManager(cfg.workspaceRoot, {
    ...(cfg.workspaceQuotaBytes !== undefined ? { quotaBytes: cfg.workspaceQuotaBytes } : {}),
  });
  await workspaces.init();
  const toolsDir = join(cfg.workspaceRoot, '.tools');
  if (cfg.harness === FAKE_ADAPTER_ID) {
    await prepareFakeAgentTools(toolsDir);
  }
  const handles = new HandleRegistry();
  const harness = createSelectedWorkerHarness(
    {
      kind: cfg.harness,
      profile: cfg.profile,
      nativeModeAck: cfg.nativeModeAck,
      executable: cfg.executable,
      authMode: cfg.authMode,
      executionMode: cfg.executionMode,
      capabilityStatus: cfg.capabilityStatus,
      providerConnectionId: cfg.providerConnectionId,
      useControlPlaneProxy: cfg.useControlPlaneProxy,
      operatorTermsAck: cfg.operatorTermsAck,
      operatorHomeDir: cfg.operatorHomeDir,
      allowOperatorAttested: cfg.allowOperatorAttested,
    },
    {
      sandbox,
      handles,
      toolsDir,
      workspaceRoot: cfg.workspaceRoot,
      maxRunMs: cfg.maxRunMs,
    },
  );
  const outputSecretScan = getHarnessOutputSecretScan(harness);
  const proxyBaseUrl = `${cfg.gatewayUrl.replace(/\/+$/, '')}/api/v1/worker/llm/proxy`;
  agent = new WorkerAgent({
    client,
    organizationId: enrolled.organizationId,
    harness,
    handles,
    workspaces,
    leaseTtlSeconds: cfg.leaseTtlSeconds,
    maxRunMs: cfg.maxRunMs,
    pollMs: cfg.pollMs,
    logger,
    ...(cfg.harness !== FAKE_ADAPTER_ID
      ? {
          taskGate: (task) =>
            gateForKind(cfg.harness, task, {
              ...(cfg.capabilityStatus !== undefined
                ? { capabilityStatus: cfg.capabilityStatus }
                : {}),
              ...(cfg.allowOperatorAttested ? { allowOperatorAttested: true } : {}),
            }),
        }
      : {}),
    ...(outputSecretScan ? { outputSecretScan } : {}),
    ...(cfg.authMode !== undefined ? { authMode: cfg.authMode } : {}),
    ...(cfg.executionMode !== undefined ? { executionMode: cfg.executionMode } : {}),
    ...(cfg.capabilityStatus !== undefined ? { capabilityStatus: cfg.capabilityStatus } : {}),
    ...(cfg.allowOperatorAttested ? { allowOperatorAttested: true } : {}),
    ...(cfg.providerConnectionId !== undefined
      ? { providerConnectionId: cfg.providerConnectionId }
      : {}),
    proxyBaseUrl,
    ...(cfg.operatorTermsAck ? { operatorTermsAck: true } : {}),
    ...(cfg.operatorHomeDir !== undefined ? { operatorHomeDir: cfg.operatorHomeDir } : {}),
    ...(cfg.models.length > 0 ? { allowedModels: cfg.models } : {}),
  });
  timers.push(
    setInterval(() => {
      client
        .heartbeat()
        .then((h) => {
          if (h.status === 'DRAINING') logger.info('worker draining: no new leases');
        })
        .catch((err: unknown) => logger.warn('worker heartbeat failed', { err }));
    }, cfg.heartbeatMs),
  );
  const n = await agent.run();
  logger.info('worker stopped', { attempts: n });
  // A lost session needs a new enrollment: exit non-zero so the supervisor notices.
  process.exit(agent.sessionLost ? 2 : 0);
}
