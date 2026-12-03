import { JinxedError, type ErrorCode } from '@jinxed/contracts';
import type { DenyReason } from '@jinxed/authz';

/** Same body for "does not exist" and "exists but not visible" (no object enumeration, spec §15). */
export const notFound = () => new JinxedError('NOT_FOUND', 'not found');

export function denyToError(reason: DenyReason): JinxedError {
  switch (reason) {
    case 'NOT_VISIBLE':
    case 'INVALID_RESOURCE':
      return notFound();
    case 'RESOURCE_READ_ONLY':
      return new JinxedError('CONFLICT', 'project is read-only in its current lifecycle state');
    default:
      return new JinxedError('FORBIDDEN', 'not permitted', { reason });
  }
}

const PG_CUSTOM: Record<string, ErrorCode> = {
  JX404: 'NOT_FOUND',
  JX403: 'FORBIDDEN',
  JX409: 'CONFLICT',
  JX402: 'BUDGET_EXCEEDED',
  JX422: 'VALIDATION_ERROR',
};

/**
 * Maps database errors to typed API errors without echoing DB internals. Our own SQLSTATE JX*** messages are
 * authored in migration 0004 and contain no data, so they are passed through.
 */
export function fromDbError(err: unknown): JinxedError | null {
  const e = err as { code?: unknown; message?: unknown };
  if (typeof e?.code !== 'string') return null;
  const custom = PG_CUSTOM[e.code];
  if (custom) {
    return custom === 'NOT_FOUND'
      ? notFound()
      : new JinxedError(custom, typeof e.message === 'string' ? e.message : 'rejected');
  }
  switch (e.code) {
    case '23505':
      return new JinxedError('CONFLICT', 'resource already exists');
    case '23503':
      return new JinxedError('VALIDATION_ERROR', 'referenced resource is not available');
    case '23514':
    case '22P02':
    case '22001':
      return new JinxedError('VALIDATION_ERROR', 'invalid value');
    case '42501':
      // RLS WITH CHECK or privilege failure: authz and DB disagree → fail closed.
      return new JinxedError('FORBIDDEN', 'not permitted');
    default:
      return null;
  }
}
