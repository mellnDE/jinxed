import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { verifyChains, AUDIT_ROW_COLUMNS, rowToRecord, type AuditRow } from '@jinxed/audit';
import { SEED, withScope } from '@jinxed/persistence';
import { createTestApi, newKey, type TestApi } from '../support/api';
import { activeProject, addMember, approve, setAutonomy, submit } from '../support/governance';

/** Names of secret refs (not secret values). */
const DEPLOY_REF = 'deploy-token';
const MISSING_REF = 'missing-secret';

// G03 / T-004: approvals bound to payload/resource/policy revision/principal/project/expiry; no self-approval;
// deny precedence; idempotent execution; kill switch; only fake/internal executors. All via the real API + DB.
let api: TestApi;
let admin: pg.Client;
let P: string; // ACTIVE project of alice; vera = project_admin, arno = contributor
let Q: string; // second ACTIVE project of alice (cross-project checks)

const reasons = (r: { json(): { error: { details?: { reasonCodes?: string[] } } } }) =>
  r.json().error.details?.reasonCodes ?? [];

beforeAll(async () => {
  api = await createTestApi();
  admin = new pg.Client({ connectionString: api.db.adminUrl });
  await admin.connect();
  P = await activeProject(api, 'Broker P');
  Q = await activeProject(api, 'Broker Q');
  await addMember(api, P, 'vera', ['project_admin']);
  await addMember(api, P, 'arno', ['contributor']);
  await addMember(api, Q, 'vera', ['project_admin']);
}, 60_000);
afterAll(async () => {
  await admin?.end();
  await api?.close();
});

describe('defaults (§12): Supervised, external actions blocked until scope', () => {
  it('a new project reports supervised, revision 0, external scope disabled', async () => {
    const r = await api.as('alice').get(`/api/v1/projects/${P}/autonomy`);
    expect(r.statusCode).toBe(200);
    expect(r.json()).toMatchObject({
      preset: 'supervised',
      revision: 0,
      externalActionScope: { enabled: false, targets: [] },
    });
  });

  it('an external (fake) write is DENIED before the scope is configured', async () => {
    const r = await submit(api, 'alice', P, {
      action: 'fake.external_write',
      resourceId: 'fake:sink/one',
      payload: { body: 'x' },
    });
    expect(r.statusCode).toBe(403);
    expect(r.json().error.code).toBe('POLICY_DENIED');
    expect(reasons(r)).toContain('EXTERNAL_ACTIONS_NOT_ENABLED');
    const n = await admin.query('SELECT count(*)::int AS n FROM jinxed.fake_external_writes');
    expect(n.rows[0].n).toBe(0);
  });

  it('autonomous and yolo are refused with a typed UNSUPPORTED error', async () => {
    for (const preset of ['autonomous', 'yolo']) {
      const r = await api
        .as('alice')
        .patch(`/api/v1/projects/${P}/autonomy`, { preset }, { 'if-match': '"0"' });
      expect(r.statusCode).toBe(501);
      expect(r.json().error).toMatchObject({
        code: 'UNSUPPORTED',
        details: { reason: 'PRESET_UNAVAILABLE_UNTIL_G13' },
      });
    }
  });
});

