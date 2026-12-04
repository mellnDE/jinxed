import { randomUUID } from 'node:crypto';
import { JinxedError } from '@jinxed/contracts';
import { appendAuditEvent } from '@jinxed/audit';
import type { Queryable } from '@jinxed/persistence';
import { checkContent, sha256, type Scanner } from './content';
import type { ObjectStore } from './object-store';

/**
 * Artifact Gateway (spec §8.2/§9.1, ADR-0006, ADR-0018). All methods run inside the caller's scoped transaction, so
 * the database (RLS + grants) decides visibility; the gateway never authorizes by reference.
 *
 * Upload: validate → write to the QUARANTINE key → scan → clean content is copied to the content-addressed key
 * `orgs/<org>/projects/<project>/sha256/<hash>` (write-once) and the version is `released`; flagged content stays in
 * quarantine and the version is `rejected` (never served). Read: grant check (RLS) → released only → fetch through
 * the gateway (no presigned URLs) → recompute SHA-256 and refuse on mismatch.
 */
export interface GatewayCall {
  q: Queryable;
  organizationId: string;
  projectId: string;
  principalId: string;
  correlationId?: string | null;
}

export interface UploadInput {
  /** Existing artifact (new version) or undefined (new artifact). */
  artifactId?: string | undefined;
  name: string;
  mimeType: string;
  classification: 'public' | 'internal' | 'confidential' | 'restricted';
  bytes: Uint8Array;
  /**
   * WP-05 (additive): register a NEW artifact as output of the caller's current lease attempt (worker gateway). The
   * write grant is then bound to the attempt session (`jinxed.artifact_register_attempt`, migration 0014).
   */
  attempt?: { taskId: string; attemptId: string } | undefined;
}

export interface ArtifactVersionView {
  artifactId: string;
  versionId: string;
  version: number;
  name: string;
  sha256: string;
  sizeBytes: number;
  mimeType: string;
  classification: string;
  state: 'released' | 'rejected';
  scanVerdict: string;
  ref: string;
  createdAt: string;
}

export const objectKey = (
  org: string,
  project: string,
  hash: string,
  area: 'sha256' | 'quarantine',
) => `orgs/${org}/projects/${project}/${area}/${hash}`;

interface VersionRow {
  artifact_id: string;
  id: string;
  version: number;
  name: string;
  sha256: string;
  size_bytes: number;
  mime_type: string;
  classification: string;
  state: 'released' | 'rejected';
  scan_verdict: string;
  object_key: string;
  created_at: Date;
}

const VERSION_SELECT = `SELECT v.artifact_id, v.id, v.version, a.name, v.sha256, v.size_bytes, v.mime_type,
  a.classification, v.state, v.scan_verdict, v.object_key, v.created_at
  FROM jinxed.artifact_versions v JOIN jinxed.artifacts a
    ON a.organization_id = v.organization_id AND a.project_id = v.project_id AND a.id = v.artifact_id`;

const toView = (r: VersionRow): ArtifactVersionView => ({
  artifactId: r.artifact_id,
  versionId: r.id,
  version: r.version,
  name: r.name,
  sha256: r.sha256,
  sizeBytes: r.size_bytes,
  mimeType: r.mime_type,
  classification: r.classification,
  state: r.state,
  scanVerdict: r.scan_verdict,
  ref: `artifact:${r.id}`,
  createdAt: r.created_at.toISOString(),
});

export class ArtifactGateway {
  constructor(
    private readonly store: ObjectStore,
    private readonly scanner: Scanner,
  ) {}

  async upload(c: GatewayCall, input: UploadInput): Promise<ArtifactVersionView> {
    const mime = checkContent(input.name, input.mimeType, input.bytes);
    const hash = sha256(input.bytes);
    const { q, organizationId: org, projectId: project } = c;

    let artifactId = input.artifactId;
    if (!artifactId) {
      artifactId = randomUUID();
      if (input.attempt) {
        await q.query('SELECT jinxed.artifact_register_attempt($1, $2, $3, $4, $5, $6, $7)', [
          org,
          project,
          artifactId,
          input.name,
          input.classification,
          input.attempt.taskId,
          input.attempt.attemptId,
        ]);
      } else {
        await q.query('SELECT jinxed.artifact_register($1, $2, $3, $4, $5)', [
          org,
          project,
          artifactId,
          input.name,
          input.classification,
        ]);
      }
    } else {
      // A new version needs a visible artifact (= an active grant); otherwise it does not exist for the caller.
      const a = await q.query<{ name: string }>(
        'SELECT name FROM jinxed.artifacts WHERE organization_id = $1 AND project_id = $2 AND id = $3',
        [org, project, artifactId],
      );
      if (!a.rows[0]) throw new JinxedError('NOT_FOUND', 'not found');
      if (a.rows[0].name !== input.name) {
        throw new JinxedError('VALIDATION_ERROR', 'a new version must keep the artifact name', {
          reason: 'NAME_CHANGE',
        });
      }
    }

    const quarantineKey = objectKey(org, project, hash, 'quarantine');
    await this.store.putIfAbsent(quarantineKey, input.bytes, 'application/octet-stream');
    const { verdict } = await this.scanner.scan(input.bytes);
    const released = verdict === 'CLEAN';
    const key = released ? objectKey(org, project, hash, 'sha256') : quarantineKey;
    if (released) {
      await this.store.putIfAbsent(key, input.bytes, mime);
      await this.store.delete(quarantineKey);
    }
    const next = await q.query<{ n: number }>(
      `SELECT COALESCE(max(version), 0) + 1 AS n FROM jinxed.artifact_versions
       WHERE organization_id = $1 AND project_id = $2 AND artifact_id = $3`,
      [org, project, artifactId],
    );
    const ins = await q.query<{ id: string }>(
      `INSERT INTO jinxed.artifact_versions
         (organization_id, project_id, artifact_id, version, sha256, size_bytes, mime_type, state, scan_verdict,
          object_key, created_by)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11) RETURNING id`,
      [
        org,
        project,
        artifactId,
        next.rows[0]!.n,
        hash,
        input.bytes.byteLength,
        mime,
        released ? 'released' : 'rejected',
        verdict,
        key,
        c.principalId,
      ],
    );
    const versionId = ins.rows[0]!.id;
    await appendAuditEvent(q, {
      stream: { kind: 'project', organizationId: org, projectId: project },
      actorId: c.principalId,
      action: 'artifact.upload',
      resourceId: `artifact_version:${versionId}`,
      resourceVersion: next.rows[0]!.n,
      decision: released ? 'SUCCEEDED' : 'DENY',
      reasonCodes: released ? [] : ['ARTIFACT_QUARANTINED', verdict],
      correlationId: c.correlationId ?? null,
      payloadDigest: hash,
    });
    const view = await this.version(q, org, project, artifactId, versionId);
    if (!view) throw new Error('uploaded version not visible');
    return toView(view);
  }

