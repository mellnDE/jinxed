import { randomUUID } from 'node:crypto';
import { createInterface } from 'node:readline';
import type { Readable, Writable } from 'node:stream';
import type {
  GatewayError,
  LeaseRefBody,
  ReportRequest,
  WorkerGatewayClient,
} from '@jinxed/worker-runtime';

export interface McpToolDefinition {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
}

const LEASE_SCHEMA = {
  type: 'object',
  properties: {
    projectId: { type: 'string' },
    taskId: { type: 'string' },
    attemptId: { type: 'string' },
    fencingToken: { type: 'integer', minimum: 1 },
  },
  required: ['projectId', 'taskId', 'attemptId', 'fencingToken'],
  additionalProperties: false,
};

export const MCP_BRIDGE_TOOLS: readonly McpToolDefinition[] = [
  {
    name: 'jinxed_acquire_task',
    description: 'Acquire the next eligible task lease for the enrolled project(s).',
    inputSchema: {
      type: 'object',
      properties: {
        projectId: { type: 'string' },
        ttlSeconds: { type: 'integer', minimum: 10, maximum: 3600 },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'jinxed_start_attempt',
    description: 'Transition the acquired task attempt into RUNNING state.',
    inputSchema: {
      type: 'object',
      properties: { lease: LEASE_SCHEMA },
      additionalProperties: false,
    },
  },
  {
    name: 'jinxed_heartbeat',
    description: 'Extend the active task attempt lease via fencing-token CAS.',
    inputSchema: {
      type: 'object',
      properties: {
        lease: LEASE_SCHEMA,
        ttlSeconds: { type: 'integer', minimum: 5, maximum: 3600 },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'jinxed_read_candidate_artifact',
    description:
      'Read one candidate artifact during verification (Zone C/D after blind lock; Zone A/B denied).',
    inputSchema: {
      type: 'object',
      properties: {
        lease: LEASE_SCHEMA,
        ref: { type: 'string' },
      },
      required: ['ref'],
      additionalProperties: false,
    },
  },
  {
    name: 'jinxed_upload_artifact',
    description: 'Upload a deliverable or intermediate artifact bound to the active attempt.',
    inputSchema: {
      type: 'object',
      properties: {
        lease: LEASE_SCHEMA,
        name: { type: 'string' },
        mimeType: { type: 'string' },
        content: { type: 'string' },
        contentBase64: { type: 'string' },
      },
      required: ['name'],
      additionalProperties: false,
    },
  },
  {
    name: 'jinxed_invoke_tool',
    description: 'Invoke a policy-mediated gateway tool granted to the active lease.',
    inputSchema: {
      type: 'object',
      properties: {
        lease: LEASE_SCHEMA,
        tool: { type: 'string' },
        input: {},
      },
      required: ['tool', 'input'],
      additionalProperties: false,
    },
  },
  {
    name: 'jinxed_send_message',
    description:
      'Send an inter-agent message within the leased project (forbidden in or to Zone B blind tasks).',
    inputSchema: {
      type: 'object',
      properties: {
        lease: LEASE_SCHEMA,
        recipientId: { type: 'string' },
        type: {
          type: 'string',
          enum: [
            'task',
            'result',
            'review',
            'question',
            'approval',
            'notification',
            'status',
            'cancel',
          ],
        },
        payload: {},
        classification: {
          type: 'string',
          enum: ['public', 'internal', 'confidential', 'restricted'],
        },
        artifactRefs: { type: 'array', items: { type: 'string' } },
        idempotencyKey: { type: 'string' },
      },
      required: ['recipientId', 'type', 'payload'],
      additionalProperties: false,
    },
  },
  {
    name: 'jinxed_poll_messages',
    description:
      'Deliver and poll undelivered inter-agent messages addressed to the leased task (forbidden in Zone B blind).',
    inputSchema: {
      type: 'object',
      properties: { lease: LEASE_SCHEMA },
      additionalProperties: false,
    },
  },
  {
    name: 'jinxed_ack_message',
    description:
      'Acknowledge receipt of a delivered inter-agent message (forbidden in Zone B blind).',
    inputSchema: {
      type: 'object',
      properties: {
        lease: LEASE_SCHEMA,
        messageId: { type: 'string' },
      },
      required: ['messageId'],
      additionalProperties: false,
    },
  },
  {
    name: 'jinxed_report_result',
    description: 'Submit the final attempt outcome, output/proposal, criteria, and usage report.',
    inputSchema: {
      type: 'object',
      properties: {
        lease: LEASE_SCHEMA,
        outcome: { type: 'string', enum: ['succeeded', 'failed'] },
        summary: { type: 'string' },
        artifacts: { type: 'array', items: { type: 'string' } },
        proposal: {},
        criteria: { type: 'array', items: { type: 'boolean' } },
        failureKind: { type: 'string' },
        detail: { type: 'string' },
        usage: {
          type: ['object', 'null'],
          properties: {
            tokens: { type: 'integer', minimum: 0 },
            costMicros: { type: 'integer', minimum: 0 },
          },
          required: ['tokens', 'costMicros'],
          additionalProperties: false,
        },
      },
      required: ['outcome'],
      additionalProperties: false,
    },
  },
];

export interface JsonRpcRequest {
  jsonrpc?: string;
  id?: string | number | null;
  method?: string;
  params?: Record<string, unknown>;
}

export interface JsonRpcResponse {
  jsonrpc: '2.0';
  id: string | number | null;
  result?: unknown;
  error?: { code: number; message: string };
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ARTIFACT_REF_RE = /^artifact:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const TOKEN_REDACT_RE = /\b(?:jxs|jxe|jxp)_[A-Za-z0-9_-]{8,}\b/g; // secret-scan:allow token redaction regex pattern only

function redactErrorText(err: unknown): string {
  const g = err as Partial<GatewayError>;
  const raw =
    typeof g?.status === 'number' && typeof g?.code === 'string'
      ? `Gateway error ${g.status} (${g.code}${g.reason ? `: ${g.reason}` : ''}): ${g.message ?? ''}`
      : err instanceof Error
        ? err.message
        : String(err);
  return raw.replace(TOKEN_REDACT_RE, '[REDACTED]');
}

function asObject(v: unknown, label = 'arguments'): Record<string, unknown> {
  if (!v || typeof v !== 'object' || Array.isArray(v)) {
    throw new Error(`${label} must be a JSON object`);
  }
  return v as Record<string, unknown>;
}

function parseLeaseRef(raw: unknown): LeaseRefBody {
  const obj = asObject(raw, 'lease');
  const { projectId, taskId, attemptId, fencingToken } = obj;
  const tokStr =
    typeof fencingToken === 'string' && /^[1-9]\d*$/.test(fencingToken)
      ? fencingToken
      : typeof fencingToken === 'number' && Number.isInteger(fencingToken) && fencingToken >= 1
        ? String(fencingToken)
        : null;
  if (
    typeof projectId !== 'string' ||
    !UUID_RE.test(projectId) ||
    typeof taskId !== 'string' ||
    !UUID_RE.test(taskId) ||
    typeof attemptId !== 'string' ||
    !UUID_RE.test(attemptId) ||
    !tokStr
  ) {
    throw new Error(
      'VALIDATION_ERROR: lease requires valid projectId, taskId, attemptId, and fencingToken',
    );
  }
  return { projectId, taskId, attemptId, fencingToken: tokStr };
}

export type BridgeClient = Pick<
  WorkerGatewayClient,
  | 'acquire'
  | 'start'
  | 'leaseHeartbeat'
  | 'readArtifact'
  | 'submitArtifact'
  | 'invokeTool'
  | 'sendMessage'
  | 'pollMessages'
  | 'ackMessage'
  | 'report'
>;

export class McpBridgeServer {
  #activeLease: LeaseRefBody | null = null;
  readonly #client: BridgeClient;

  constructor(client: BridgeClient) {
    this.#client = client;
  }

  get activeLease(): LeaseRefBody | null {
    return this.#activeLease;
  }

  #requireLease(args: Record<string, unknown>): LeaseRefBody {
    if (args.lease !== undefined) {
      return parseLeaseRef(args.lease);
    }
    if (!this.#activeLease) {
      throw new Error('ACTIVE_LEASE_REQUIRED: call jinxed_acquire_task first or provide lease');
    }
    return this.#activeLease;
  }

  async handleMessage(msg: JsonRpcRequest): Promise<JsonRpcResponse | null> {
    if (msg.jsonrpc !== '2.0' || typeof msg.method !== 'string') {
      return {
        jsonrpc: '2.0',
        id: msg.id ?? null,
        error: { code: -32600, message: 'Invalid JSON-RPC 2.0 request' },
      };
    }

    // Notifications without `id` do not produce responses
    const isNotification = msg.id === undefined;
    if (msg.method === 'notifications/initialized' || msg.method === 'notifications/cancelled') {
      return null;
    }

    const id = msg.id ?? null;

    if (msg.method === 'initialize') {
      return {
        jsonrpc: '2.0',
        id,
        result: {
          protocolVersion: '2024-11-05',
          capabilities: { tools: {} },
          serverInfo: { name: '@jinxed/mcp-bridge', version: '0.0.0' },
        },
      };
    }

    if (msg.method === 'ping') {
      return { jsonrpc: '2.0', id, result: {} };
    }

    if (msg.method === 'tools/list') {
      return {
        jsonrpc: '2.0',
        id,
        result: { tools: MCP_BRIDGE_TOOLS },
      };
    }

    if (msg.method === 'tools/call') {
      if (isNotification) return null;
      const params = msg.params;
      if (!params || typeof params !== 'object' || typeof params.name !== 'string') {
        return {
          jsonrpc: '2.0',
          id,
          error: { code: -32602, message: 'tools/call requires params.name string' },
        };
      }
      const toolDef = MCP_BRIDGE_TOOLS.find((t) => t.name === params.name);
      if (!toolDef) {
        return {
          jsonrpc: '2.0',
          id,
          error: { code: -32602, message: `Unknown MCP tool: ${params.name}` },
        };
      }
      try {
        const result = await this.#callTool(params.name, params.arguments ?? {});
        return {
          jsonrpc: '2.0',
          id,
          result: {
            content: [{ type: 'text', text: JSON.stringify(result) }],
          },
        };
      } catch (err) {
        return {
          jsonrpc: '2.0',
          id,
          result: {
            isError: true,
            content: [{ type: 'text', text: redactErrorText(err) }],
          },
        };
      }
    }

    if (isNotification) return null;
    return {
      jsonrpc: '2.0',
      id,
      error: { code: -32601, message: `Method not found: ${msg.method}` },
    };
  }

  async #callTool(name: string, rawArgs: unknown): Promise<unknown> {
    const args = asObject(rawArgs, 'arguments');

    switch (name) {
      case 'jinxed_acquire_task': {
        const ttl = args.ttlSeconds === undefined ? 300 : Number(args.ttlSeconds);
        if (!Number.isInteger(ttl) || ttl < 10 || ttl > 3600) {
          throw new Error('VALIDATION_ERROR: ttlSeconds must be an integer between 10 and 3600');
        }
        let projectId: string | undefined;
        if (args.projectId !== undefined) {
          if (typeof args.projectId !== 'string' || !UUID_RE.test(args.projectId)) {
            throw new Error('VALIDATION_ERROR: projectId must be a valid UUID');
          }
          projectId = args.projectId;
        }
        const acq = await this.#client.acquire(ttl, projectId);
        if (!acq) {
          return { leased: false };
        }
        this.#activeLease = {
          projectId: acq.lease.projectId,
          taskId: acq.lease.taskId,
          attemptId: acq.lease.attemptId,
          fencingToken: acq.lease.fencingToken,
        };
        return { leased: true, lease: acq.lease, task: acq.task };
      }

      case 'jinxed_start_attempt': {
        const lease = this.#requireLease(args);
        return this.#client.start(lease);
      }

      case 'jinxed_heartbeat': {
        const lease = this.#requireLease(args);
        const ttl = args.ttlSeconds === undefined ? 300 : Number(args.ttlSeconds);
        if (!Number.isInteger(ttl) || ttl < 5 || ttl > 3600) {
          throw new Error('VALIDATION_ERROR: ttlSeconds must be an integer between 5 and 3600');
        }
        return this.#client.leaseHeartbeat(lease, ttl);
      }

      case 'jinxed_read_candidate_artifact': {
        const lease = this.#requireLease(args);
        if (typeof args.ref !== 'string' || !ARTIFACT_REF_RE.test(args.ref)) {
          throw new Error('VALIDATION_ERROR: ref must be artifact:<uuid>');
        }
        const art = await this.#client.readArtifact(lease, args.ref);
        const bytes = Buffer.from(art.contentBase64, 'base64');
        const textPreview =
          art.mimeType.startsWith('text/') || art.mimeType === 'application/json'
            ? bytes.toString('utf8')
            : undefined;
        return {
          ...art,
          ...(textPreview !== undefined ? { text: textPreview } : {}),
        };
      }

      case 'jinxed_upload_artifact': {
        const lease = this.#requireLease(args);
        if (typeof args.name !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/.test(args.name)) {
          throw new Error('VALIDATION_ERROR: invalid artifact name');
        }
        const mimeType =
          typeof args.mimeType === 'string' && args.mimeType.length > 0
            ? args.mimeType
            : 'text/plain';
        let bytes: Uint8Array;
        if (typeof args.contentBase64 === 'string') {
          bytes = new Uint8Array(Buffer.from(args.contentBase64, 'base64'));
        } else if (typeof args.content === 'string') {
          bytes = new Uint8Array(Buffer.from(args.content, 'utf8'));
        } else {
          throw new Error('VALIDATION_ERROR: either content or contentBase64 string is required');
        }
        return this.#client.submitArtifact(lease, { name: args.name, mimeType, bytes });
      }

      case 'jinxed_invoke_tool': {
        const lease = this.#requireLease(args);
        if (typeof args.tool !== 'string' || args.tool.length === 0 || args.tool.length > 100) {
          throw new Error('VALIDATION_ERROR: invalid tool name');
        }
        return this.#client.invokeTool(lease, args.tool, args.input);
      }

      case 'jinxed_send_message': {
        const lease = this.#requireLease(args);
        if (
          typeof args.recipientId !== 'string' ||
          !/^[A-Za-z0-9._:/@-]{1,200}$/.test(args.recipientId)
        ) {
          throw new Error('VALIDATION_ERROR: invalid recipientId');
        }
        if (typeof args.type !== 'string' || args.type.length === 0) {
          throw new Error('VALIDATION_ERROR: message type is required');
        }
        const idempotencyKey =
          typeof args.idempotencyKey === 'string' && args.idempotencyKey.length >= 8
            ? args.idempotencyKey
            : `mcp-${randomUUID()}`;
        return this.#client.sendMessage(lease, {
          recipientId: args.recipientId,
          type: args.type,
          idempotencyKey,
          classification:
            typeof args.classification === 'string' ? args.classification : 'internal',
          payload: args.payload ?? null,
          artifactRefs: Array.isArray(args.artifactRefs) ? args.artifactRefs : [],
        });
      }

      case 'jinxed_poll_messages': {
        const lease = this.#requireLease(args);
        return this.#client.pollMessages(lease);
      }

      case 'jinxed_ack_message': {
        const lease = this.#requireLease(args);
        if (typeof args.messageId !== 'string' || !UUID_RE.test(args.messageId)) {
          throw new Error('VALIDATION_ERROR: messageId must be a valid UUID');
        }
        return this.#client.ackMessage(lease, args.messageId);
      }

      case 'jinxed_report_result': {
        const lease = this.#requireLease(args);
        if (args.outcome !== 'succeeded' && args.outcome !== 'failed') {
          throw new Error("VALIDATION_ERROR: outcome must be 'succeeded' or 'failed'");
        }
        let req: ReportRequest;
        if (args.outcome === 'succeeded') {
          if (typeof args.summary !== 'string' || args.summary.length === 0) {
            throw new Error('VALIDATION_ERROR: summary is required when outcome is succeeded');
          }
          req = {
            lease,
            outcome: 'succeeded',
            output: {
              summary: args.summary,
              artifacts: Array.isArray(args.artifacts) ? (args.artifacts as string[]) : [],
              rejectedOutputs: [],
              ...(args.proposal !== undefined ? { proposal: args.proposal } : {}),
            },
            ...(Array.isArray(args.criteria) ? { criteria: args.criteria as boolean[] } : {}),
            usage: (args.usage as ReportRequest['usage'] | undefined) ?? null,
          };
        } else {
          req = {
            lease,
            outcome: 'failed',
            ...(typeof args.failureKind === 'string'
              ? { failureKind: args.failureKind as ReportRequest['failureKind'] }
              : { failureKind: 'BUSINESS_ERROR' }),
            ...(typeof args.detail === 'string' ? { detail: args.detail.slice(0, 500) } : {}),
            usage: (args.usage as ReportRequest['usage'] | undefined) ?? null,
          };
        }
        const rep = await this.#client.report(req);
        if (
          this.#activeLease &&
          this.#activeLease.attemptId === lease.attemptId &&
          this.#activeLease.fencingToken === lease.fencingToken
        ) {
          this.#activeLease = null;
        }
        return rep;
      }

      default:
        throw new Error(`Unknown MCP tool: ${name}`);
    }
  }

  attachStdio(input: Readable, output: Writable): { close: () => void } {
    const rl = createInterface({ input, crlfDelay: Infinity });
    let pending: Promise<void> = Promise.resolve();

    rl.on('line', (line) => {
      const trimmed = line.trim();
      if (!trimmed) return;
      pending = pending.then(async () => {
        let req: JsonRpcRequest;
        try {
          req = JSON.parse(trimmed) as JsonRpcRequest;
        } catch {
          const errResp: JsonRpcResponse = {
            jsonrpc: '2.0',
            id: null,
            error: { code: -32700, message: 'Parse error' },
          };
          output.write(`${JSON.stringify(errResp)}\n`);
          return;
        }
        const resp = await this.handleMessage(req);
        if (resp) {
          output.write(`${JSON.stringify(resp)}\n`);
        }
      });
    });

    return {
      close: () => {
        rl.close();
      },
    };
  }
}