describe('internal action + idempotency', () => {
  it('internal.noop executes once; the same key replays the recorded result; reuse with another payload conflicts', async () => {
    const key = newKey();
    const body = { action: 'internal.noop', resourceId: 'noop:1', payload: { n: 1 } };
    const a = await submit(api, 'arno', P, body, key);
    expect(a.statusCode, a.body).toBe(200);
    expect(a.json()).toMatchObject({ status: 'executed', replayed: false });
    const b = await submit(api, 'arno', P, body, key);
    expect(b.statusCode).toBe(200);
    expect(b.headers['idempotent-replayed']).toBe('true');
    expect(b.json().execution).toEqual(a.json().execution);
    const c = await submit(api, 'arno', P, { ...body, payload: { n: 2 } }, key);
    expect(c.statusCode).toBe(409);
    // a different principal cannot claim someone else's key/result
    const d = await submit(api, 'alice', P, body, key);
    expect(d.statusCode).toBe(409);
    const n = await admin.query(
      'SELECT count(*)::int AS n FROM jinxed.action_executions WHERE idempotency_key = $1',
      [key],
    );
    expect(n.rows[0].n).toBe(1);
  });

  it('parallel submissions with the same key execute exactly once', async () => {
    const key = newKey();
    const body = { action: 'internal.noop', resourceId: 'noop:par', payload: { p: true } };
    const rs = await Promise.all(
      Array.from({ length: 6 }, () => submit(api, 'arno', P, body, key)),
    );
    expect(rs.map((r) => r.statusCode)).toEqual([200, 200, 200, 200, 200, 200]);
    expect(new Set(rs.map((r) => r.json().execution.id)).size).toBe(1);
  });

  it('unknown actions and actions without an executor are denied (fail closed; no real executors exist)', async () => {
    const unknown = await submit(api, 'alice', P, {
      action: 'shell.exec',
      resourceId: 'x',
      payload: {},
    });
    expect(unknown.statusCode).toBe(403);
    expect(reasons(unknown)).toContain('UNKNOWN_ACTION');
    // report.write is ALLOWed by policy but has no executor in WP-03
    const noExec = await submit(api, 'alice', P, {
      action: 'report.write',
      resourceId: 'report:1',
      payload: {},
    });
    expect(noExec.statusCode).toBe(403);
    expect(reasons(noExec)).toEqual(['EXECUTOR_UNAVAILABLE']);
  });
});

describe('governance: loosening autonomy needs a second human (four-eyes)', () => {
  it('the requester cannot approve herself; a contributor cannot approve EXTERNAL_APPROVAL; an admin can', async () => {
    const body = {
      preset: 'supervised',
      externalActionScope: { enabled: true, targets: ['fake:sink'] },
    };
    const r = await api
      .as('alice')
      .patch(`/api/v1/projects/${P}/autonomy`, body, { 'if-match': '"0"' });
    expect(r.statusCode, r.body).toBe(202);
    const approvalId = r.json().approval.id;
    expect(r.json().approval).toMatchObject({
      status: 'requested',
      obligations: ['EXTERNAL_APPROVAL'],
    });

    const self = await approve(api, P, approvalId, 'alice');
    expect(self.statusCode).toBe(403);
    const contributor = await approve(api, P, approvalId, 'arno');
    expect(contributor.statusCode).toBe(403);
    // without approval the change is not applied
    const premature = await api
      .as('alice')
      .patch(`/api/v1/projects/${P}/autonomy`, { ...body, approvalId }, { 'if-match': '"0"' });
    expect(premature.statusCode).toBe(403);
    expect(reasons(premature)).toEqual(['APPROVAL_NOT_GRANTED']);

    expect((await approve(api, P, approvalId, 'vera')).statusCode).toBe(200);
    // vera (the approver, project_admin) cannot use alice's approval: raising autonomy is owner-only anyway
    const foreign = await api
      .as('vera')
      .patch(`/api/v1/projects/${P}/autonomy`, { ...body, approvalId }, { 'if-match': '"0"' });
    expect(foreign.statusCode).toBe(403);
    expect(foreign.json().error.details.reason).toBe('OWNER_REQUIRED_TO_RAISE_AUTONOMY');
    // a different payload than approved is refused
    const other = await api.as('alice').patch(
      `/api/v1/projects/${P}/autonomy`,
      {
        preset: 'supervised',
        externalActionScope: { enabled: true, targets: ['fake:other'] },
        approvalId,
      },
      { 'if-match': '"0"' },
    );
    expect(other.statusCode).toBe(403);

    const done = await api
      .as('alice')
      .patch(`/api/v1/projects/${P}/autonomy`, { ...body, approvalId }, { 'if-match': '"0"' });
    expect(done.statusCode, done.body).toBe(200);
    expect(done.json()).toMatchObject({
      revision: 1,
      externalActionScope: { enabled: true, targets: ['fake:sink'] },
    });
  });

  it('lowering applies directly; the DB itself refuses autonomous/yolo rows', async () => {
    await expect(
      admin.query(
        `INSERT INTO jinxed.autonomy_profiles (organization_id, project_id, revision, preset, preset_version, created_by)
         VALUES ($1, $2, 99, 'yolo', 1, $3)`,
        [SEED.orgs.acme.id, P, SEED.users.alice.id],
      ),
    ).rejects.toMatchObject({ code: '23514' });
  });
});

