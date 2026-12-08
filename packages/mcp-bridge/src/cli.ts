import { WorkerGatewayClient } from '@jinxed/worker-runtime';
import { McpBridgeServer } from './server';

export async function runMcpBridgeCli(env: NodeJS.ProcessEnv = process.env): Promise<void> {
  const apiUrl = env.JINXED_API_URL;
  if (!apiUrl) {
    throw new Error('JINXED_API_URL is required for @jinxed/mcp-bridge');
  }
  const gatewayUrl = `${apiUrl.replace(/\/$/, '')}/api/v1/worker`;
  const client = new WorkerGatewayClient(gatewayUrl);

  const sessionToken = env.JINXED_WORKER_SESSION_TOKEN;
  const enrollmentToken = env.JINXED_WORKER_ENROLLMENT_TOKEN;
  const workerName = env.JINXED_WORKER_NAME ?? `mcp-bridge-${process.pid}`;

  if (sessionToken) {
    client.setSession(sessionToken);
  } else if (enrollmentToken) {
    await client.enroll(enrollmentToken, workerName, { harness: 'mcp-bridge' });
  } else {
    throw new Error(
      'Either JINXED_WORKER_SESSION_TOKEN or JINXED_WORKER_ENROLLMENT_TOKEN is required',
    );
  }

  const server = new McpBridgeServer(client);
  const handle = server.attachStdio(process.stdin, process.stdout);

  const stop = () => {
    handle.close();
    process.exit(0);
  };
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
}

const isEntrypoint =
  typeof process.argv[1] === 'string' &&
  import.meta.url.endsWith(process.argv[1].replace(/\\/g, '/'));

if (isEntrypoint) {
  runMcpBridgeCli().catch((err) => {
    process.stderr.write(`${err instanceof Error ? err.message : String(err)}\n`);
    process.exit(1);
  });
}
