#!/usr/bin/env node
import { spawn } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

export const VALID_HARNESSES = new Set([
  'fake',
  'anthropic-api',
  'openai-api',
  'gemini-api',
  'ollama',
  'vllm',
  'openai-compat',
  'pi',
  'codex',
  'claude-code',
  'antigravity',
  'gemini-cli',
  'opencode',
  'mcp-bridge',
]);

export const VALID_AUTH_MODES = new Set([
  'fake',
  'api_key',
  'local_no_auth',
  'operator_cli_session',
  'mcp_bridge',
]);

export const VALID_EXECUTION_MODES = new Set([
  'in_process',
  'proxy_api',
  'headless_cli',
  'interactive_bridge',
]);

export const VALID_CAPABILITY_STATUSES = new Set(['fake', 'unverified', 'operator_attested']);

const WORKER_NAME_RE = /^[a-z0-9][a-z0-9._-]{0,62}$/;

/**
 * Loads and validates a Track M2.5 multi-agent worker pool manifest (JSON).
 * Fails closed on unknown harnesses/modes, invalid URLs, or missing names.
 */
export function loadPoolManifest(filePath) {
  const abs = resolve(filePath);
  const raw = JSON.parse(readFileSync(abs, 'utf8'));
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('Pool manifest must be a JSON object');
  }
  if (typeof raw.apiUrl !== 'string' || raw.apiUrl.length === 0) {
    throw new Error('Pool manifest requires apiUrl');
  }
  const u = new URL(raw.apiUrl);
  if ((u.protocol !== 'http:' && u.protocol !== 'https:') || u.username || u.password) {
    throw new Error('Pool manifest apiUrl must be http/https without embedded credentials');
  }
  if (!Array.isArray(raw.workers) || raw.workers.length === 0) {
    throw new Error('Pool manifest requires a non-empty workers array');
  }

  const defaults =
    raw.defaults && typeof raw.defaults === 'object' && !Array.isArray(raw.defaults)
      ? raw.defaults
      : {};

  const seenNames = new Set();
  const workers = raw.workers.map((w, idx) => {
    if (!w || typeof w !== 'object' || Array.isArray(w)) {
      throw new Error(`workers[${idx}] must be an object`);
    }
    if (typeof w.name !== 'string' || !WORKER_NAME_RE.test(w.name)) {
      throw new Error(`workers[${idx}].name must match ${WORKER_NAME_RE.source}`);
    }
    if (seenNames.has(w.name)) {
      throw new Error(`Duplicate worker name in pool manifest: ${w.name}`);
    }
    seenNames.add(w.name);

    const harness = w.harness ?? defaults.harness;
    if (typeof harness !== 'string' || !VALID_HARNESSES.has(harness)) {
      throw new Error(`workers[${idx}].harness is invalid: ${String(harness)}`);
    }

    const authMode = w.authMode ?? defaults.authMode;
    if (
      authMode !== undefined &&
      (typeof authMode !== 'string' || !VALID_AUTH_MODES.has(authMode))
    ) {
      throw new Error(`workers[${idx}].authMode is invalid: ${String(authMode)}`);
    }

    const executionMode = w.executionMode ?? defaults.executionMode;
    if (
      executionMode !== undefined &&
      (typeof executionMode !== 'string' || !VALID_EXECUTION_MODES.has(executionMode))
    ) {
      throw new Error(`workers[${idx}].executionMode is invalid: ${String(executionMode)}`);
    }

    const capabilityStatus = w.capabilityStatus ?? defaults.capabilityStatus;
    if (
      capabilityStatus !== undefined &&
      (typeof capabilityStatus !== 'string' || !VALID_CAPABILITY_STATUSES.has(capabilityStatus))
    ) {
      throw new Error(
        `workers[${idx}].capabilityStatus is invalid (validated cannot be asserted locally): ${String(capabilityStatus)}`,
      );
    }

    if (authMode === 'operator_cli_session' && w.operatorTermsAck !== true) {
      throw new Error(`workers[${idx}] with operator_cli_session requires operatorTermsAck: true`);
    }

    if (
      !w.enrollmentTokenEnv &&
      !w.sessionTokenEnv &&
      !w.enrollmentToken &&
      !defaults.enrollmentTokenEnv
    ) {
      throw new Error(
        `workers[${idx}] (${w.name}) requires enrollmentTokenEnv, sessionTokenEnv, or enrollmentToken`,
      );
    }

    return {
      ...w,
      harness,
      ...(authMode !== undefined ? { authMode } : {}),
      ...(executionMode !== undefined ? { executionMode } : {}),
      ...(capabilityStatus !== undefined ? { capabilityStatus } : {}),
    };
  });

  return {
    apiUrl: raw.apiUrl.replace(/\/$/, ''),
    defaults,
    workers,
  };
}

/**
 * Builds an explicit isolated process environment for one worker (no parent host secret leakage).
 */