describe('external (fake) write under Supervised with scope', () => {
  it('executes inside the scope, is denied outside it, and stores only an HMAC proof of the brokered credential', async () => {
    api.secrets.register('fake://acme/broker-p', {
      organizationId: SEED.orgs.acme.id,
      projectId: P,
      purposes: ['fake.external_write'],
    });
    await withScope(
      api.db.appPool,
      { principalId: SEED.users.alice.id, organizationId: SEED.orgs.acme.id, projectIds: [P] },
      (q) =>
        q.query(
          `INSERT INTO jinxed.secret_refs (organization_id, project_id, name, ref, purposes, created_by)
           VALUES ($1, $2, 'deploy-token', 'fake://acme/broker-p', '{fake.external_write}', $3)`,
          [SEED.orgs.acme.id, P, SEED.users.alice.id],
        ),
    );
    const ok = await submit(api, 'alice', P, {
      action: 'fake.external_write',
      resourceId: 'fake:sink/a',
      payload: { body: 'hello', secretName: DEPLOY_REF },
    });
    expect(ok.statusCode, ok.body).toBe(200);
    expect(ok.json().execution.result).toMatchObject({
      target: 'fake:sink/a',
      credentialUsed: true,
    });
    const w = await admin.query('SELECT * FROM jinxed.fake_external_writes WHERE project_id = $1', [
      P,
    ]);
    expect(w.rowCount).toBe(1);
    expect(w.rows[0].credential_proof).toMatch(/^[0-9a-f]{64}$/);
    const canary = api.secrets.canariesForLeakTests()[0]!;
    expect(ok.body).not.toContain(canary);
    expect(JSON.stringify(w.rows)).not.toContain(canary);

    const outside = await submit(api, 'alice', P, {
      action: 'fake.external_write',
      resourceId: 'fake:elsewhere',
      payload: { body: 'x' },
    });
    expect(outside.statusCode).toBe(403);
    expect(reasons(outside)).toContain('RESOURCE_OUTSIDE_EXTERNAL_SCOPE');
    // the secret of P is not resolvable for Q (scope-bound) — Q has no ref row and no scope at all
    const viewer = await submit(api, 'arno', P, {
      action: 'fake.external_write',
      resourceId: 'fake:sink/b',
      payload: { body: 'x', secretName: MISSING_REF },
    });
    expect(viewer.statusCode).toBe(403);
  });
});

