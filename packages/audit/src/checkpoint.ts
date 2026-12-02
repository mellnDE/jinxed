import {
  createPrivateKey,
  createPublicKey,
  generateKeyPairSync,
  sign as edSign,
  verify as edVerify,
  type KeyObject,
} from 'node:crypto';
import { mkdir, readdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import {
  GetObjectCommand,
  ListObjectsV2Command,
  PutObjectCommand,
  type S3Client,
} from '@aws-sdk/client-s3';
import type { Queryable } from '@jinxed/persistence';
import { canonicalJson, sha256Hex } from './canonical';

/**
 * Signed checkpoints (spec §8.4, ADR-0009, ADR-0017). A checkpoint pins `{stream, sequence, headHash}` with an
 * Ed25519 signature and is written to the SEPARATE audit bucket. A privileged DB admin who rewrites a chain cannot
 * produce a matching signature without the signing key.
 */
export interface CheckpointSigner {
  readonly keyId: string;
  sign(data: Uint8Array): Uint8Array;
}

export interface CheckpointDoc {
  kind: 'jinxed.audit.checkpoint';
  version: 1;
  /** Installation scope (database name), so several databases can share one bucket. */
  scope: string;
  stream: string;
  sequence: number;
  headHash: string;
  createdAt: string;
  keyId: string;
}
export interface SignedCheckpoint extends CheckpointDoc {
  signature: string;
}

const KEY_ID_RE = /^[A-Za-z0-9._:-]{1,100}$/;

export function keyIdOf(publicKey: KeyObject): string {
  const der = publicKey.export({ type: 'spki', format: 'der' });
  return `ed25519:${sha256Hex(der).slice(0, 16)}`;
}

export function createEd25519Signer(privateKeyPem: string): CheckpointSigner {
  const key = createPrivateKey(privateKeyPem);
  if (key.asymmetricKeyType !== 'ed25519')
    throw new Error('checkpoint signer requires an Ed25519 key');
  const keyId = keyIdOf(createPublicKey(key));
  return { keyId, sign: (data) => edSign(null, data, key) };
}

export function generateEd25519KeyPair(): { privatePem: string; publicPem: string; keyId: string } {
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  return {
    privatePem: privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
    publicPem: publicKey.export({ type: 'spki', format: 'pem' }).toString(),
    keyId: keyIdOf(publicKey),
  };
}

const fileSafe = (keyId: string) => keyId.replace(/:/g, '_');

/**
 * DEV/TEST key custody only (ADR-0017): a locally generated key under a git-ignored directory. This is NOT an
 * independent key custody; production must use an operator-provided KMS/HSM signer, so the production profile
 * refuses this store (fail closed).
 */
export async function loadOrCreateDevSigner(
  dir: string,
  profile: string,
): Promise<CheckpointSigner> {
  if (profile === 'production') {
    throw new Error(
      'no production checkpoint signer configured: KMS/HSM key custody is an operator decision (ADR-0017)',
    );
  }
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const existing = (await readdir(dir)).filter((f) => f.endsWith('.key.pem')).sort();
  if (existing[0]) return createEd25519Signer(await readFile(join(dir, existing[0]), 'utf8'));
  const kp = generateEd25519KeyPair();
  await writeFile(join(dir, `${fileSafe(kp.keyId)}.key.pem`), kp.privatePem, { mode: 0o600 });
  await writeFile(join(dir, `${fileSafe(kp.keyId)}.pub.pem`), kp.publicPem, { mode: 0o644 });
  return createEd25519Signer(kp.privatePem);
}

/** Trusted verification keys (public keys only), keyed by key id. */
export async function loadVerifierKeys(dir: string): Promise<Map<string, KeyObject>> {
  const out = new Map<string, KeyObject>();
  let files: string[] = [];
  try {
    files = await readdir(dir);
  } catch {
    return out;
  }
  for (const f of files.filter((x) => x.endsWith('.pub.pem'))) {
    const key = createPublicKey(await readFile(join(dir, f), 'utf8'));
    out.set(keyIdOf(key), key);
  }
  return out;
}

export function signCheckpoint(doc: CheckpointDoc, signer: CheckpointSigner): SignedCheckpoint {
  if (doc.keyId !== signer.keyId) throw new Error('checkpoint key id does not match signer');
  const sig = signer.sign(Buffer.from(canonicalJson(doc), 'utf8'));
  return { ...doc, signature: Buffer.from(sig).toString('base64') };
}

export type CheckpointCheck =
  | { ok: true; doc: CheckpointDoc }
  | {
      ok: false;
      code: 'CHECKPOINT_MALFORMED' | 'CHECKPOINT_UNKNOWN_KEY' | 'CHECKPOINT_SIGNATURE_INVALID';
    };

export function verifyCheckpointSignature(
  raw: unknown,
  keys: ReadonlyMap<string, KeyObject>,
): CheckpointCheck {
  const c = raw as Partial<SignedCheckpoint> | null;
  if (
    !c ||
    c.kind !== 'jinxed.audit.checkpoint' ||
    c.version !== 1 ||
    typeof c.scope !== 'string' ||
    typeof c.stream !== 'string' ||
    typeof c.sequence !== 'number' ||
    !Number.isSafeInteger(c.sequence) ||
    typeof c.headHash !== 'string' ||
    !/^[0-9a-f]{64}$/.test(c.headHash) ||
    typeof c.createdAt !== 'string' ||
    typeof c.keyId !== 'string' ||
    !KEY_ID_RE.test(c.keyId) ||
    typeof c.signature !== 'string'
  ) {
    return { ok: false, code: 'CHECKPOINT_MALFORMED' };
  }
  const key = keys.get(c.keyId);
  if (!key) return { ok: false, code: 'CHECKPOINT_UNKNOWN_KEY' };
  const doc: CheckpointDoc = {
    kind: c.kind,
    version: c.version,
    scope: c.scope,
    stream: c.stream,
    sequence: c.sequence,
    headHash: c.headHash,
    createdAt: c.createdAt,
    keyId: c.keyId,
  };
  const ok = edVerify(
    null,
    Buffer.from(canonicalJson(doc), 'utf8'),
    key,
    Buffer.from(c.signature, 'base64'),
  );
  return ok ? { ok: true, doc } : { ok: false, code: 'CHECKPOINT_SIGNATURE_INVALID' };
}

/** Write-once object sink for checkpoints (the separate audit bucket). */
export interface CheckpointSink {
  /** Must refuse to overwrite an existing object. */
  putNew(key: string, body: string): Promise<void>;
  list(prefix: string): Promise<string[]>;
  get(key: string): Promise<string>;
}

export function createS3CheckpointSink(s3: S3Client, bucket: string): CheckpointSink {
  const exists = async (key: string) => {
    const r = await s3.send(new ListObjectsV2Command({ Bucket: bucket, Prefix: key, MaxKeys: 5 }));
    return (r.Contents ?? []).some((o) => o.Key === key);
  };
  return {
    async putNew(key, body) {
      // SeaweedFS has no Object Lock (ADR-0002): write-once is enforced by this sink, not by the backend.
      if (await exists(key)) throw new Error(`checkpoint object already exists: ${key}`);
      await s3.send(
        new PutObjectCommand({
          Bucket: bucket,
          Key: key,
          Body: body,
          ContentType: 'application/json',
          IfNoneMatch: '*',
        }),
      );
    },
    async list(prefix) {
      const keys: string[] = [];
      let token: string | undefined;
      do {
        const r = await s3.send(
          new ListObjectsV2Command({ Bucket: bucket, Prefix: prefix, ContinuationToken: token }),
        );
        for (const o of r.Contents ?? []) if (o.Key) keys.push(o.Key);
        token = r.IsTruncated ? r.NextContinuationToken : undefined;
      } while (token);
      return keys.sort();
    },
    async get(key) {
      const r = await s3.send(new GetObjectCommand({ Bucket: bucket, Key: key }));
      return (await r.Body?.transformToString('utf8')) ?? '';
    },
  };
}

export function createMemoryCheckpointSink(): CheckpointSink & { objects: Map<string, string> } {
  const objects = new Map<string, string>();
  return {
    objects,
    async putNew(key, body) {
      if (objects.has(key)) throw new Error(`checkpoint object already exists: ${key}`);
      objects.set(key, body);
    },
    async list(prefix) {
      return [...objects.keys()].filter((k) => k.startsWith(prefix)).sort();
    },
    async get(key) {
      const v = objects.get(key);
      if (v === undefined) throw new Error('not found');
      return v;
    },
  };
}

export const checkpointPrefix = (scope: string) => `checkpoints/${scope}/`;
export const checkpointKey = (scope: string, stream: string, sequence: number) =>
  `${checkpointPrefix(scope)}${stream.replace(':', '/')}/${String(sequence).padStart(12, '0')}.json`;

/**
 * Creates a checkpoint for every stream head that has none yet. `q` must run as the audit role (jinxed_auditor):
 * it reads all streams and appends to the checkpoint index.
 */
export async function createCheckpoints(
  q: Queryable,
  signer: CheckpointSigner,
  sink: CheckpointSink,
  now: () => Date = () => new Date(),
): Promise<SignedCheckpoint[]> {
  const scope = (await q.query<{ db: string }>('SELECT current_database() AS db')).rows[0]!.db;
  const heads = await q.query<{ stream: string; sequence: string; event_hash: string }>(
    `SELECT DISTINCT ON (stream) stream, sequence, event_hash FROM jinxed.audit_events
     ORDER BY stream, sequence DESC`,
  );
  const done = new Set(
    (
      await q.query<{ stream: string; sequence: string }>(
        'SELECT stream, sequence FROM jinxed.audit_checkpoints',
      )
    ).rows.map((r) => `${r.stream}#${r.sequence}`),
  );
  const out: SignedCheckpoint[] = [];
  for (const h of heads.rows) {
    if (done.has(`${h.stream}#${h.sequence}`)) continue;
    const signed = signCheckpoint(
      {
        kind: 'jinxed.audit.checkpoint',
        version: 1,
        scope,
        stream: h.stream,
        sequence: Number(h.sequence),
        headHash: h.event_hash,
        createdAt: now().toISOString(),
        keyId: signer.keyId,
      },
      signer,
    );
    const key = checkpointKey(scope, h.stream, signed.sequence);
    await sink.putNew(key, JSON.stringify(signed));
    await q.query(
      `INSERT INTO jinxed.audit_checkpoints (stream, sequence, head_hash, key_id, signature, object_key)
       VALUES ($1, $2, $3, $4, $5, $6)`,
      [h.stream, signed.sequence, signed.headHash, signed.keyId, signed.signature, key],
    );
    out.push(signed);
  }
  return out;
}
