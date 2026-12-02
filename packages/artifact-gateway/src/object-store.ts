import {
  DeleteObjectCommand,
  GetObjectCommand,
  ListObjectsV2Command,
  PutObjectCommand,
  type S3Client,
} from '@aws-sdk/client-s3';

/**
 * Object store port of the Artifact Gateway. Keys are content-addressed, so writes are write-once: an existing key is
 * never overwritten (putIfAbsent). There is intentionally no presign method: every read goes through the gateway,
 * which re-authorizes and verifies the hash.
 */
export interface ObjectStore {
  putIfAbsent(key: string, body: Uint8Array, contentType: string): Promise<'created' | 'exists'>;
  get(key: string): Promise<Uint8Array | null>;
  delete(key: string): Promise<void>;
}

export function createS3ObjectStore(s3: S3Client, bucket: string): ObjectStore {
  const exists = async (key: string) => {
    const r = await s3.send(new ListObjectsV2Command({ Bucket: bucket, Prefix: key, MaxKeys: 5 }));
    return (r.Contents ?? []).some((o) => o.Key === key);
  };
  return {
    async putIfAbsent(key, body, contentType) {
      if (await exists(key)) return 'exists';
      await s3.send(
        new PutObjectCommand({
          Bucket: bucket,
          Key: key,
          Body: body,
          ContentType: contentType,
          IfNoneMatch: '*',
        }),
      );
      return 'created';
    },
    async get(key) {
      try {
        const r = await s3.send(new GetObjectCommand({ Bucket: bucket, Key: key }));
        return r.Body ? new Uint8Array(await r.Body.transformToByteArray()) : null;
      } catch (err) {
        const e = err as { name?: string; $metadata?: { httpStatusCode?: number } };
        if (e.name === 'NoSuchKey' || e.$metadata?.httpStatusCode === 404) return null;
        throw err;
      }
    },
    async delete(key) {
      await s3.send(new DeleteObjectCommand({ Bucket: bucket, Key: key }));
    },
  };
}

/** In-memory store for unit tests. */
export function createMemoryObjectStore(): ObjectStore & { objects: Map<string, Uint8Array> } {
  const objects = new Map<string, Uint8Array>();
  return {
    objects,
    async putIfAbsent(key, body) {
      if (objects.has(key)) return 'exists';
      objects.set(key, new Uint8Array(body));
      return 'created';
    },
    async get(key) {
      const v = objects.get(key);
      return v ? new Uint8Array(v) : null;
    },
    async delete(key) {
      objects.delete(key);
    },
  };
}
