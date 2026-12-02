import { createHash } from 'node:crypto';
import type { TSchema } from '@sinclair/typebox';
import { TypeCompiler } from '@sinclair/typebox/compiler';
import type { PolicyDecision } from '@jinxed/contracts';

/**
 * Tool Gateway contract (spec §9, §8.3): agents never call tools directly. Every call goes through this gateway:
 *  1. the tool must be in the frozen allowlist (manifest registered at construction; unknown → TOOL_NOT_ALLOWLISTED);
 *  2. the input must validate against the manifest's schema (TOOL_INPUT_INVALID);
 *  3. per-call authorization by the injected authorizer (policy engine / Action Broker) for the manifest's action —
 *     anything but ALLOW refuses the call;
 *  4. execution with a hard timeout (TOOL_TIMEOUT) and an output size limit (TOOL_OUTPUT_TOO_LARGE);
 *  5. the output is returned as UNTRUSTED DATA (never as instructions) and every call — allowed or refused — is
 *     reported to the audit sink with digests only.
 */
export interface ToolManifest {
  name: string;
  version: number;
  description: string;
  /** Policy action authorized per call (e.g. `repo.read`). */
  action: string;
  inputSchema: TSchema;
  timeoutMs: number;
  maxOutputBytes: number;
}

export interface ToolCall {
  tool: string;
  input: unknown;
  principalId: string;
  organizationId: string;
  projectId: string;
  resourceId: string;
}

export type ToolHandler = (input: unknown, signal: AbortSignal) => Promise<string>;

export interface ToolAuditRecord {
  tool: string;
  principalId: string;
  projectId: string;
  outcome: 'ALLOWED' | 'DENIED' | 'FAILED';
  reasonCodes: string[];
  inputDigest: string;
  outputDigest: string | null;
}

export type ToolResult =
  | { status: 'ok'; output: { trust: 'untrusted'; content: string; bytes: number } }
  | { status: 'refused'; reasonCodes: string[] };

export type ToolAuthorizer = (call: ToolCall, manifest: ToolManifest) => Promise<PolicyDecision>;

const NAME_RE = /^[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*)+$/;
export const MAX_TOOL_TIMEOUT_MS = 60_000;
export const MAX_TOOL_OUTPUT_BYTES = 1_048_576;

const digest = (v: unknown) =>
  createHash('sha256')
    .update(typeof v === 'string' ? v : JSON.stringify(v ?? null))
    .digest('hex');

interface Registered {
  manifest: ToolManifest;
  handler: ToolHandler;
  check: ReturnType<typeof TypeCompiler.Compile>;
}

export class ToolGateway {
  readonly #tools: ReadonlyMap<string, Registered>;
  constructor(
    tools: readonly { manifest: ToolManifest; handler: ToolHandler }[],
    private readonly authorize: ToolAuthorizer,
    private readonly audit: (r: ToolAuditRecord) => void | Promise<void>,
  ) {
    const m = new Map<string, Registered>();
    for (const t of tools) {
      const mf = t.manifest;
      if (!NAME_RE.test(mf.name)) throw new Error(`invalid tool name ${mf.name}`);
      if (mf.timeoutMs < 1 || mf.timeoutMs > MAX_TOOL_TIMEOUT_MS)
        throw new Error('invalid timeout');
      if (mf.maxOutputBytes < 1 || mf.maxOutputBytes > MAX_TOOL_OUTPUT_BYTES) {
        throw new Error('invalid output limit');
      }
      if (m.has(mf.name)) throw new Error(`duplicate tool ${mf.name}`);
      m.set(mf.name, {
        manifest: Object.freeze({ ...mf }),
        handler: t.handler,
        check: TypeCompiler.Compile(mf.inputSchema),
      });
    }
    this.#tools = m;
  }

  get allowlist(): string[] {
    return [...this.#tools.keys()].sort();
  }

  async invoke(call: ToolCall): Promise<ToolResult> {
    const inputDigest = digest(call.input);
    const record = async (
      outcome: ToolAuditRecord['outcome'],
      reasonCodes: string[],
      outputDigest: string | null = null,
    ) =>
      this.audit({
        tool: NAME_RE.test(call.tool) ? call.tool : `digest:${digest(call.tool)}`,
        principalId: call.principalId,
        projectId: call.projectId,
        outcome,
        reasonCodes,
        inputDigest,
        outputDigest,
      });
    const refuse = async (reasonCodes: string[], outcome: 'DENIED' | 'FAILED' = 'DENIED') => {
      await record(outcome, reasonCodes);
      return { status: 'refused' as const, reasonCodes };
    };

    const t = typeof call.tool === 'string' ? this.#tools.get(call.tool) : undefined;
    if (!t) return refuse(['TOOL_NOT_ALLOWLISTED']);
    if (!t.check.Check(call.input)) return refuse(['TOOL_INPUT_INVALID']);
    let decision: PolicyDecision;
    try {
      decision = await this.authorize(call, t.manifest);
    } catch {
      return refuse(['TOOL_AUTHZ_UNAVAILABLE']);
    }
    if (decision.effect !== 'ALLOW') {
      return refuse(
        decision.effect === 'REQUIRE_APPROVAL'
          ? ['TOOL_REQUIRES_APPROVAL', ...decision.reasonCodes]
          : decision.reasonCodes.length
            ? decision.reasonCodes
            : ['TOOL_DENIED'],
      );
    }
    const ac = new AbortController();
    let timer: NodeJS.Timeout | undefined;
    let out: string;
    try {
      out = await Promise.race([
        t.handler(call.input, ac.signal),
        new Promise<never>((_, rej) => {
          timer = setTimeout(() => {
            ac.abort();
            rej(new Error('TOOL_TIMEOUT'));
          }, t.manifest.timeoutMs);
        }),
      ]);
    } catch (err) {
      return refuse(
        [(err as Error).message === 'TOOL_TIMEOUT' ? 'TOOL_TIMEOUT' : 'TOOL_FAILED'],
        'FAILED',
      );
    } finally {
      clearTimeout(timer);
    }
    if (typeof out !== 'string') return refuse(['TOOL_OUTPUT_INVALID'], 'FAILED');
    const bytes = Buffer.byteLength(out, 'utf8');
    if (bytes > t.manifest.maxOutputBytes) return refuse(['TOOL_OUTPUT_TOO_LARGE'], 'FAILED');
    await record('ALLOWED', [], digest(out));
    return { status: 'ok', output: { trust: 'untrusted', content: out, bytes } };
  }
}
