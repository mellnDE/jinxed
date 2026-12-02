import {
  CreateBucketCommand,
  HeadBucketCommand,
  PutBucketVersioningCommand,
} from '@aws-sdk/client-s3';
import { loadConfig, loadEnv } from '@jinxed/config';
import { createS3Client } from '../dependencies';

// Creates the artifact bucket and the separate audit checkpoint bucket (dev/test only).
const cfg = loadConfig(await loadEnv());
if (cfg.profile === 'production') throw new Error('storage:init is for local development only');
const s3 = createS3Client(cfg);
for (const Bucket of [cfg.s3.artifactBucket, cfg.s3.auditBucket]) {
  try {
    await s3.send(new HeadBucketCommand({ Bucket }));
    console.log(`bucket ${Bucket} exists`);
  } catch {
    await s3.send(new CreateBucketCommand({ Bucket }));
    console.log(`bucket ${Bucket} created`);
  }
  try {
    await s3.send(
      new PutBucketVersioningCommand({ Bucket, VersioningConfiguration: { Status: 'Enabled' } }),
    );
  } catch (err) {
    console.warn(
      `bucket ${Bucket}: versioning not supported by this backend (${(err as Error).name})`,
    );
  }
}
