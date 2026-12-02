import { HeadBucketCommand, S3Client } from '@aws-sdk/client-s3';
import type { JinxedConfig } from '@jinxed/config';
import { connect } from 'nats';
import type pg from 'pg';
import { pingDb } from '@jinxed/persistence';
import { cachedCheck, type DependencyName, type DependencyCheck } from './health';

export function createS3Client(cfg: JinxedConfig): S3Client {
  return new S3Client({
    endpoint: cfg.s3.endpoint,
    region: cfg.s3.region,
    forcePathStyle: true,
    credentials: { accessKeyId: cfg.s3.accessKeyId, secretAccessKey: cfg.s3.secretAccessKey },
  });
}

export function dependencyChecks(
  cfg: JinxedConfig,
  pool: pg.Pool,
  s3: S3Client,
): Record<DependencyName, DependencyCheck> {
  return {
    postgres: cachedCheck(() => pingDb(pool)),
    nats: cachedCheck(async () => {
      const nc = await connect({
        servers: cfg.nats.url,
        user: cfg.nats.user,
        pass: cfg.nats.password,
        timeout: 1500,
        reconnect: false,
      });
      try {
        await nc.flush();
        return true;
      } finally {
        await nc.close();
      }
    }),
    objectStorage: cachedCheck(async () => {
      // Bucket existence is part of readiness: a reachable server without the bucket is not ready.
      await s3.send(new HeadBucketCommand({ Bucket: cfg.s3.artifactBucket }));
      return true;
    }),
  };
}
