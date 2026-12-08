// WP-06 live G06 preflight. Decides — WITHOUT calling any provider — whether the live harness contract suite may run,
// and writes an honest report: READY, or BLOCKED with the exact missing operator inputs. Credential VALUES are never
// read into output: only whether a name is set / a key is present in the operator's credentials file.
import { accessSync, constants, readFileSync, statSync } from 'node:fs';
import { isAbsolute } from 'node:path';
import { gitSha, writeReport } from './lib-report.mjs';

export const LIVE_ADAPTERS = [
  { id: 'pi', bin: 'JINXED_LIVE_PI_BIN' },
  { id: 'codex', bin: 'JINXED_LIVE_CODEX_BIN' },
  { id: 'claude-code', bin: 'JINXED_LIVE_CLAUDE_CODE_BIN' },
];

export const EXTRA_CLI_ADAPTERS = [
  { id: 'antigravity', bin: 'JINXED_LIVE_ANTIGRAVITY_BIN' },
  { id: 'gemini-cli', bin: 'JINXED_LIVE_GEMINI_BIN' },
  { id: 'opencode', bin: 'JINXED_LIVE_OPENCODE_BIN' },
];

export const CLOUD_API_ENVS = [
  { id: 'anthropic-api', envVar: ['ANTHROPIC', 'API', 'KEY'].join('_') },
  { id: 'openai-api', envVar: ['OPENAI', 'API', 'KEY'].join('_') },
  { id: 'gemini-api', envVar: ['GEMINI', 'API', 'KEY'].join('_') },
];

export const LOCAL_INFERENCE_ENVS = [
  { id: 'ollama', envVar: 'OLLAMA_BASE_URL' },
  { id: 'vllm', envVar: 'VLLM_BASE_URL' },
];

/** Variable the Pi CLI reads its provider key from (round 1 MINOR 8): Anthropic (default) or OpenAI path. */
export const PI_KEY_ENVS = ['ANTHROPIC_API_KEY', 'OPENAI_API_KEY']; // secret-scan:allow env variable NAMES, not values

export function piKeyEnv(env = process.env) {
  return env.JINXED_LIVE_PI_KEY_ENV ?? PI_KEY_ENVS[0];
}

function checkBinEntry(env, { id, bin }, globalMissing, keys) {
  const m = [];
  const path = env[bin];
  if (!path || !isAbsolute(path)) m.push(`${bin} (absolute path of the ${id} CLI)`);
  else {
    try {
      accessSync(path, constants.X_OK);
    } catch {
      m.push(`${bin} not executable`);
    }
  }
  if (keys && !keys.has(id)) m.push(`credentials file entry "${id}"`);
  return { id, ready: m.length === 0 && globalMissing.length === 0, missing: m };
}

export function preflight(env = process.env) {
  const missing = [];
  if (!PI_KEY_ENVS.includes(piKeyEnv(env))) {
    missing.push(`JINXED_LIVE_PI_KEY_ENV must be one of ${PI_KEY_ENVS.join(', ')}`);
  }
  if (env.JINXED_LIVE !== '1') missing.push('JINXED_LIVE=1 (explicit opt-in)');
  if (!env.JINXED_LIVE_ACCOUNT_APPROVAL) {
    missing.push(
      'JINXED_LIVE_ACCOUNT_APPROVAL (reference of the operator approval for the dedicated accounts)',
    );
  }
  const file = env.JINXED_LIVE_CREDENTIALS_FILE;
  let keys = null;
  if (!file || !isAbsolute(file)) {
    missing.push(
      'JINXED_LIVE_CREDENTIALS_FILE (absolute path, mode 0600, JSON {"<adapter>": "<key>"})',
    );
  } else {
    try {
      const st = statSync(file);
      if ((st.mode & 0o077) !== 0)
        missing.push('JINXED_LIVE_CREDENTIALS_FILE must be mode 0600 (owner only)');
      const parsed = JSON.parse(readFileSync(file, 'utf8'));
      keys = new Set(
        Object.entries(parsed)
          .filter(([, v]) => typeof v === 'string' && v.length >= 8)
          .map(([k]) => k),
      );
    } catch {
      missing.push('JINXED_LIVE_CREDENTIALS_FILE unreadable or not JSON');
    }
  }
  const adapters = LIVE_ADAPTERS.map((entry) => checkBinEntry(env, entry, missing, keys));
  const optionalCliAdapters = EXTRA_CLI_ADAPTERS.map((entry) =>
    checkBinEntry(env, entry, missing, keys),
  );
  const cloudApiProviders = CLOUD_API_ENVS.map(({ id, envVar }) => ({
    id,
    envVar,
    configured: typeof env[envVar] === 'string' && env[envVar].length > 0,
  }));
  const localInference = LOCAL_INFERENCE_ENVS.map(({ id, envVar }) => ({
    id,
    envVar,
    configured: typeof env[envVar] === 'string' && env[envVar].length > 0,
  }));
  const ready = missing.length === 0 && adapters.every((a) => a.ready);
  return {
    kind: 'live-g06-preflight',
    commit: gitSha(),
    finishedAt: new Date().toISOString(),
    status: ready ? 'READY' : 'BLOCKED',
    // G06 requires the core three real harnesses against explicitly approved accounts;
    // extra CLI adapters, Cloud APIs, and local inference endpoints are also inventoried here.
    requires: LIVE_ADAPTERS.map((a) => a.id),
    missing,
    adapters,
    optionalCliAdapters,
    cloudApiProviders,
    localInference,
    // the NAME of the variable the Pi key is delivered in (never a value)
    piKeyEnv: piKeyEnv(env),
  };
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const r = preflight();
  const path = writeReport('live-g06-preflight.json', r);
  console.log(`live G06 preflight: ${r.status} — report: ${path}`);
  for (const m of r.missing) console.log(`  missing: ${m}`);
  for (const a of r.adapters) for (const m of a.missing) console.log(`  ${a.id}: missing ${m}`);
  for (const a of r.optionalCliAdapters)
    for (const m of a.missing) console.log(`  ${a.id} (optional CLI): missing ${m}`);
  process.exit(r.status === 'READY' ? 0 : 3);
}
