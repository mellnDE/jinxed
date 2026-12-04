/**
 * Typed adapter errors (WP-06). Optional operations a harness does not support fail with `UNSUPPORTED` — never a
 * silent no-op (spec §6.1). Messages never contain credential material or provider output.
 */
export const HARNESS_ERROR_CODES = [
  'UNSUPPORTED',
  'UNKNOWN_SESSION',
  'SESSION_STATE',
  'INVALID_CONFIG',
  'CREDENTIAL_UNAVAILABLE',
  'LOCKED_SENSITIVE',
  'FORBIDDEN_LAUNCH',
  'TRANSPORT_FAILED',
  'INVALID_CHECKPOINT',
  'UNSAFE_WORKSPACE',
] as const;
export type HarnessErrorCode = (typeof HARNESS_ERROR_CODES)[number];

export class HarnessError extends Error {
  override name = 'HarnessError';
  constructor(
    readonly code: HarnessErrorCode,
    readonly reason: string = code,
  ) {
    super(`harness ${code}: ${reason}`);
  }
}

export const unsupported = (op: string) => new HarnessError('UNSUPPORTED', `operation ${op}`);
