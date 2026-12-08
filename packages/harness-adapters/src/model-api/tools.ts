import { promises as fs } from 'node:fs';
import {
  openDirInRoot,
  openInRoot,
  PathGuardError,
  writeFileInRoot,
  type ToolResult,
} from '@jinxed/worker-runtime';

export type ModelApiToolName = 'read_file' | 'write_file' | 'list_files' | 'run_check';

export interface WorkspaceToolDefinition {
  name: ModelApiToolName;
  description: string;
  inputSchema: Record<string, unknown>;
}

const MAX_READ_BYTES = 64 * 1024;
const MAX_LIST_ENTRIES = 200;
const READ_ONLY_ROLES = new Set(['blind_reviewer', 'verifier', 'arbiter']);

export const ALL_WORKSPACE_TOOLS: Readonly<Record<ModelApiToolName, WorkspaceToolDefinition>> = {
  read_file: {
    name: 'read_file',
    description: 'Read a UTF-8 file inside the attempt workspace using a relative POSIX path.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        path: { type: 'string', description: 'Relative path inside the workspace' },
      },
      required: ['path'],
    },
  },
  write_file: {
    name: 'write_file',
    description: 'Write a UTF-8 file inside the attempt workspace using a relative POSIX path.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        path: {
          type: 'string',
          description: 'Relative path inside the workspace (e.g. out/notes.txt)',
        },
        content: { type: 'string', description: 'Text content to write' },
      },
      required: ['path', 'content'],
    },
  },
  list_files: {
    name: 'list_files',
    description: 'List directory entries inside the attempt workspace.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        path: {
          type: 'string',
          description: 'Relative directory path (empty or "." for workspace root)',
        },
      },
    },
  },
  run_check: {
    name: 'run_check',
    description: 'Run a platform-mediated verification check tool via the worker tool gateway.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        tool: { type: 'string', description: 'Gateway tool name' },
        input: { type: 'object', description: 'Tool input payload' },
      },
      required: ['tool', 'input'],
    },
  },
};

export function resolvePermittedTools(opts: {
  role: string;
  zone?: string;
  allowedTools: readonly string[];
}): ModelApiToolName[] {
  const normRole = opts.role.trim().toLowerCase();
  const isReadOnly = READ_ONLY_ROLES.has(normRole) || opts.zone === 'B_BLIND';
  const isAdv = normRole === 'adversarial_reviewer' || opts.zone === 'C_ADVERSARIAL';
  const explicitlyNamed = opts.allowedTools.filter((t): t is ModelApiToolName =>
    Object.prototype.hasOwnProperty.call(ALL_WORKSPACE_TOOLS, t),
  );

  if (explicitlyNamed.length > 0) {
    return explicitlyNamed.filter(
      (t) => !(isReadOnly && (t === 'write_file' || t === 'run_check')),
    );
  }
  if (isReadOnly) {
    return ['read_file', 'list_files'];
  }
  if (isAdv) {
    return ['read_file', 'list_files'];
  }
  const tools: ModelApiToolName[] = ['read_file', 'list_files', 'write_file'];
  if (opts.allowedTools.some((t) => t === 'check.run' || t.startsWith('tool.'))) {
    tools.push('run_check');
  }
  return tools;
}

