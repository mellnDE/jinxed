import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDevAuthenticator } from '@jinxed/identity';
import { createLogger } from '@jinxed/observability';
import { createPrincipalDirectory, listMigrations } from '@jinxed/persistence';
import { buildApp } from '../../apps/api/src/app';
import { generateOpenApi, serializeOpenApi } from '../../apps/api/src/openapi';
import { createTestDatabase, type TestDatabase } from '../support/db';
import { FakeSecretBroker } from '@jinxed/secret-broker';

interface Operation {
  responses: Record<string, unknown>;
  parameters?: { in: string; name: string }[];
  security?: Record<string, string[]>[];
}

const committedPath = join(import.meta.dirname, '..', '..', 'docs', 'api', 'openapi.json');

describe('API contract (OpenAPI)', () => {
  it('docs/api/openapi.json is current (regenerate with `pnpm api:openapi`)', async () => {
    const committed = await readFile(committedPath, 'utf8');
    expect(serializeOpenApi(await generateOpenApi())).toBe(committed);
  });

  it('covers the WP-02 endpoints of spec §15 and declares typed errors + required headers', async () => {
    const doc = JSON.parse(await readFile(committedPath, 'utf8'));
    const ops = Object.entries(doc.paths as Record<string, Record<string, unknown>>).flatMap(
      ([p, item]) => Object.keys(item).map((m) => `${m.toUpperCase()} ${p}`),
    );
    for (const op of [
      'GET /api/v1/organizations',
      'POST /api/v1/organizations',
      'GET /api/v1/organizations/{orgId}/workspaces',
      'POST /api/v1/organizations/{orgId}/workspaces',
      'GET /api/v1/workspaces/{workspaceId}/projects',
      'POST /api/v1/workspaces/{workspaceId}/projects',
      'GET /api/v1/projects/{projectId}',
      'PATCH /api/v1/projects/{projectId}',
      'POST /api/v1/projects/{projectId}/activate',
      'POST /api/v1/projects/{projectId}/pause',
      'POST /api/v1/projects/{projectId}/resume',
      'POST /api/v1/projects/{projectId}/archive',
      'GET /api/v1/projects/{projectId}/members',
      'POST /api/v1/projects/{projectId}/members',
      'GET /api/v1/projects/{projectId}/orchestration',
      'PATCH /api/v1/projects/{projectId}/orchestration',
      'GET /api/v1/projects/{projectId}/agent-assignments',
      'POST /api/v1/projects/{projectId}/agent-assignments',
      'GET /api/v1/projects/{projectId}/events',
    ]) {
      expect(ops).toContain(op);
    }
    for (const [path, item] of Object.entries(
      doc.paths as Record<string, Record<string, Operation>>,
    )) {
      for (const [method, op] of Object.entries(item)) {
        expect(op.responses['401'], `${method} ${path}`).toBeDefined();
        expect(op.responses['404'], `${method} ${path}`).toBeDefined();
        const headers = (op.parameters ?? []).filter((p) => p.in === 'header').map((p) => p.name);
        if (path.startsWith('/api/v1/worker/')) {
          // WP-05 worker protocol (ADR-0020): its own credential, never the user schemes; retries are made safe by
          // the fenced lease (and per-attempt budget keys), not by Idempotency-Key.
          expect(op.security, `${method} ${path}`).toEqual(
            path === '/api/v1/worker/enroll' ? [] : [{ workerSession: [] }],
          );
          expect(method, path).toBe('post');
          continue;
        }
        if (path.startsWith('/api/v1/webhooks/')) {
          // WP-10 provider webhooks (ADR-0024): authenticated ONLY by the provider signature over the raw body;
          // replays are made safe by the delivery-id dedup, not by Idempotency-Key.
          expect(op.security, `${method} ${path}`).toEqual([]);
          expect(method, path).toBe('post');
          continue;
        }
        if (method === 'post') expect(headers, `${method} ${path}`).toContain('idempotency-key');
        if (method === 'patch' || method === 'delete') {
          expect(headers, `${method} ${path}`).toContain('if-match');
          // §15: mutations accept Idempotency-Key (optional on PATCH/DELETE, If-Match is required there)
          expect(headers, `${method} ${path}`).toContain('idempotency-key');
        }
      }
    }
    expect(doc.components.schemas.ErrorBody).toBeDefined();
  });
});

describe('migrations on an empty database', () => {
  let db: TestDatabase;
  beforeAll(async () => {
    db = await createTestDatabase({ seed: false });
  });
  afterAll(async () => {
    await db?.drop();
  });

  it('applies 0001..latest including 0004 and serves the API on an unseeded DB', async () => {
    const ids = (await listMigrations()).map((m) => m.id);
    expect(ids).toContain('0004');
    const admin = new pg.Client({ connectionString: db.adminUrl });
    await admin.connect();
    try {
      const applied = (
        await admin.query('SELECT id FROM public.jinxed_schema_migrations ORDER BY id')
      ).rows.map((r) => r.id);
      expect(applied).toEqual(ids);
      const tables = (
        await admin.query(
          `SELECT c.relname FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
           WHERE n.nspname = 'jinxed' AND c.relkind = 'r' AND c.relrowsecurity AND c.relforcerowsecurity`,
        )
      ).rows.map((r) => r.relname);
      for (const t of [
        'teams',
        'project_audit_events',
        'org_audit_events',
        'project_events',
        'orchestration_profiles',
        'agent_assignments',
        'idempotency_keys',
      ]) {
        expect(tables).toContain(t);
      }
      const app = buildApp({
        logger: createLogger({ sink: () => {} }),
        checks: {
          postgres: async () => true,
          nats: async () => true,
          objectStorage: async () => true,
        },
        api: {
          pool: db.appPool,
          authenticator: createDevAuthenticator('test', true),
          directory: createPrincipalDirectory(db.appPool),
          secrets: new FakeSecretBroker(),
        },
      });
      // empty DB: nobody is known → 401
      const anon = await app.inject({
        url: '/api/v1/organizations',
        headers: { 'x-jinxed-dev-user': 'alice' },
      });
      expect(anon.statusCode).toBe(401);
      // provision a fictional user (operator path; no self-signup) → full first-record flow works
      await admin.query(
        `INSERT INTO jinxed.users (issuer, external_subject, display_name) VALUES ('jinxed-dev', 'first', 'First (fictional)')`,
      );
      const h = { 'x-jinxed-dev-user': 'first' };
      const org = await app.inject({
        method: 'POST',
        url: '/api/v1/organizations',
        headers: { ...h, 'idempotency-key': 'empty-db-org-1' },
        payload: { slug: 'first-org', name: 'First Org' },
      });
      expect(org.statusCode).toBe(201);
      const ws = await app.inject({
        method: 'POST',
        url: `/api/v1/organizations/${org.json().id}/workspaces`,
        headers: { ...h, 'idempotency-key': 'empty-db-ws-1' },
        payload: { slug: 'main', name: 'Main' },
      });
      expect(ws.statusCode).toBe(201);
      const pr = await app.inject({
        method: 'POST',
        url: `/api/v1/workspaces/${ws.json().id}/projects`,
        headers: { ...h, 'idempotency-key': 'empty-db-project-1' },
        payload: { name: 'First Project', goal: 'first persisted project' },
      });
      expect(pr.statusCode).toBe(201);
      const audit = (
        await admin.query('SELECT action FROM jinxed.org_audit_events ORDER BY occurred_at')
      ).rows;
      expect(audit.map((r) => r.action)).toEqual(['organization.create', 'workspace.create']);
      await app.close();
    } finally {
      await admin.end();
    }
  });
});
