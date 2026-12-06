import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  GatewayError,
  TRANSIENT_DB_CONFLICT,
  TRANSIENT_RETRY_PATHS,
  WorkerGatewayClient,
} from './gateway-client';

// WP-09 review round 3 (m-b): only transactional endpoints without external effects are retried after a
// TRANSIENT_DB_CONFLICT 503; tool invocations and artifact uploads never are.
const hits = new Map<string, number>();
let failFirst = new Set<string>();
const server = createServer((req: IncomingMessage, res: ServerResponse) => {
  const path = (req.url ?? '').replace('/api/v1/worker', '');
  const n = (hits.get(path) ?? 0) + 1;
  hits.set(path, n);
  req.resume();
  req.on('end', () => {
    res.setHeader('content-type', 'application/json');
    if (failFirst.has(path) && n === 1) {
      res.statusCode = 503;
      res.end(
        JSON.stringify({
          error: {
            code: 'DEPENDENCY_UNAVAILABLE',
            message: 'transient database conflict; retry',
            details: { reason: TRANSIENT_DB_CONFLICT },
          },
        }),
      );
      return;
    }
    res.statusCode = 200;
    res.end(JSON.stringify({ taskState: 'RUNNING', ok: true, applied: true, status: 'applied' }));
  });
});
let client: WorkerGatewayClient;
const lease = {
  projectId: '00000000-0000-4000-8000-000000000001',
  taskId: '00000000-0000-4000-8000-000000000002',
  attemptId: '00000000-0000-4000-8000-000000000003',
  fencingToken: '1',
};

beforeAll(async () => {
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  client = new WorkerGatewayClient(`http://127.0.0.1:${(server.address() as AddressInfo).port}`);
  // a syntactically valid session token for the fake server, assembled at runtime (not a credential)
  client.setSession(['jxw', 'x'.repeat(43)].join('_'));
});
afterAll(() => new Promise<void>((r) => server.close(() => r())));

describe('m-b: transient retries only on transactional endpoints', () => {
  it('the allowlist holds exactly the transactional, effect-free endpoints', () => {
    expect([...TRANSIENT_RETRY_PATHS].sort()).toEqual(
      [
        '/enroll',
        '/heartbeat',
        '/leases',
        '/leases/heartbeat',
        '/leases/report',
        '/leases/start',
        '/session/rotate',
      ].sort(),
    );
  });

  it('start is retried after a TRANSIENT_DB_CONFLICT and succeeds', async () => {
    hits.clear();
    failFirst = new Set(['/leases/start']);
    await expect(client.start(lease)).resolves.toMatchObject({ taskState: 'RUNNING' });
    expect(hits.get('/leases/start')).toBe(2);
  });

  it('a tool invocation and an artifact upload are NOT retried (possible external effects)', async () => {
    hits.clear();
    failFirst = new Set(['/leases/tools', '/leases/artifacts']);
    const tool = await client.invokeTool(lease, 'text.echo', { text: 'x' }).catch((e) => e);
    expect(tool).toBeInstanceOf(GatewayError);
    expect((tool as GatewayError).reason).toBe(TRANSIENT_DB_CONFLICT);
    expect(hits.get('/leases/tools')).toBe(1);
    const up = await client
      .submitArtifact(lease, { name: 'a.txt', mimeType: 'text/plain', bytes: Buffer.from('a') })
      .catch((e) => e);
    expect(up).toBeInstanceOf(GatewayError);
    expect(hits.get('/leases/artifacts')).toBe(1);
  });
});