export async function executeWorkspaceTool(opts: {
  workspaceDir: string;
  permitted: readonly ModelApiToolName[];
  invokeGatewayTool?: ((tool: string, input: unknown) => Promise<ToolResult>) | undefined;
  name: string;
  args: Record<string, unknown>;
  redact?: ((s: string) => string) | undefined;
}): Promise<{ ok: boolean; output: string }> {
  const scrub = opts.redact ?? ((s: string) => s);
  if (!opts.permitted.includes(opts.name as ModelApiToolName)) {
    return {
      ok: false,
      output: JSON.stringify({ error: 'TOOL_NOT_PERMITTED', tool: opts.name }),
    };
  }
  try {
    switch (opts.name as ModelApiToolName) {
      case 'read_file': {
        const rel = opts.args.path;
        if (typeof rel !== 'string' || !rel) {
          return { ok: false, output: JSON.stringify({ error: 'INVALID_PATH' }) };
        }
        const fh = await openInRoot(opts.workspaceDir, rel);
        try {
          const st = await fh.stat();
          if (!st.isFile()) {
            return { ok: false, output: JSON.stringify({ error: 'NOT_A_REGULAR_FILE' }) };
          }
          const len = Math.min(st.size, MAX_READ_BYTES);
          const buf = Buffer.alloc(len);
          const { bytesRead } = await fh.read(buf, 0, len, 0);
          return {
            ok: true,
            output: JSON.stringify({
              trust: 'untrusted',
              path: rel,
              truncated: st.size > MAX_READ_BYTES,
              content: scrub(buf.subarray(0, bytesRead).toString('utf8')),
            }),
          };
        } finally {
          await fh.close();
        }
      }
      case 'write_file': {
        const rel = opts.args.path;
        const content = opts.args.content;
        if (typeof rel !== 'string' || typeof content !== 'string') {
          return { ok: false, output: JSON.stringify({ error: 'INVALID_ARGUMENTS' }) };
        }
        if (Buffer.byteLength(content, 'utf8') > 512 * 1024) {
          return { ok: false, output: JSON.stringify({ error: 'CONTENT_TOO_LARGE' }) };
        }
        await writeFileInRoot(opts.workspaceDir, rel, content, { mode: 0o644, mkdirs: true });
        return {
          ok: true,
          output: JSON.stringify({ written: rel, bytes: Buffer.byteLength(content, 'utf8') }),
        };
      }
      case 'list_files': {
        const raw = typeof opts.args.path === 'string' ? opts.args.path : '';
        const rel = raw === '.' ? '' : raw;
        const { fh } = await openDirInRoot(opts.workspaceDir, rel);
        try {
          const entries = await fs.readdir(`/proc/self/fd/${fh.fd}`, { withFileTypes: true });
          const sliced = entries.slice(0, MAX_LIST_ENTRIES).map((e) => ({
            name: e.name,
            type: e.isDirectory() ? 'dir' : e.isFile() ? 'file' : 'other',
          }));
          return {
            ok: true,
            output: JSON.stringify({
              trust: 'untrusted',
              path: rel || '.',
              truncated: entries.length > MAX_LIST_ENTRIES,
              entries: sliced,
            }),
          };
        } finally {
          await fh.close();
        }
      }
      case 'run_check': {
        if (!opts.invokeGatewayTool) {
          return { ok: false, output: JSON.stringify({ error: 'TOOL_GATEWAY_UNAVAILABLE' }) };
        }
        const toolName = typeof opts.args.tool === 'string' ? opts.args.tool : '';
        if (!toolName) {
          return { ok: false, output: JSON.stringify({ error: 'TOOL_NAME_REQUIRED' }) };
        }
        const res = await opts.invokeGatewayTool(toolName, opts.args.input ?? {});
        if (res.status === 'refused') {
          return {
            ok: false,
            output: JSON.stringify({ error: 'TOOL_REFUSED', reasonCodes: res.reasonCodes }),
          };
        }
        return {
          ok: true,
          output: JSON.stringify({
            trust: 'untrusted',
            content: scrub(res.output.content),
            bytes: res.output.bytes,
          }),
        };
      }
      default:
        return { ok: false, output: JSON.stringify({ error: 'UNKNOWN_TOOL' }) };
    }
  } catch (err) {
    const code =
      err instanceof PathGuardError
        ? `PATH_${err.reason}`
        : (err as NodeJS.ErrnoException).code === 'ENOENT'
          ? 'ENOENT'
          : (err as NodeJS.ErrnoException).code === 'ELOOP'
            ? 'SYMLINK_REFUSED'
            : 'IO_ERROR';
    return { ok: false, output: JSON.stringify({ error: code }) };
  }
}
