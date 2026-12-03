/**
 * Structured, redacted logging. Spec refs: §3 Telemetrie, §8.4, §17.
 * Redaction is defence in depth; callers must still never log secrets.
 */
export type LogLevel = 'debug' | 'info' | 'warn' | 'error';
const ORDER: Record<LogLevel, number> = { debug: 10, info: 20, warn: 30, error: 40 };

const SENSITIVE_KEY =
  /pass(word)?|secret|token|authorization|cookie|api[-_]?key|credential|private[-_]?key|session[-_]?key/i;
type Replacer = (match: string, ...groups: string[]) => string;
const full: Replacer = () => REDACTED;
const keepPrefix: Replacer = (_m, prefix = '') => `${prefix}${REDACTED}`;
const SENSITIVE_VALUE: [RegExp, Replacer][] = [
  [/\b(gh[pousr]_[A-Za-z0-9]{20,})\b/g, full],
  [/\bgithub_pat_[A-Za-z0-9_]{20,}\b/g, full],
  [/\b(sk-[A-Za-z0-9_-]{16,})\b/g, full],
  [/\b(AKIA[0-9A-Z]{16})\b/g, full],
  [/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g, full],
  // URL userinfo: keep the scheme and user name, mask the password part.
  [/([a-z][a-z0-9+.-]*:\/\/[^:\s/@]+:)[^@\s/]+@/gi, (_m, prefix = '') => `${prefix}${REDACTED}@`], // secret-scan:allow regex source, not a credential
  // password=..., token: ... inside free text
  [
    /\b((?:password|passwd|pwd|secret|token|api[-_]?key)\s*[=:]\s*)(?:"[^"]*"|'[^']*'|[^\s&;,]+)/gi,
    keepPrefix,
  ],
  [/\bBearer\s+[A-Za-z0-9._~+/-]+=*/g, full],
  [/JINXED_CANARY_[A-Za-z0-9]+/g, full],
  // jinxed worker enrollment (jxe_) and worker session (jxw_) tokens (WP-05 review round 1, MINOR 11).
  [/(?<![A-Za-z0-9])jx[ew]_[A-Za-z0-9_-]{16,}/g, full],
];
export const REDACTED = '[REDACTED]';

export function redactString(s: string): string {
  let out = s;
  for (const [re, replace] of SENSITIVE_VALUE)
    out = out.replace(re, replace as (m: string) => string);
  return out;
}

export function redact(value: unknown, depth = 0): unknown {
  if (depth > 8) return '[TRUNCATED]';
  if (typeof value === 'string') return redactString(value);
  if (Array.isArray(value)) return value.map((v) => redact(v, depth + 1));
  if (value instanceof Error) return { name: value.name, message: redactString(value.message) };
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) {
      out[k] = SENSITIVE_KEY.test(k) ? REDACTED : redact(v, depth + 1);
    }
    return out;
  }
  return value;
}

export interface Logger {
  debug(msg: string, fields?: Record<string, unknown>): void;
  info(msg: string, fields?: Record<string, unknown>): void;
  warn(msg: string, fields?: Record<string, unknown>): void;
  error(msg: string, fields?: Record<string, unknown>): void;
  child(fields: Record<string, unknown>): Logger;
}

export function createLogger(
  opts: { level?: string; base?: Record<string, unknown>; sink?: (line: string) => void } = {},
): Logger {
  const level = (opts.level ?? 'info') as LogLevel;
  const min = ORDER[level] ?? ORDER.info;
  const sink = opts.sink ?? ((line: string) => process.stdout.write(line + '\n'));
  const base = opts.base ?? {};
  const emit = (lvl: LogLevel, msg: string, fields?: Record<string, unknown>) => {
    if (ORDER[lvl] < min) return;
    const rec = redact({ ts: new Date().toISOString(), level: lvl, msg, ...base, ...fields });
    sink(JSON.stringify(rec));
  };
  return {
    debug: (m, f) => emit('debug', m, f),
    info: (m, f) => emit('info', m, f),
    warn: (m, f) => emit('warn', m, f),
    error: (m, f) => emit('error', m, f),
    child: (f) => createLogger({ level, base: { ...base, ...f }, sink }),
  };
}
