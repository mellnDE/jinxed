import { randomBytes, randomUUID } from 'node:crypto';
import { inspect } from 'node:util';
import { JinxedError } from '@jinxed/contracts';

/**
 * Secret Broker port (spec §8.1, ADR-0007). The database stores only references (`jinxed.secret_refs`); material is
 * released as a short-lived, purpose- and scope-bound HANDLE to trusted gateways (Action Broker executors). A handle
 * never serializes its material (toJSON/inspect are redacted), cannot be used after expiry, revocation or rotation,
 * and only for the purpose it was issued for.
 */
export interface SecretScope {
  organizationId: string;
  projectId: string;
  principalId: string;
}

export interface SecretHandle {
  readonly handleId: string;
  readonly ref: string;
  readonly purpose: string;
  readonly expiresAt: Date;
  /** Runs fn with the material. Throws when expired, revoked or used for another purpose. */
  use<T>(purpose: string, fn: (material: string) => T): T;
  toJSON(): Record<string, unknown>;
}

export interface SecretBroker {
  readonly kind: 'fake' | 'external';
  resolve(ref: string, purpose: string, scope: SecretScope): Promise<SecretHandle>;
  revoke(handleId: string): Promise<void>;
  /** Rotates the material behind a ref; all handles issued before become unusable. */
  rotate(ref: string): Promise<{ ref: string; version: number }>;
}

/** A registered secret reference as stored in `jinxed.secret_refs` (no material). */
export interface RegisteredSecretRef {
  ref: string;
  organizationId: string;
  projectId: string;
  purposes: readonly string[];
}

/**
 * Port-level enforcement of the REGISTERED binding (review WP-03 #9), independent of the backend: the purpose must be
 * one of the purposes registered for the ref and the scope must be the ref's project. Only then is the backend asked
 * (which applies its own checks again). Every executor resolves secrets through this function.
 */
export async function resolveRegistered(
  broker: SecretBroker,
  registered: RegisteredSecretRef,
  purpose: string,
  scope: SecretScope,
): Promise<SecretHandle> {
  if (!registered.purposes.includes(purpose)) throw denied('PURPOSE_NOT_REGISTERED');
  if (
    registered.organizationId !== scope.organizationId ||
    registered.projectId !== scope.projectId
  ) {
    throw denied('SCOPE_MISMATCH');
  }
  return broker.resolve(registered.ref, purpose, scope);
}

export const SECRET_REF_RE = /^(fake|vault|kms):\/\/[A-Za-z0-9._/-]{1,200}$/; // secret-scan:allow regex source, not a credential
export const HANDLE_TTL_MS = 60_000;

const denied = (reason: string) =>
  new JinxedError('FORBIDDEN', 'secret not available for this purpose/scope', { reason });

interface HandleState {
  revoked: boolean;
}

class Handle implements SecretHandle {
  readonly #material: string;
  readonly #state: HandleState;
  readonly #isCurrent: () => boolean;
  constructor(
    readonly handleId: string,
    readonly ref: string,
    readonly purpose: string,
    readonly expiresAt: Date,
    material: string,
    state: HandleState,
    isCurrent: () => boolean,
    private readonly now: () => Date,
  ) {
    this.#material = material;
    this.#state = state;
    this.#isCurrent = isCurrent;
  }
  use<T>(purpose: string, fn: (material: string) => T): T {
    if (purpose !== this.purpose) throw denied('PURPOSE_MISMATCH');
    if (this.#state.revoked) throw denied('HANDLE_REVOKED');
    if (!this.#isCurrent()) throw denied('SECRET_ROTATED');
    if (this.now().getTime() >= this.expiresAt.getTime()) throw denied('HANDLE_EXPIRED');
    return fn(this.#material);
  }
  toJSON() {
    return {
      handleId: this.handleId,
      ref: this.ref,
      purpose: this.purpose,
      expiresAt: this.expiresAt.toISOString(),
      material: '[REDACTED]',
    };
  }
  [inspect.custom]() {
    return `SecretHandle(${this.handleId}, ${this.ref}, [REDACTED])`;
  }
  toString() {
    return `SecretHandle(${this.handleId})`;
  }
}

interface FakeEntry {
  organizationId: string;
  projectId: string;
  purposes: readonly string[];
  version: number;
  material: string;
}

/**
 * FAKE secret broker for development and tests. Every value is synthetic, contains a canary marker
 * `JINXED_CANARY_<random>` assembled at runtime (never a literal in the repository) and is labelled dev-only.
 * Leak tests scan logs, API responses, DB rows, audit rows and stored objects for these canaries.
 */
export class FakeSecretBroker implements SecretBroker {
  readonly kind = 'fake' as const;
  readonly #entries = new Map<string, FakeEntry>();
  readonly #handles = new Map<string, HandleState>();
  readonly #issued: string[] = [];
  constructor(private readonly now: () => Date = () => new Date()) {}

  /** Test/dev setup: binds a fake ref to one project and a set of purposes. */
  register(
    ref: string,
    binding: { organizationId: string; projectId: string; purposes: string[] },
  ) {
    if (!SECRET_REF_RE.test(ref) || !ref.startsWith('fake://')) {
      throw new Error('fake broker only serves fake:// refs');
    }
    this.#entries.set(ref, { ...binding, version: 1, material: this.#mint() });
  }

  #mint(): string {
    const canary = ['JINXED', 'CANARY', randomBytes(12).toString('hex')].join('_');
    this.#issued.push(canary);
    return `${canary}-fake-dev-only`;
  }

  /** TEST ONLY: every canary this broker ever minted (to scan sinks for leaks). */
  canariesForLeakTests(): readonly string[] {
    return [...this.#issued];
  }

  async resolve(ref: string, purpose: string, scope: SecretScope): Promise<SecretHandle> {
    if (!SECRET_REF_RE.test(ref)) throw denied('INVALID_REF');
    const e = this.#entries.get(ref);
    if (!e) throw denied('UNKNOWN_REF');
    if (e.organizationId !== scope.organizationId || e.projectId !== scope.projectId) {
      throw denied('SCOPE_MISMATCH');
    }
    if (!e.purposes.includes(purpose)) throw denied('PURPOSE_NOT_ALLOWED');
    const state: HandleState = { revoked: false };
    const handleId = randomUUID();
    this.#handles.set(handleId, state);
    const version = e.version;
    return new Handle(
      handleId,
      ref,
      purpose,
      new Date(this.now().getTime() + HANDLE_TTL_MS),
      e.material,
      state,
      () => this.#entries.get(ref)?.version === version,
      this.now,
    );
  }

  async revoke(handleId: string): Promise<void> {
    const s = this.#handles.get(handleId);
    if (s) s.revoked = true;
  }

  async rotate(ref: string): Promise<{ ref: string; version: number }> {
    const e = this.#entries.get(ref);
    if (!e) throw denied('UNKNOWN_REF');
    e.version += 1;
    e.material = this.#mint();
    return { ref, version: e.version };
  }
}

/**
 * Selects the broker for a profile. Production has no implemented backend yet (operator decision, ADR-0007), so the
 * production profile FAILS CLOSED unless an external broker is supplied.
 */
export function createSecretBroker(opts: {
  profile: string;
  external?: SecretBroker;
}): SecretBroker {
  if (opts.external) return opts.external;
  if (opts.profile === 'production') {
    throw new Error(
      'no production secret backend configured: secret manager/KMS is an operator decision (ADR-0007)',
    );
  }
  return new FakeSecretBroker();
}