export function buildWorkerEnv(entry, manifest, baseEnv = process.env) {
  const defaults = manifest.defaults ?? {};
  const profile = String(
    entry.profile ?? defaults.profile ?? baseEnv.JINXED_PROFILE ?? 'development',
  );

  const env = {
    PATH: baseEnv.PATH ?? '/usr/local/bin:/usr/bin:/bin',
    HOME: baseEnv.HOME ?? '/tmp',
    LANG: baseEnv.LANG ?? 'C.UTF-8',
    TZ: baseEnv.TZ ?? 'UTC',
    JINXED_PROFILE: profile,
    JINXED_API_URL: manifest.apiUrl,
    JINXED_WORKER_API_URL: manifest.apiUrl,
    JINXED_WORKER_NAME: entry.name,
    JINXED_WORKER_HARNESS: entry.harness,
    JINXED_WORKER_SANDBOX_TIER: String(entry.sandboxTier ?? defaults.sandboxTier ?? 'container'),
    JINXED_WORKER_WORKSPACE_ROOT: String(
      entry.workspaceRoot ?? defaults.workspaceRoot ?? `/tmp/jinxed-pool/${entry.name}`,
    ),
  };

  if (entry.sessionTokenEnv) {
    const sess = baseEnv[entry.sessionTokenEnv];
    if (!sess) {
      throw new Error(
        `Missing session token env var ${entry.sessionTokenEnv} for worker ${entry.name}`,
      );
    }
    env.JINXED_WORKER_SESSION_TOKEN = sess;
  } else if (entry.enrollmentTokenEnv ?? defaults.enrollmentTokenEnv) {
    const varName = entry.enrollmentTokenEnv ?? defaults.enrollmentTokenEnv;
    const tok = baseEnv[varName];
    if (!tok) {
      throw new Error(`Missing enrollment token env var ${varName} for worker ${entry.name}`);
    }
    env.JINXED_WORKER_ENROLLMENT_TOKEN = tok;
  } else if (typeof entry.enrollmentToken === 'string' && entry.enrollmentToken.length > 0) {
    env.JINXED_WORKER_ENROLLMENT_TOKEN = entry.enrollmentToken; // secret-scan:allow copies caller-provided enrollment token to isolated worker env
  }

  const optionalStrings = [
    ['authMode', 'JINXED_WORKER_AUTH_MODE'],
    ['executionMode', 'JINXED_WORKER_EXECUTION_MODE'],
    ['capabilityStatus', 'JINXED_WORKER_CAPABILITY_STATUS'],
    ['providerConnectionId', 'JINXED_WORKER_PROVIDER_CONNECTION_ID'],
    ['modelFamily', 'JINXED_WORKER_MODEL_FAMILY'],
    ['servesRole', 'JINXED_WORKER_SERVES_ROLE'],
    ['executable', 'JINXED_WORKER_EXECUTABLE'],
    ['operatorHomeDir', 'JINXED_WORKER_OPERATOR_HOME_DIR'],
  ];
  for (const [key, envKey] of optionalStrings) {
    const val = entry[key] ?? defaults[key];
    if (typeof val === 'string' && val.length > 0) {
      env[envKey] = val;
    }
  }

  if (entry.operatorTermsAck === true || defaults.operatorTermsAck === true) {
    env.JINXED_WORKER_OPERATOR_TERMS_ACK = 'true';
  }
  if (entry.nativeModeAck === true || defaults.nativeModeAck === true) {
    env.JINXED_WORKER_NATIVE_MODE_ACK = 'true';
  }
  if (entry.workspaceQuotaMb !== undefined || defaults.workspaceQuotaMb !== undefined) {
    env.JINXED_WORKER_WORKSPACE_QUOTA_MB = String(
      entry.workspaceQuotaMb ?? defaults.workspaceQuotaMb,
    );
  }
  if (Array.isArray(entry.supportedRoles)) {
    env.JINXED_WORKER_ROLES = entry.supportedRoles.join(',');
  }

  return env;
}

export async function runPoolCli(argv = process.argv.slice(2)) {
  const flagIdx = argv.indexOf('--manifest');
  const manifestPath = flagIdx >= 0 ? argv[flagIdx + 1] : argv[0];
  if (!manifestPath) {
    throw new Error('Usage: pnpm worker:pool --manifest <path-to-jinxed-workers.json>');
  }

  const manifest = loadPoolManifest(manifestPath);
  const tsxCli = resolve('node_modules/tsx/dist/cli.mjs');
  if (!existsSync(tsxCli)) {
    throw new Error(`tsx CLI not found at ${tsxCli}`);
  }

  const children = [];
  for (const entry of manifest.workers) {
    if (entry.harness === 'mcp-bridge' || entry.executionMode === 'interactive_bridge') {
      process.stdout.write(
        `[worker-pool] ${entry.name}: mcp-bridge is launched over stdio by your IDE/MCP client (pnpm mcp-bridge)\n`,
      );
      continue;
    }
    const env = buildWorkerEnv(entry, manifest, process.env);
    const child = spawn(process.execPath, [tsxCli, 'apps/worker/src/main.ts'], {
      shell: false,
      stdio: 'inherit',
      env,
    });
    children.push({ name: entry.name, child });
    process.stdout.write(
      `[worker-pool] started ${entry.name} (harness=${entry.harness}, pid=${child.pid ?? 'unknown'})\n`,
    );
  }

  const shutdown = (sig) => {
    for (const c of children) {
      if (!c.child.killed) c.child.kill(sig);
    }
  };
  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));

  await Promise.all(
    children.map(
      ({ name, child }) =>
        new Promise((resolveExit) => {
          child.on('exit', (code, signal) => {
            process.stdout.write(
              `[worker-pool] ${name} exited (code=${String(code)}, signal=${String(signal)})\n`,
            );
            resolveExit();
          });
        }),
    ),
  );
}

const isEntrypoint =
  typeof process.argv[1] === 'string' &&
  import.meta.url === pathToFileURL(resolve(process.argv[1])).href;

if (isEntrypoint) {
  runPoolCli().catch((err) => {
    process.stderr.write(`${err instanceof Error ? err.message : String(err)}\n`);
    process.exit(1);
  });
}
