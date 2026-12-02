import { createHash } from 'node:crypto';
import type { FastifyRequest } from 'fastify';
import { JinxedError } from '@jinxed/contracts';
import type { AuthzPrincipal } from '@jinxed/authz';

export function requirePrincipal(req: FastifyRequest): AuthzPrincipal {
  if (!req.principal) throw new JinxedError('UNAUTHENTICATED', 'authentication required');
  return req.principal;
}

/** Parses `If-Match: "<n>"` (or a bare integer). Required on PATCH/DELETE and lifecycle actions. */
export function requireIfMatch(req: FastifyRequest): number {
  const raw = req.headers['if-match'];
  if (typeof raw !== 'string')
    throw new JinxedError('VALIDATION_ERROR', 'If-Match header required');
  const m = /^\s*(?:W\/)?"?(\d{1,9})"?\s*$/.exec(raw);
  if (!m?.[1]) throw new JinxedError('VALIDATION_ERROR', 'invalid If-Match header');
  return Number(m[1]);
}

export const etag = (version: number) => `"${version}"`;

const IDEM_RE = /^[A-Za-z0-9._:-]{8,200}$/;
export function requireIdempotencyKey(req: FastifyRequest): string {
  const raw = req.headers['idempotency-key'];
  if (typeof raw !== 'string' || !IDEM_RE.test(raw)) {
    throw new JinxedError(
      'VALIDATION_ERROR',
      'Idempotency-Key header required (8-200 chars of [A-Za-z0-9._:-])',
    );
  }
  return raw;
}

function canonical(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(canonical);
  if (v && typeof v === 'object') {
    return Object.fromEntries(
      Object.keys(v as object)
        .sort()
        .map((k) => [k, canonical((v as Record<string, unknown>)[k])]),
    );
  }
  return v;
}
export const requestHash = (body: unknown) =>
  createHash('sha256')
    .update(JSON.stringify(canonical(body ?? null)))
    .digest('hex');

export const iso = (d: Date | string | null) =>
  d === null ? null : d instanceof Date ? d.toISOString() : new Date(d).toISOString();

export interface Page {
  limit: number;
  after: string | undefined;
}
export function paginate<T extends { id: string }>(
  items: T[],
  page: Page,
): { items: T[]; nextCursor: string | null } {
  const sorted = [...items].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  const from = page.after ? sorted.filter((i) => i.id > page.after!) : sorted;
  const slice = from.slice(0, page.limit);
  return {
    items: slice,
    nextCursor: from.length > page.limit ? (slice[slice.length - 1]?.id ?? null) : null,
  };
}

/** Keyset page result for rows fetched with `LIMIT limit + 1` ordered by id. */
export function pageOf<T extends { id: string }>(
  rows: T[],
  limit: number,
): { items: T[]; nextCursor: string | null } {
  const items = rows.slice(0, limit);
  return {
    items,
    nextCursor: rows.length > limit ? (items[items.length - 1]?.id ?? null) : null,
  };
}