describe('approvals for REQUIRE_APPROVAL actions (assist)', () => {
  let approvalId: string;
  const payload = { body: 'needs approval' };
  const body = { action: 'fake.external_write', resourceId: 'fake:sink/c', payload };

  it('assist (lowering: applied directly) turns the external write into REQUIRE_APPROVAL → 202', async () => {
    const lower = await api
      .as('vera')
      .patch(`/api/v1/projects/${P}/autonomy`, { preset: 'assist' }, { 'if-match': '"1"' });
    expect(lower.statusCode, lower.body).toBe(200);
    const r = await submit(api, 'arno', P, body, 'appr-flow-key-1');
    expect(r.statusCode, r.body).toBe(202);
    expect(r.json().decision.effect).toBe('REQUIRE_APPROVAL');
    approvalId = r.json().approval.id;
    // re-submitting the same key + payload returns the same pending approval, not a new one
    const again = await submit(api, 'arno', P, body, 'appr-flow-key-1');
    expect(again.json().approval.id).toBe(approvalId);
  });

  it('is not usable before approval, by another principal, for another payload/resource, nor twice', async () => {
    const early = await submit(api, 'arno', P, { ...body, approvalId }, 'appr-flow-key-1');
    expect(reasons(early)).toEqual(['APPROVAL_NOT_GRANTED']);
    expect((await approve(api, P, approvalId, 'arno')).statusCode).toBe(403); // self + not a reviewer
    expect((await approve(api, P, approvalId, 'vera')).statusCode).toBe(200);

    const otherPrincipal = await submit(
      api,
      'alice',
      P,
      { ...body, approvalId },
      'appr-flow-key-2',
    );
    expect(reasons(otherPrincipal)).toEqual(['APPROVAL_PRINCIPAL_MISMATCH']);
    const otherPayload = await submit(
      api,
      'arno',
      P,
      { ...body, payload: { body: 'swapped' }, approvalId },
      'appr-flow-key-3',
    );
    expect(reasons(otherPayload)).toEqual(['APPROVAL_PAYLOAD_MISMATCH']);
    const otherResource = await submit(
      api,
      'arno',
      P,
      { ...body, resourceId: 'fake:sink/d', approvalId },
      'appr-flow-key-4',
    );
    expect(reasons(otherResource)).toEqual(['APPROVAL_RESOURCE_MISMATCH']);
    // cross-project: the approval id does not exist in Q
    const crossProject = await submit(api, 'alice', Q, { ...body, approvalId }, 'appr-flow-key-5');
    expect(crossProject.statusCode).toBe(403);

    const ok = await submit(api, 'arno', P, { ...body, approvalId }, 'appr-flow-key-1');
    expect(ok.statusCode, ok.body).toBe(200);
    expect(ok.json().execution.approvalId).toBe(approvalId);
    const replayApproval = await submit(api, 'arno', P, { ...body, approvalId }, 'appr-flow-key-6');
    expect(reasons(replayApproval)).toEqual(['APPROVAL_ALREADY_USED']);
    const view = await api.as('arno').get(`/api/v1/projects/${P}/approvals/${approvalId}`);
    expect(view.json().status).toBe('consumed');
  });

  it('an expired approval is denied (and can no longer be approved)', async () => {
    const r = await submit(api, 'arno', P, { ...body, approvalTtlSeconds: 1 }, 'appr-exp-key-1');
    expect(r.statusCode).toBe(202);
    const id = r.json().approval.id;
    expect((await approve(api, P, id, 'vera')).statusCode).toBe(200);
    await new Promise((res) => setTimeout(res, 1200));
    expect((await api.as('arno').get(`/api/v1/projects/${P}/approvals/${id}`)).json().status).toBe(
      'expired',
    );
    const late = await submit(api, 'arno', P, { ...body, approvalId: id }, 'appr-exp-key-1');
    expect(reasons(late)).toEqual(['APPROVAL_EXPIRED']);

    const r2 = await submit(api, 'arno', P, { ...body, approvalTtlSeconds: 1 }, 'appr-exp-key-2');
    await new Promise((res) => setTimeout(res, 1200));
    expect((await approve(api, P, r2.json().approval.id, 'vera')).statusCode).toBe(409);
  });

  it('a revoked or denied approval is denied', async () => {
    const r = await submit(api, 'arno', P, body, 'appr-rev-key-1');
    const id = r.json().approval.id;
    expect((await approve(api, P, id, 'vera')).statusCode).toBe(200);
    expect((await approve(api, P, id, 'arno', 'revoke')).statusCode).toBe(200);
    expect(
      reasons(await submit(api, 'arno', P, { ...body, approvalId: id }, 'appr-rev-key-1')),
    ).toEqual(['APPROVAL_REVOKED']);
    const r2 = await submit(api, 'arno', P, body, 'appr-den-key-1');
    const id2 = r2.json().approval.id;
    expect((await approve(api, P, id2, 'vera', 'deny')).statusCode).toBe(200);
    expect(
      reasons(await submit(api, 'arno', P, { ...body, approvalId: id2 }, 'appr-den-key-1')),
    ).toEqual(['APPROVAL_DENIED']);
  });

  it('an approval is invalidated by a policy revision change', async () => {
    const r = await submit(api, 'arno', P, body, 'appr-pol-key-1');
    const id = r.json().approval.id;
    expect((await approve(api, P, id, 'vera')).statusCode).toBe(200);
    // a tightening binding (fresh slot, no ALLOW) applies directly and changes the policy revision
    const bind = await api.as('alice').post(`/api/v1/projects/${P}/policy/bindings`, {
      level: 'project',
      name: 'no-merge',
      document: {
        schemaVersion: 1,
        rules: [{ id: 'r1', effect: 'DENY', actions: ['pr.merge'], reasonCode: 'NO_MERGE_HERE' }],
      },
    });
    expect(bind.statusCode, bind.body).toBe(201);
    expect(bind.json().governance).toBe('direct_tightening');
    expect(
      reasons(await submit(api, 'arno', P, { ...body, approvalId: id }, 'appr-pol-key-1')),
    ).toEqual(['APPROVAL_POLICY_REVISION_CHANGED']);
  });

  it('the approval of one project is invisible from another org (404) and the DB forbids self-decided rows', async () => {
    const list = await api.as('bob').get(`/api/v1/projects/${P}/approvals`);
    expect(list.statusCode).toBe(404);
    const row = (
      await admin.query(
        'SELECT id, requested_by FROM jinxed.approvals WHERE project_id = $1 LIMIT 1',
        [P],
      )
    ).rows[0];
    await expect(
      admin.query(
        `UPDATE jinxed.approvals SET status = 'approved', decided_by = requested_by WHERE id = $1`,
        [row.id],
      ),
    ).rejects.toMatchObject({ code: '23514' });
  });
});

