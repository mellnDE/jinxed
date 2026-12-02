/** Typed API error codes. Spec ref: §15. */
export const ERROR_CODES = [
  'UNAUTHENTICATED',
  'FORBIDDEN',
  'NOT_FOUND',
  'CONFLICT',
  'VALIDATION_ERROR',
  'POLICY_DENIED',
  'APPROVAL_REQUIRED',
  'BUDGET_EXCEEDED',
  'UNSUPPORTED',
  'RATE_LIMITED',
  'DEPENDENCY_UNAVAILABLE',
] as const;
export type ErrorCode = (typeof ERROR_CODES)[number];

export const ERROR_HTTP_STATUS: Record<ErrorCode, number> = {
  UNAUTHENTICATED: 401,
  FORBIDDEN: 403,
  NOT_FOUND: 404,
  CONFLICT: 409,
  VALIDATION_ERROR: 400,
  POLICY_DENIED: 403,
  APPROVAL_REQUIRED: 409,
  BUDGET_EXCEEDED: 402,
  UNSUPPORTED: 501,
  RATE_LIMITED: 429,
  DEPENDENCY_UNAVAILABLE: 503,
};

export class JinxedError extends Error {
  override name = 'JinxedError';
  constructor(
    public readonly code: ErrorCode,
    message: string,
    public readonly details?: Record<string, unknown>,
  ) {
    super(message);
  }
  get httpStatus(): number {
    return ERROR_HTTP_STATUS[this.code];
  }
}

export interface ErrorBody {
  error: { code: ErrorCode; message: string; requestId: string; details?: Record<string, unknown> };
}
