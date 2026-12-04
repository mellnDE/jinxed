import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { inspect } from 'node:util';
import type { SecretBroker, SecretHandle, SecretScope } from '@jinxed/secret-broker';

/**
 * LIVE-ONLY secret broker for the G06 run (tests/live): serves the operator's provider keys from
 * JINXED_LIVE_CREDENTIALS_FILE (mode 0600, JSON {"<adapter>": "<key>"}) as short-lived, purpose- and scope-bound
 * handles — the same SecretBroker port the adapters use in production. Material is read from the file on every
 * resolve (never cached in this object), never serialized (toJSON / inspect are redacted) and never logged.
 * Refs are `vault://live/<adapter>/<projectId>`: a handle is issued only for that project and purpose.
 */
export class LiveFileSecretBroker implements SecretBroker {
  readonly kind = 'external' as const;
  readonly #revoked = new Set<string>();
  constructor(private readonly file: string) {}

  async resolve(ref: string, purpose: string, scope: SecretScope): Promise<SecretHandle> {
    const m = /^vault:\/\/live\/(pi|codex|claude-code)\/([0-9a-f-]{36})$/.exec(ref);
    if (!m || m[2] !== scope.projectId || purpose !== `harness.provider.${m[1]}`) {
      throw new Error('live secret not available for this purpose/scope');
    }
    const id = m[1]!;
    const handleId = randomUUID();
    const expiresAt = new Date(Date.now() + 60_000);
    const revoked = this.#revoked;
    const file = this.file;
    const handle: SecretHandle = {
      handleId,
      ref,
      purpose,
      expiresAt,
      use<T>(p: string, fn: (material: string) => T): T {
        if (p !== purpose || revoked.has(handleId) || Date.now() >= expiresAt.getTime()) {
          throw new Error('live secret handle unusable');
        }
        const v = (JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown>)[id];
        if (typeof v !== 'string' || v.length < 8) throw new Error('live secret missing');
        return fn(v);
      },
      toJSON: () => ({ handleId, ref, purpose, material: '[REDACTED]' }),
    };
    Object.defineProperty(handle, inspect.custom, {
      value: () => `SecretHandle(${handleId}, [REDACTED])`,
    });
    return handle;
  }

  async revoke(handleId: string): Promise<void> {
    this.#revoked.add(handleId);
  }

  async rotate(ref: string): Promise<{ ref: string; version: number }> {
    throw new Error(`rotation of ${ref} is an operator action`);
  }
}