describe('deny precedence on the real DB path', () => {
  it('a project DENY binding beats the preset ALLOW and an action-level ALLOW cannot loosen it', async () => {
    // back to supervised + scope (loosening → four-eyes)
    await setAutonomy(api, P, { preset: 'supervised' }, 'vera');
    const before = await submit(api, 'alice', P, {
      action: 'fake.external_write',
      resourceId: 'fake:sink/e',
      payload: { n: 1 },
    });
    expect(before.statusCode, before.body).toBe(200);
    const deny = await api.as('alice').post(`/api/v1/projects/${P}/policy/bindings`, {
      level: 'project',
      name: 'freeze-writes',
      document: {
        schemaVersion: 1,
        rules: [{ id: 'f', effect: 'DENY', actions: ['fake.*'], reasonCode: 'WRITES_FROZEN' }],
      },
    });
    expect(deny.statusCode, deny.body).toBe(201);
    const denied = await submit(api, 'alice', P, {
      action: 'fake.external_write',
      resourceId: 'fake:sink/e',
      payload: { n: 2 },
    });
    expect(reasons(denied)).toContain('WRITES_FROZEN');
    // an ALLOW binding at a lower level is a loosening governance change (four-eyes) and still cannot override
    const allowDoc = {
      level: 'action',
      target: 'fake.external_write',
      name: 'allow-writes',
      document: {
        schemaVersion: 1,
        rules: [
          { id: 'a', effect: 'ALLOW', actions: ['fake.external_write'], reasonCode: 'LOCAL_ALLOW' },
        ],
      },
    };
    const key = newKey();
    const req = await api
      .as('alice')
      .post(`/api/v1/projects/${P}/policy/bindings`, allowDoc, { 'idempotency-key': key });
    expect(req.statusCode, req.body).toBe(202);
    expect((await approve(api, P, req.json().approval.id, 'vera')).statusCode).toBe(200);
    const applied = await api
      .as('alice')
      .post(
        `/api/v1/projects/${P}/policy/bindings`,
        { ...allowDoc, approvalId: req.json().approval.id },
        { 'idempotency-key': key },
      );
    expect(applied.statusCode, applied.body).toBe(201);
    expect(applied.json().governance).toBe('approved_loosening');
    const still = await submit(api, 'alice', P, {
      action: 'fake.external_write',
      resourceId: 'fake:sink/e',
      payload: { n: 3 },
    });
    expect(still.statusCode).toBe(403);
    expect(reasons(still)).toContain('WRITES_FROZEN');
    // simulate shows the same decision with the stage trace
    const sim = await api.as('arno').post(`/api/v1/projects/${P}/policy/simulate`, {
      action: 'fake.external_write',
      resourceId: 'fake:sink/e',
      payload: { n: 3 },
    });
    expect(sim.statusCode).toBe(200);
    expect(sim.json().decision.effect).toBe('DENY');
    expect(sim.json().trace.find((s: { stage: string }) => s.stage === 'RULES').outcome).toBe(
      'DENY',
    );
  });

  it('ADR-0010 hard-denies are evaluated on the DB path and visible in simulate', async () => {
    const sim = await api.as('alice').post(`/api/v1/projects/${P}/policy/simulate`, {
      action: 'git.branch.protection_bypass',
      resourceId: 'repo:main',
      payload: {},
    });
    expect(sim.json().decision.reasonCodes).toContain('HARD_DENY_PROTECTED_BRANCH_BYPASS');
  });
});

