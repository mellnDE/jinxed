/** Display helpers. Pure functions; no data is ever invented — missing values render as "unknown". */

export function fmtTime(iso: string | null | undefined): string {
  if (!iso) return '—';
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? '—' : d.toISOString().replace('T', ' ').slice(0, 19) + 'Z';
}

export function fmtDuration(ms: number | null | undefined): string {
  if (ms === null || ms === undefined) return 'unknown';
  if (ms < 1000) return `${ms} ms`;
  const s = Math.round(ms / 1000);
  if (s < 60) return `${s} s`;
  const m = Math.floor(s / 60);
  return `${m} min ${s % 60} s`;
}

export function fmtInt(n: number | null | undefined): string {
  return n === null || n === undefined ? 'unknown' : n.toLocaleString('en-US');
}

/** Cost amounts are stored in micro-units of the budget currency (no provider price table exists yet). */
export function fmtMicros(n: number | null | undefined): string {
  if (n === null || n === undefined) return 'unknown';
  return `${(n / 1_000_000).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 6 })} units`;
}

export function shortId(id: string): string {
  return id.slice(0, 8);
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const isUuid = (v: unknown): v is string => typeof v === 'string' && UUID_RE.test(v);

export const TERMINAL_STATES = new Set(['COMPLETED', 'CANCELLED', 'FAILED', 'TIMED_OUT']);
