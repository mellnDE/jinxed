import { createHash, randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { WorkerGatewayClient } from '@jinxed/worker-runtime';
import { SEED } from '@jinxed/persistence';
import { createTestApi, type TestApi } from '../support/api';
import { activeProject, addMember } from '../support/governance';
import { adminQuery, inScope, ALICE, ACME } from '../support/tasks';

const BOB = SEED.users.bob.id;
const GW = '00000000-0000-4000-8000-00000000f002';
const SYS = '00000000-0000-4000-8000-00000000f001';

let api: TestApi;
let apiAddress: string;
let P: string;
let Q: string;
let G: string;

const sha = () => createHash('sha256').update(randomUUID()).digest('hex');

async function refused(p: Promise<unknown>): Promise<{ code?: string; message?: string }> {
  let err: unknown;
  try {
    await p;
  } catch (e) {
    err = e;
  }
  expect(err).toBeDefined();
  return err as { code?: string; message?: string };
}

beforeAll(async () => {
  api = await createTestApi();
  apiAddress = await api.app.listen({ port: 0, host: '127.0.0.1' });
  P = await activeProject(api, 'Prov P');
  Q = await activeProject(api, 'Prov Q');
  G = await activeProject(api, 'Prov G', 'bob', SEED.workspaces.globex.id);
  for (const [who, pid] of [
    ['alice', P],
    ['alice', Q],
    ['bob', G],
  ] as const) {
    await api
      .as(who)
      .put(
        `/api/v1/projects/${pid}/budget`,
        { limit: { tokens: 500_000, costMicros: 0 } },
        { 'if-match': '"0"' },
      );
  }
  await addMember(api, P, 'arno', ['operator']);
  await addMember(api, P, 'vera', ['viewer']);
}, 60_000);

afterAll(async () => {
  await api?.close();
});

describe('M2.5 DB isolation: provider_connections, project_provider_grants & allow_operator_attested', () => {
  it('provider_connections & project_provider_grants enforce strict org/project RLS + human role guards', async () => {
    const connId = randomUUID();
    await inScope(api.db.appPool, ALICE, P, async (s) => {
      await s.q.query(
        `INSERT INTO jinxed.provider_connections
           (id, organization_id, name, harness, auth_mode, execution_mode, capability_status,
            secret_ref, default_model, allowed_models, operator_terms_ack, created_by)
         VALUES ($1, $2, 'acme-claude', 'anthropic-api', 'api_key', 'proxy_api', 'validated',
                 'localenc://acme/k1', 'claude-sonnet-4-6', ARRAY['claude-sonnet-4-6'], true, $3)`,
        [connId, ACME, ALICE],
      );
      await s.q.query(
        `INSERT INTO jinxed.project_provider_grants
           (organization_id, project_id, provider_connection_id, created_by)
         VALUES ($1, $2, $3, $4)`,
        [ACME, P, connId, ALICE],
      );
    });

    // Cross-org (Globex bob) sees 0 Acme connections and 0 Acme grants; cross-project (Acme Q) sees 0 P grants.
    const bobSeen = await inScope(api.db.appPool, BOB, G, async (s) => {
      const c = await s.q.query('SELECT id FROM jinxed.provider_connections WHERE id = $1', [
        connId,
      ]);
      const g = await s.q.query(
        'SELECT id FROM jinxed.project_provider_grants WHERE provider_connection_id = $1',
        [connId],
      );
      return c.rowCount! + g.rowCount!;
    });
    expect(bobSeen).toBe(0);

    const qGrants = await inScope(
      api.db.appPool,
      ALICE,
      Q,
      async (s) =>
        (
          await s.q.query(
            'SELECT id FROM jinxed.project_provider_grants WHERE provider_connection_id = $1',
            [connId],
          )
        ).rowCount!,
    );
    expect(qGrants).toBe(0);

    // Operator (arno) is refused by trigger (JX403) and viewer (vera) is filtered out by RLS (0 rows updated or 42501)
    for (const [role, actor] of [
      ['operator', SEED.users.arno.id],
      ['viewer', SEED.users.vera.id],
    ] as const) {
      const errGrant = await refused(
        inScope(api.db.appPool, actor, P, (s) =>
          s.q.query(
            `INSERT INTO jinxed.project_provider_grants
               (organization_id, project_id, provider_connection_id, created_by)
             VALUES ($1, $2, $3, $4)`,
            [ACME, P, connId, actor],
          ),
        ),
      );
      expect(errGrant.code).toBe('42501');

      let updErr: { code?: string } | null = null;
      let updCount: number | null = null;
      try {
        updCount = await inScope(api.db.appPool, actor, P, async (s) => {
          const r = await s.q.query(
            `UPDATE jinxed.projects SET allow_operator_attested = true, version = version + 1
               WHERE id = $1`,
            [P],
          );
          return r.rowCount;
        });
      } catch (e) {
        updErr = e as { code?: string };
      }
      if (role === 'operator') {
        expect(updErr?.code).toMatch(/42501|JX403/);
      } else {
        expect(updErr !== null || updCount === 0).toBe(true);
      }
    }

    // worker_provider_connection_get refuses humans (42501) and cross-org gateway calls (JX404), allows scoped GW
    const errHuman = await refused(
      inScope(api.db.appPool, ALICE, P, (s) =>
        s.q.query('SELECT * FROM jinxed.worker_provider_connection_get($1, $2, $3)', [
          ACME,
          P,
          connId,
        ]),
      ),
    );
    expect(errHuman.code).toBe('42501');

    const gwRows = await inScope(
      api.db.appPool,
      GW,
      P,
      async (s) =>
        (
          await s.q.query<{ o_id: string; o_enabled: boolean }>(
            'SELECT o_id, o_enabled FROM jinxed.worker_provider_connection_get($1, $2, $3)',
            [ACME, P, connId],
          )
        ).rows,
    );
    expect(gwRows).toEqual([{ o_id: connId, o_enabled: true }]);
  });

  it('15-arg token creation checks project provider grant, terms ack, and refuses escalation', async () => {
    const connId = randomUUID();
    await inScope(api.db.appPool, ALICE, P, async (s) => {
      await s.q.query(
        `INSERT INTO jinxed.provider_connections
           (id, organization_id, name, harness, auth_mode, execution_mode, capability_status,
            default_model, operator_terms_ack, created_by)
         VALUES ($1, $2, 'acme-unverified-openai', 'openai-api', 'api_key', 'proxy_api', 'unverified',
                 'gpt-5', true, $3)`,
        [connId, ACME, ALICE],
      );
      await s.q.query(
        `INSERT INTO jinxed.project_provider_grants
           (organization_id, project_id, provider_connection_id, created_by)
         VALUES ($1, $2, $3, $4)`,
        [ACME, P, connId, ALICE],
      );
    });

    // Project Q lacks a grant for connId → JX403
    const errNoGrant = await refused(
      inScope(api.db.appPool, ALICE, Q, (s) =>
        s.q.query(
          `SELECT * FROM jinxed.worker_enrollment_token_create(
             $1, $2, 'container', 600, $3, 'openai-api', 'gpt-5', NULL,
             'api_key', 'proxy_api', 'unverified', NULL, $4, true, '{}'::text[]
           )`,
          [ACME, [Q], sha(), connId],
        ),
      ),
    );
    expect(errNoGrant.code).toBe('JX403');

    // Trying to escalate unverified connection to validated → JX422
    const errEscalation = await refused(
      inScope(api.db.appPool, ALICE, P, (s) =>
        s.q.query(
          `SELECT * FROM jinxed.worker_enrollment_token_create(
             $1, $2, 'container', 600, $3, 'openai-api', 'gpt-5', NULL,
             'api_key', 'proxy_api', 'validated', NULL, $4, true, '{}'::text[]
           )`,
          [ACME, [P], sha(), connId],
        ),
      ),
    );
    expect(errEscalation.code).toBe('JX422');

    // operator_cli_session without terms ack → JX422
    const errNoAck = await refused(
      inScope(api.db.appPool, ALICE, P, (s) =>
        s.q.query(
          `SELECT * FROM jinxed.worker_enrollment_token_create(
             $1, $2, 'process', 600, $3, 'claude-code', 'anthropic', NULL,
             'operator_cli_session', 'headless_cli', 'operator_attested', NULL, NULL, false, ARRAY['executor']
           )`,
          [ACME, [P], sha()],
        ),
      ),
    );
    expect(errNoAck.code).toBe('JX422');
  });

  it('harness_task_eligible separates unverified vs operator_attested (per-project opt-in) vs validated', async () => {
    const rows = await adminQuery<{
      unver_sens: boolean;
      att_off: boolean;
      att_on: boolean;
      val_sens: boolean;
    }>(
      api.db,
      `SELECT
         jinxed.harness_task_eligible('unverified', true, 'confidential', 'high', ARRAY['repo.read'], 'A_EXECUTION', NULL) AS unver_sens,
         jinxed.harness_task_eligible('operator_attested', false, 'confidential', 'high', ARRAY['repo.read'], 'B_BLIND', 'blind_reviewer') AS att_off,
         jinxed.harness_task_eligible('operator_attested', true, 'confidential', 'high', ARRAY['repo.read'], 'B_BLIND', 'blind_reviewer') AS att_on,
         jinxed.harness_task_eligible('validated', false, 'restricted', 'critical', ARRAY['repo.write'], 'C_ADVERSARIAL', 'adversarial_reviewer') AS val_sens`,
    );
    expect(rows[0]).toEqual({
      unver_sens: false,
      att_off: false,
      att_on: true,
      val_sens: true,
    });
  });

  it('smart lease_acquire routes by supported_roles & model_family while refusing tampered grants', async () => {
    const tExec = (
      await api.as('alice').post(`/api/v1/projects/${P}/tasks`, {
        title: 'route-exec',
        kind: 'general',
        input: { goal: 'exec task' },
        acceptanceCriteria: ['done'],
        budget: { tokens: 1000, costMicros: 0 },
      })
    ).json().id as string;
    await inScope(api.db.appPool, SYS, P, (s) =>
      s.q.query(`UPDATE jinxed.tasks SET state = 'READY', version = version + 1 WHERE id = $1`, [
        tExec,
      ]),
    );
    await inScope(api.db.appPool, SYS, P, (s) =>
      s.q.query(`UPDATE jinxed.tasks SET state = 'QUEUED', version = version + 1 WHERE id = $1`, [
        tExec,
      ]),
    );

    // Issue an executor-only token and a reviewer-only token via API (using 15-arg DB function under the hood)
    const apiTokRev = (
      await api.as('alice').post(`/api/v1/projects/${P}/worker-enrollment-tokens`, {
        sandboxTier: 'container',
        harness: 'fake',
        modelFamily: 'fake:rev',
        supportedRoles: ['blind_reviewer'],
      })
    ).json().token as string;
    const apiTokExec = (
      await api.as('alice').post(`/api/v1/projects/${P}/worker-enrollment-tokens`, {
        sandboxTier: 'container',
        harness: 'fake',
        modelFamily: 'fake:exec',
        supportedRoles: ['executor'],
      })
    ).json().token as string;

    const revClient = new WorkerGatewayClient(apiAddress);
    await revClient.enroll(apiTokRev, 'w-rev-only', { harness: 'fake' });
    const execClient = new WorkerGatewayClient(apiAddress);
    await execClient.enroll(apiTokExec, 'w-exec-only', { harness: 'fake' });

    // Reviewer-only worker cannot acquire an executor task
    expect(await revClient.acquire(30, P)).toBeNull();
    // Executor-only worker acquires it
    expect((await execClient.acquire(30, P))?.lease.taskId).toBe(tExec);
  });
});
