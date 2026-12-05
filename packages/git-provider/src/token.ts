import { inspect } from 'node:util';
import { GitProviderError } from './errors';

/**
 * Permission groups of a scoped installation token (spec §10.1: "getrennte Read/Write/Merge Credentials soweit
 * möglich"). The gateway mints a separate token per action group and repository; a token never carries more.
 */
export const PERMISSION_GROUPS = ['read', 'write', 'merge'] as const;
export type PermissionGroup = (typeof PERMISSION_GROUPS)[number];

/**
 * A short-lived, repository- and permission-scoped provider token. The material is private: it never serializes
 * (toJSON / inspect / toString are redacted) and can only be read by an adapter through `use`, which also refuses
 * after expiry or revocation.
 */
export class ProviderToken {
  readonly #value: string;
  #revoked = false;
  constructor(
    value: string,
    readonly provider: string,
    readonly installationId: string,
    readonly repositories: readonly string[],
    readonly permission: PermissionGroup,
    readonly expiresAt: Date,
    private readonly now: () => Date = () => new Date(),
  ) {
    this.#value = value;
  }
  use<T>(provider: string, fn: (value: string) => T): T {
    if (provider !== this.provider) {
      throw new GitProviderError('UNAUTHORIZED', 'token used with another provider');
    }
    if (this.#revoked) throw new GitProviderError('UNAUTHORIZED', 'token revoked');
    if (this.now().getTime() >= this.expiresAt.getTime()) {
      throw new GitProviderError('UNAUTHORIZED', 'token expired');
    }
    return fn(this.#value);
  }
  covers(providerRepoId: string, permission: PermissionGroup): boolean {
    const rank = { read: 0, write: 1, merge: 2 } as const;
    return (
      this.repositories.includes(providerRepoId) &&
      (permission === 'read' || rank[this.permission] >= rank[permission]) &&
      // merge tokens carry merge rights, write tokens carry write rights; a merge token can also write (GitHub's
      // merge needs contents:write) but a write token can never merge
      !(permission === 'merge' && this.permission !== 'merge')
    );
  }
  revoke(): void {
    this.#revoked = true;
  }
  toJSON() {
    return {
      provider: this.provider,
      installationId: this.installationId,
      repositories: [...this.repositories],
      permission: this.permission,
      expiresAt: this.expiresAt.toISOString(),
      value: '[REDACTED]',
    };
  }
  [inspect.custom]() {
    return `ProviderToken(${this.provider}, ${this.permission}, [REDACTED])`;
  }
  toString() {
    return `ProviderToken(${this.provider}, ${this.permission})`;
  }
}