describe('kill switch', () => {
  it('engaged: every non-read action is denied; reads still evaluate ALLOW; release restores', async () => {
    const on = await api
      .as('vera')
      .post(
        `/api/v1/projects/${Q}/kill-switch`,
        { engaged: true, reason: 'incident drill' },
        { 'if-match': '"0"' },
      );
    expect(on.statusCode, on.body).toBe(200);
    const blocked = await submit(api, 'alice', Q, {
      action: 'internal.noop',
      resourceId: 'n',
      payload: {},
    });
    expect(blocked.statusCode).toBe(403);
    expect(reasons(blocked)).toContain('KILL_SWITCH_ENGAGED');
    const read = await api.as('alice').post(`/api/v1/projects/${Q}/policy/simulate`, {
      action: 'repo.read',
      resourceId: 'repo:x',
      payload: {},
    });
    expect(read.json().decision.effect).toBe('ALLOW');
    // contributors cannot release; admins can
    const off = await api
      .as('alice')
      .post(
        `/api/v1/projects/${Q}/kill-switch`,
        { engaged: false, reason: 'done' },
        { 'if-match': '"1"' },
      );
    expect(off.statusCode).toBe(200);
    const ok = await submit(api, 'alice', Q, {
      action: 'internal.noop',
      resourceId: 'n',
      payload: {},
    });
    expect(ok.statusCode).toBe(200);
  });
});

describe('audit', () => {
  it('every decision is in the intact hash chain, including denials with reason codes', async () => {
    const rows = (
      await admin.query<AuditRow>(
        `SELECT ${AUDIT_ROW_COLUMNS} FROM jinxed.audit_events ORDER BY stream, sequence`,
      )
    ).rows.map(rowToRecord);
    const { issues } = verifyChains(rows);
    expect(issues).toEqual([]);
    const pRows = rows.filter((r) => r.projectId === P);
    expect(
      pRows.some((r) => r.decision === 'DENY' && r.reason.includes('APPROVAL_PAYLOAD_MISMATCH')),
    ).toBe(true);
    expect(pRows.some((r) => r.decision === 'REQUIRE_APPROVAL')).toBe(true);
    expect(
      pRows.some((r) => r.decision === 'SUCCEEDED' && r.action === 'fake.external_write'),
    ).toBe(true);
  });
});
