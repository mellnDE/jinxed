/**
 * Provider-neutral error taxonomy (ADR-0024). Every adapter maps its transport/HTTP failures onto these codes; callers
 * never branch on provider-specific status codes.
 *
 * `uncertain` = the provider MAY have accepted the request (timeout, connection reset after send, 5xx on a mutation).
 * An uncertain mutation is never retried blindly: the caller reconciles by reading the provider state first (spec
 * §10.3 "Nach unklarem Provider-Timeout Status abfragen, nicht blind erneut mergen").
 */
export const GIT_PROVIDER_ERROR_CODES = [
  'UNAUTHORIZED', // credential rejected / revoked / expired
  'FORBIDDEN', // credential valid but lacks the permission or repository
  'NOT_FOUND',
  'HEAD_MOVED', // expected head SHA no longer matches (GitHub/GitLab merge 409)
  'NOT_MERGEABLE', // conflicts, failed provider-side protection, closed PR (GitHub 405)
  'STALE_PARENT', // push parent is not the current branch head (no force push, ever)
  'PROTECTED_BRANCH', // provider refused a direct write to a protected branch
  'MERGE_PENDING', // an async merge request is already pending
  'RATE_LIMITED',
  'TIMEOUT',
  'UNAVAILABLE',
  'VALIDATION',
  'CONFLICT',
] as const;
export type GitProviderErrorCode = (typeof GIT_PROVIDER_ERROR_CODES)[number];

export class GitProviderError extends Error {
  readonly code: GitProviderErrorCode;
  readonly uncertain: boolean;
  readonly retryAt: Date | null;
  readonly status: number | null;
  constructor(
    code: GitProviderErrorCode,
    message: string,
    opts: { uncertain?: boolean; retryAt?: Date | null; status?: number | null } = {},
  ) {
    super(message);
    this.name = 'GitProviderError';
    this.code = code;
    this.uncertain = opts.uncertain ?? false;
    this.retryAt = opts.retryAt ?? null;
    this.status = opts.status ?? null;
  }
}

export const isGitProviderError = (e: unknown): e is GitProviderError =>
  e instanceof GitProviderError;
