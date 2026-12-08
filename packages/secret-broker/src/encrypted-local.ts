import {
  createCipheriv,
  createDecipheriv,
  createHash,
  hkdfSync,
  randomBytes,
  randomUUID,
} from 'node:crypto';
import { chmod, mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { JinxedError } from '@jinxed/contracts';

export interface LocalSecretScope {
  organizationId: string;
  projectId: string | null;
  principalId?: string;
}

export interface LocalSecretHandle {
  readonly handleId: string;
  readonly ref: string;
  readonly purpose: string;
  readonly expiresAt: Date;
  use<T>(purpose: string, fn: (material: string) => T): T;
  toJSON(): Record<string, unknown>;
  toString(): string;
}

export interface LocalSecretBroker {
  readonly kind: string;
  resolve(ref: string, purpose: string, scope: LocalSecretScope): Promise<LocalSecretHandle>;
  revoke(handleId: string): Promise<void>;
  rotate(ref: string): Promise<{ ref: string; version: number }>;
}

const HANDLE_TTL_MS = 60_000;
export const LOCALENC_REF_RE = /^localenc:\/\/[a-z0-9._-]{1,64}\/[A-Za-z0-9._-]{1,80}$/;

export interface WritableSecretBroker {
  store(opts: {
    organizationId: string;
    projectId?: string | null;
    name: string;
    purposes: string[];
    plaintext: string;
    existingRef?: string | null;
  }): Promise<{ ref: string; version: number }>;
  deleteRef(ref: string, organizationId: string): Promise<void>;
  hasRef?(ref: string, organizationId: string): Promise<boolean>;
}

export function isWritableSecretBroker<B extends object>(
  broker: B,
): broker is B & WritableSecretBroker {
  return typeof (broker as Partial<WritableSecretBroker>).store === 'function';
}

interface StoredRecord {
  organizationId: string;
  projectId: string | null;
  name: string;
  purposes: string[];
  version: number;
  iv: string;
  tag: string;
  ciphertext: string;
  updatedAt: string;
}

interface StoreFile {
  version: 1;
  records: Record<string, StoredRecord>;
}

interface HandleMeta {
  ref: string;
  version: number;
  expiresAtMs: number;
  purposes: ReadonlySet<string>;
  revoked: boolean;
}

export interface EncryptedLocalSecretBrokerOptions {
  storeDir: string;
  masterKey: string;
  profile?: 'development' | 'test' | 'production';
  now?: () => Date;
}

const DEV_PLACEHOLDER = 'jinxed-dev-only-not-a-secret';

export class EncryptedLocalSecretBroker implements LocalSecretBroker, WritableSecretBroker {
  readonly kind = 'local-encrypted' as const;
  readonly #storePath: string;
  readonly #storeDir: string;
  readonly #aesKey: Buffer;
  readonly #now: () => Date;
  readonly #handles = new Map<string, HandleMeta>();
  #writeQueue: Promise<unknown> = Promise.resolve();

  constructor(opts: EncryptedLocalSecretBrokerOptions) {
    if (!opts.masterKey || opts.masterKey.length < 16) {
      throw new JinxedError(
        'DEPENDENCY_UNAVAILABLE',
        'JINXED_LOCAL_SECRET_KEY must be at least 16 characters',
      );
    }
    if (opts.profile === 'production' && opts.masterKey === DEV_PLACEHOLDER) {
      throw new JinxedError(
        'DEPENDENCY_UNAVAILABLE',
        'Refusing development placeholder JINXED_LOCAL_SECRET_KEY in production profile',
      );
    }
    this.#storeDir = opts.storeDir;
    this.#storePath = join(opts.storeDir, 'secrets.json');
    this.#aesKey = Buffer.from(
      hkdfSync(
        'sha256',
        Buffer.from(opts.masterKey, 'utf8'),
        Buffer.from('jinxed-localenc-salt-v1', 'utf8'),
        Buffer.from('jinxed-localenc-aes256gcm', 'utf8'),
        32,
      ),
    );
    this.#now = opts.now ?? (() => new Date());
  }

  #serialized<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.#writeQueue.then(fn, fn);
    this.#writeQueue = next.catch(() => undefined);
    return next;
  }

  async #readStore(): Promise<StoreFile> {
    try {
      const raw = await readFile(this.#storePath, 'utf8');
      const parsed = JSON.parse(raw) as StoreFile;
      if (parsed && parsed.version === 1 && parsed.records && typeof parsed.records === 'object') {
        return parsed;
      }
      return { version: 1, records: {} };
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
        return { version: 1, records: {} };
      }
      throw new JinxedError('DEPENDENCY_UNAVAILABLE', 'Encrypted secret store unreadable');
    }
  }

  async #writeStore(store: StoreFile): Promise<void> {
    await mkdir(this.#storeDir, { recursive: true, mode: 0o700 });
    const tmp = join(this.#storeDir, `.secrets-${randomUUID()}.tmp`);
    await writeFile(tmp, JSON.stringify(store, null, 2), { encoding: 'utf8', mode: 0o600 });
    await chmod(tmp, 0o600);
    await rename(tmp, this.#storePath);
  }

  #encrypt(plaintext: string, aad: string): { iv: string; tag: string; ciphertext: string } {
    const iv = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', this.#aesKey, iv);
    cipher.setAAD(Buffer.from(aad, 'utf8'));
    const encrypted = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
    const tag = cipher.getAuthTag();
    return {
      iv: iv.toString('base64'),
      tag: tag.toString('base64'),
      ciphertext: encrypted.toString('base64'),
    };
  }

  #decrypt(rec: StoredRecord, ref: string): string {
    const iv = Buffer.from(rec.iv, 'base64');
    const tag = Buffer.from(rec.tag, 'base64');
    const ciphertext = Buffer.from(rec.ciphertext, 'base64');
    const decipher = createDecipheriv('aes-256-gcm', this.#aesKey, iv);
    decipher.setAAD(Buffer.from(`${ref}:${rec.organizationId}`, 'utf8'));
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString('utf8');
  }

  async store(opts: {
    organizationId: string;
    projectId?: string | null;
    name: string;
    purposes: string[];
    plaintext: string;
    existingRef?: string | null;
  }): Promise<{ ref: string; version: number }> {
    if (!opts.plaintext) {
      throw new JinxedError('VALIDATION_ERROR', 'Secret plaintext must not be empty');
    }
    return this.#serialized(async () => {
      const data = await this.#readStore();
      const orgSlug = createHash('sha256')
        .update(opts.organizationId, 'utf8')
        .digest('hex')
        .slice(0, 16);
      let ref = opts.existingRef ?? `localenc://${orgSlug}/${randomUUID().replace(/-/g, '')}`;
      if (!LOCALENC_REF_RE.test(ref)) {
        ref = `localenc://${orgSlug}/${randomUUID().replace(/-/g, '')}`;
      }
      const prev = data.records[ref];
      if (prev && prev.organizationId !== opts.organizationId) {
        throw new JinxedError('FORBIDDEN', 'Secret scope mismatch', { reason: 'SCOPE_MISMATCH' });
      }
      const version = (prev?.version ?? 0) + 1;
      const enc = this.#encrypt(opts.plaintext, `${ref}:${opts.organizationId}`);
      data.records[ref] = {
        organizationId: opts.organizationId,
        projectId: opts.projectId ?? null,
        name: opts.name,
        purposes: [...opts.purposes],
        version,
        iv: enc.iv,
        tag: enc.tag,
        ciphertext: enc.ciphertext,
        updatedAt: this.#now().toISOString(),
      };
      for (const h of this.#handles.values()) {
        if (h.ref === ref) h.revoked = true;
      }
      await this.#writeStore(data);
      return { ref, version };
    });
  }

  async deleteRef(ref: string, organizationId: string): Promise<void> {
    if (!LOCALENC_REF_RE.test(ref)) return;
    await this.#serialized(async () => {
      const data = await this.#readStore();
      const prev = data.records[ref];
      if (!prev) return;
      if (prev.organizationId !== organizationId) {
        throw new JinxedError('FORBIDDEN', 'Secret scope mismatch', { reason: 'SCOPE_MISMATCH' });
      }
      delete data.records[ref];
      for (const h of this.#handles.values()) {
        if (h.ref === ref) h.revoked = true;
      }
      await this.#writeStore(data);
    });
  }

  async hasRef(ref: string, organizationId: string): Promise<boolean> {
    if (!LOCALENC_REF_RE.test(ref)) return false;
    const data = await this.#readStore();
    const rec = data.records[ref];
    return Boolean(rec && rec.organizationId === organizationId);
  }

  async resolve(
    ref: string,
    purpose: string,
    scope: LocalSecretScope,
  ): Promise<LocalSecretHandle> {
    if (!LOCALENC_REF_RE.test(ref)) {
      throw new JinxedError('VALIDATION_ERROR', 'Invalid local encrypted secret ref', {
        reason: 'INVALID_REF',
      });
    }
    const data = await this.#readStore();
    const rec = data.records[ref];
    if (!rec) {
      throw new JinxedError('NOT_FOUND', 'Unknown secret ref', { reason: 'UNKNOWN_REF' });
    }
    if (
      rec.organizationId !== scope.organizationId ||
      (rec.projectId !== null && rec.projectId !== scope.projectId)
    ) {
      throw new JinxedError('FORBIDDEN', 'Secret not available in this scope', {
        reason: 'SCOPE_MISMATCH',
      });
    }
    if (!rec.purposes.includes(purpose)) {
      throw new JinxedError('FORBIDDEN', 'Purpose not permitted for secret', {
        reason: 'PURPOSE_NOT_ALLOWED',
      });
    }
    const handleId = `sec_${randomUUID()}`;
    const issuedVersion = rec.version;
    const expiresAtMs = this.#now().getTime() + HANDLE_TTL_MS;
    const expiresAt = new Date(expiresAtMs);
    const meta: HandleMeta = {
      ref,
      version: issuedVersion,
      expiresAtMs,
      purposes: new Set(rec.purposes),
      revoked: false,
    };
    this.#handles.set(handleId, meta);
    const plaintext = this.#decrypt(rec, ref);

    return {
      handleId,
      ref,
      purpose,
      expiresAt,
      use: <T>(usePurpose: string, fn: (secretValue: string) => T): T => {
        if (meta.revoked) {
          throw new JinxedError('FORBIDDEN', 'Secret handle has been revoked', {
            reason: 'HANDLE_REVOKED',
          });
        }
        if (this.#now().getTime() >= meta.expiresAtMs) {
          throw new JinxedError('FORBIDDEN', 'Secret handle expired', {
            reason: 'HANDLE_EXPIRED',
          });
        }
        if (!meta.purposes.has(usePurpose)) {
          throw new JinxedError('FORBIDDEN', 'Purpose not available on this handle', {
            reason: 'PURPOSE_NOT_ALLOWED',
          });
        }
        return fn(plaintext);
      },
      toJSON: () => ({ handleId, expiresAt: expiresAt.toISOString() }),
      toString: () => 'SecretHandle([redacted])',
      ...({
        [Symbol.for('nodejs.util.inspect.custom')]: () => 'SecretHandle([redacted])',
      } as Record<symbol, unknown>),
    };
  }

  async revoke(handleId: string): Promise<void> {
    const meta = this.#handles.get(handleId);
    if (meta) meta.revoked = true;
  }

  async rotate(ref: string): Promise<{ ref: string; version: number }> {
    return this.#serialized(async () => {
      const data = await this.#readStore();
      const rec = data.records[ref];
      if (!rec) {
        throw new JinxedError('NOT_FOUND', 'Unknown secret ref', { reason: 'UNKNOWN_REF' });
      }
      const plaintext = this.#decrypt(rec, ref);
      const version = rec.version + 1;
      const enc = this.#encrypt(plaintext, `${ref}:${rec.organizationId}`);
      data.records[ref] = {
        ...rec,
        version,
        iv: enc.iv,
        tag: enc.tag,
        ciphertext: enc.ciphertext,
        updatedAt: this.#now().toISOString(),
      };
      for (const h of this.#handles.values()) {
        if (h.ref === ref) h.revoked = true;
      }
      await this.#writeStore(data);
      return { ref, version };
    });
  }
}