  async version(
    q: Queryable,
    org: string,
    project: string,
    artifactId: string,
    versionId?: string,
  ): Promise<VersionRow | null> {
    const r = await q.query<VersionRow>(
      `${VERSION_SELECT}
       WHERE v.organization_id = $1 AND v.project_id = $2 AND v.artifact_id = $3
         AND ($4::uuid IS NULL OR v.id = $4::uuid)
       ORDER BY v.version DESC LIMIT 1`,
      [org, project, artifactId, versionId ?? null],
    );
    return r.rows[0] ?? null;
  }

  async list(q: Queryable, org: string, project: string): Promise<ArtifactVersionView[]> {
    const r = await q.query<VersionRow>(
      `${VERSION_SELECT} WHERE v.organization_id = $1 AND v.project_id = $2
       ORDER BY v.created_at DESC LIMIT 200`,
      [org, project],
    );
    return r.rows.map(toView);
  }

  async describe(c: GatewayCall, artifactId: string): Promise<ArtifactVersionView[]> {
    const r = await c.q.query<VersionRow>(
      `${VERSION_SELECT} WHERE v.organization_id = $1 AND v.project_id = $2 AND v.artifact_id = $3
       ORDER BY v.version DESC`,
      [c.organizationId, c.projectId, artifactId],
    );
    return r.rows.map(toView);
  }

  /**
   * WP-08: bytes of an object the CALLER already authorized through a definer check (zone C/D candidate read, trusted
   * runner). Returns null unless the stored bytes hash to the expected value (tamper = not readable).
   */
  async readVerifiedObject(objectKey: string, expectedSha256: string): Promise<Uint8Array | null> {
    const bytes = await this.store.get(objectKey);
    return bytes && sha256(bytes) === expectedSha256 ? bytes : null;
  }

  /**
   * Re-authorized, hash-verified read. NOT_FOUND without a grant (thrown: nothing to record); quarantined or tampered
   * content is REFUSED (returned, so the caller commits the audited denial before answering).
   */
  async read(
    c: GatewayCall,
    artifactId: string,
    versionId?: string,
  ): Promise<
    | { status: 'ok'; view: ArtifactVersionView; bytes: Uint8Array }
    | { status: 'refused'; reason: 'ARTIFACT_QUARANTINED' | 'ARTIFACT_INTEGRITY_FAILURE' }
  > {
    const row = await this.version(c.q, c.organizationId, c.projectId, artifactId, versionId);
    if (!row) throw new JinxedError('NOT_FOUND', 'not found');
    const audit = (decision: 'SUCCEEDED' | 'DENY', reasons: string[]) =>
      appendAuditEvent(c.q, {
        stream: { kind: 'project', organizationId: c.organizationId, projectId: c.projectId },
        actorId: c.principalId,
        action: 'artifact.read',
        resourceId: `artifact_version:${row.id}`,
        resourceVersion: row.version,
        decision,
        reasonCodes: reasons,
        correlationId: c.correlationId ?? null,
        payloadDigest: row.sha256,
      });
    if (row.state !== 'released') {
      await audit('DENY', ['ARTIFACT_QUARANTINED']);
      return { status: 'refused', reason: 'ARTIFACT_QUARANTINED' };
    }
    const bytes = await this.store.get(row.object_key);
    if (!bytes || sha256(bytes) !== row.sha256) {
      await audit('DENY', ['ARTIFACT_INTEGRITY_FAILURE']);
      return { status: 'refused', reason: 'ARTIFACT_INTEGRITY_FAILURE' };
    }
    await audit('SUCCEEDED', []);
    return { status: 'ok', view: toView(row), bytes };
  }
}
