import { setTimeout as sleep } from 'node:timers/promises';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { withScope } from '@jinxed/persistence';
import { createTestApi, SEED, type TestApi } from '../support/api';

// WP-02 review fixes (migration 0005): DB-level guards exercised directly as the runtime role jinxed_app.
let api: TestApi;
beforeAll(async () => {
  api = await createTestApi();
});
afterAll(async () => {
  await api?.close();
});

const A = SEED.orgs.acme.id;
const ws = SEED.workspaces.acme.id;
const validProfile = {
  kind: 'development',
  primary: { harness: 'fake-harness', modelFamily: 'fake-family-a' },
  coOrchestrator: { harness: 'fake-harness', modelFamily: 'fake-family-b' },
  verificationProfile: null,
};

async function newProject(name: string, extra: [string, string[]][] = []) {
  const alice = api.as('alice');
  const p = (await alice.post(`/api/v1/workspaces/${ws}/projects`, { name, goal: 'g' })).json();
  for (const [userId, roles] of extra) {
    const r = await alice.post(`/api/v1/projects/${p.id}/members`, { userId, roles });
    expect(r.statusCode).toBe(201);
  }
  return p.id as string;
}

const scopeOf = (principalId: string, projectId: string) => ({
  principalId,
  organizationId: A,
  projectIds: [projectId],
});

/** A raw jinxed_app connection with an open transaction and transaction-local scope. */
async function openTx(principalId: string, projectId: string) {
  const c = new pg.Client({ connectionString: api.db.appUrl });
  await c.connect();
  await c.query('BEGIN');
  await c.query(
    `SELECT set_config('jinxed.principal_id', $1, true), set_config('jinxed.org_id', $2, true),
            set_config('jinxed.project_ids', $3, true)`,
    [principalId, A, projectId],
  );
  return c;
}

describe('fix 1: last-owner rule under concurrency', () => {
  it('two owners revoking each other in parallel transactions leave at least one active owner', async () => {
    const pid = await newProject('Concurrent Owners', [[SEED.users.vera.id, ['project_owner']]]);
    const a = await openTx(SEED.users.alice.id, pid);
    const b = await openTx(SEED.users.vera.id, pid);
    try {
      // alice revokes vera (holds the per-project lock, not yet committed)
      await a.query('SELECT jinxed.change_project_member($1, $2, $3, NULL, 1)', [
        A,
        pid,
        SEED.users.vera.id,
      ]);
      // vera concurrently revokes alice: must wait for the lock, then see alice's committed revoke
      const bResult = b
        .query('SELECT jinxed.change_project_member($1, $2, $3, NULL, 1)', [
          A,
          pid,
          SEED.users.alice.id,
        ])
        .then(
          () => 'ok',
          (e: Error) => e.message,
        );
      await sleep(300);
      let settled = false;
      void bResult.then(() => (settled = true));
      await sleep(50);
      expect(settled).toBe(false); // blocked on the lock while alice's transaction is open
      await a.query('COMMIT');
      const outcome = await bResult;
      expect(outcome).toMatch(/requires project_owner or project_admin/); // vera is no longer a member
      await b.query('ROLLBACK');
    } finally {
      await a.end();
      await b.end();
    }
    const owners = await withScope(api.db.appPool, scopeOf(SEED.users.alice.id, pid), async (q) =>
      (
        await q.query(
          `SELECT user_id FROM jinxed.project_memberships
           WHERE project_id = $1 AND revoked_at IS NULL AND 'project_owner' = ANY(roles)`,
          [pid],
        )
      ).rows.map((r) => r.user_id),
    );
    expect(owners).toEqual([SEED.users.alice.id]);
  });

  it('parallel revocations through the API also keep an owner', async () => {
    const pid = await newProject('Concurrent API', [[SEED.users.vera.id, ['project_owner']]]);
    const [r1, r2] = await Promise.all([
      api
        .as('alice')
        .delete(`/api/v1/projects/${pid}/members/${SEED.users.vera.id}`, { 'if-match': '1' }),
      api
        .as('vera')
        .delete(`/api/v1/projects/${pid}/members/${SEED.users.alice.id}`, { 'if-match': '1' }),
    ]);
    expect([r1.statusCode, r2.statusCode].filter((s) => s === 204)).toHaveLength(1);
    const pg2 = new pg.Client({ connectionString: api.db.adminUrl });
    await pg2.connect();
    const n = (
      await pg2.query(
        `SELECT count(*)::int AS n FROM jinxed.project_memberships
         WHERE project_id = $1 AND revoked_at IS NULL AND 'project_owner' = ANY(roles)`,
        [pid],
      )
    ).rows[0].n;
    await pg2.end();
    expect(n).toBe(1);
  });
});

describe('fix 2: projects trigger mirrors the authz matrix and activation preconditions', () => {
  const upd = (principal: string, pid: string, sql: string) =>
    withScope(api.db.appPool, scopeOf(principal, pid), (q) =>
      q.query(`UPDATE jinxed.projects SET ${sql}, version = version + 1 WHERE id = $1`, [pid]),
    );

  async function toState(pid: string, target: 'CONFIGURED' | 'ACTIVE' | 'PAUSED') {
    const alice = api.as('alice');
    await alice.patch(`/api/v1/projects/${pid}/orchestration`, validProfile, { 'if-match': '0' });
    if (target === 'CONFIGURED') return;
    let v = (await alice.get(`/api/v1/projects/${pid}`)).json().version;
    v = (
      await alice.post(`/api/v1/projects/${pid}/activate`, undefined, { 'if-match': `${v}` })
    ).json().version;
    if (target === 'PAUSED')
      await alice.post(`/api/v1/projects/${pid}/pause`, undefined, { 'if-match': `${v}` });
  }

  it('operator cannot archive or rewrite name/goal directly; may pause', async () => {
    const pid = await newProject('Operator Direct', [[SEED.users.vera.id, ['operator']]]);
    await toState(pid, 'PAUSED');
    await expect(upd(SEED.users.vera.id, pid, `lifecycle = 'ARCHIVED'`)).rejects.toThrow(
      /requires project_owner/,
    );
    await expect(upd(SEED.users.vera.id, pid, `goal = 'rewritten'`)).rejects.toThrow(
      /project content/,
    );
    await expect(upd(SEED.users.vera.id, pid, `name = 'rewritten'`)).rejects.toThrow(
      /project content/,
    );
    await expect(upd(SEED.users.vera.id, pid, `lifecycle = 'ACTIVE'`)).rejects.toThrow(
      /requires project_owner or project_admin/,
    );
  });

  it('project_admin cannot archive directly; owner can', async () => {
    const pid = await newProject('Admin Direct', [[SEED.users.vera.id, ['project_admin']]]);
    await expect(upd(SEED.users.vera.id, pid, `lifecycle = 'ARCHIVED'`)).rejects.toThrow(
      /archiving requires/,
    );
    await expect(upd(SEED.users.alice.id, pid, `lifecycle = 'ARCHIVED'`)).resolves.toMatchObject({
      rowCount: 1,
    });
  });

  it('CONFIGURED/ACTIVE require a valid current orchestration profile in the DB', async () => {
    const pid = await newProject('No Profile');
    await expect(upd(SEED.users.alice.id, pid, `lifecycle = 'CONFIGURED'`)).rejects.toThrow(
      /valid orchestration profile/,
    );
    await toState(pid, 'CONFIGURED');
    // a newer, invalid revision written directly makes activation impossible
    await withScope(api.db.appPool, scopeOf(SEED.users.alice.id, pid), (q) =>
      q.query(
        `INSERT INTO jinxed.orchestration_profiles (organization_id, project_id, revision, kind, config, valid, created_by)
         VALUES ($1, $2, 2, 'general', '{}'::jsonb, false, $3)`,
        [A, pid, SEED.users.alice.id],
      ),
    );
    await expect(upd(SEED.users.alice.id, pid, `lifecycle = 'ACTIVE'`)).rejects.toThrow(
      /valid orchestration profile/,
    );
  });

  it('a principal without project membership cannot change lifecycle even if the row were visible', async () => {
    const pid = await newProject('Outsider');
    // arno injected into scope without membership: RLS hides the row (0 rows), nothing changes
    const r = await upd(SEED.users.arno.id, pid, `lifecycle = 'ARCHIVED'`);
    expect(r.rowCount).toBe(0);
  });
});

describe('fix 6: explicit EXECUTE allowlist for jinxed_app', () => {
  it('jinxed_app can execute exactly the allowlisted functions in schema jinxed', async () => {
    const rows = (
      await api.db.appPool.query(
        `SELECT p.oid::regprocedure::text AS f FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
         WHERE n.nspname = 'jinxed' AND has_function_privilege('jinxed_app', p.oid, 'EXECUTE') ORDER BY 1`,
      )
    ).rows.map((r) => r.f);
    expect(rows).toEqual(
      [
        'jinxed.add_project_member(uuid,uuid,uuid,text[])',
        // WP-03 (0008): approval lifecycle (decide/revoke/consume) and the human-principal helper
        // 0010: consume also binds effective risk, classification and obligations (old 8-arg form dropped)
        'jinxed.approval_consume(uuid,uuid,uuid,text,text,text,text,text,text,text,text[])',
        'jinxed.approval_decide(uuid,uuid,uuid,boolean,integer,text)',
        'jinxed.approval_revoke(uuid,uuid,uuid,integer)',
        // WP-03 (0009): artifact grant check (RLS helper) and atomic artifact + owner-grant registration
        'jinxed.artifact_access(uuid,uuid,uuid,boolean)',
        'jinxed.artifact_register(uuid,uuid,uuid,text,text)',
        // WP-03 (0007): audit stream head + lock for the hash-chained writer
        'jinxed.audit_stream_head(text)',
        'jinxed.caller_is_human()',
        // WP-04 (0011): system-principal helpers (constant id + "is the caller the scheduler") and the
        // system-only due-project discovery (ids only; raises JX403 for any other principal)
        'jinxed.caller_is_system()',
        'jinxed.caller_is_worker()',
        'jinxed.scheduler_due_projects(integer)',
        'jinxed.system_principal_id()',
        // WP-04 round 1 (0012): RLS role/lease helpers used by the write policies (invoker, read-only), the
        // definer lease claim (worker/system only, token generated by the DB) and the definer settlement
        // (system, task writer or last lease holder; cascades + closes budgets bottom-up)
        'jinxed.caller_attempt_valid(uuid,uuid,uuid,uuid)',
        'jinxed.caller_holds_lease(uuid,uuid,uuid)',
        'jinxed.caller_is_budget_manager(uuid,uuid)',
        'jinxed.caller_is_task_writer(uuid,uuid)',
        'jinxed.lease_acquire(uuid,uuid,uuid,integer)',
        'jinxed.task_settle(uuid,uuid,uuid)',
        // WP-05 (0014): worker binding helpers used by RLS/lease checks (definer, read-only, caller-scoped) and
        // the definer worker protocol entry points — each re-checks its caller (gateway principal, enrolled worker
        // session, human project/org manager or the current lease holder of the attempt)
        'jinxed.caller_worker_id(uuid,uuid,boolean)',
        'jinxed.caller_is_registered_worker()',
        'jinxed.caller_registered_worker_id()',
        'jinxed.worker_session_binding_ok(uuid,uuid)',
        // M2.5 (0033): the 15-argument form adds authMode, executionMode, capabilityStatus, region,
        // providerConnectionId, operatorTermsAck, and supportedRoles; the 8-argument form is revoked.
        'jinxed.worker_enrollment_token_create(uuid,uuid[],text,integer,text,text,text,text,text,text,text,text,uuid,boolean,text[])',
        // WP-08 (0021): digests + runner identity helpers (immutable / caller-only), blind-isolation predicates used
        // by the RESTRICTIVE read policies (definer, read-only, about the CALLER or an insert's grantee only), the
        // verification-task predicate of the message write policy, and the definer verification entry points (each
        // re-checks its caller: system, trusted runner, C/D lease holder, human owner/admin or assigned reviewer)
        'jinxed.jsonb_digest(jsonb)',
        'jinxed.test_baseline_digest(jsonb,jsonb,text)',
        'jinxed.runner_principal_id()',
        'jinxed.caller_is_runner()',
        'jinxed.blind_hidden_tasks()',
        'jinxed.blind_projects()',
        'jinxed.blind_hidden_artifacts()',
        'jinxed.blind_hidden_contexts()',
        'jinxed.blind_hidden_runs()',
        'jinxed.blind_hidden_attempts_for(uuid,uuid)',
        'jinxed.blind_hidden_artifacts_for(uuid,uuid)',
        'jinxed.blind_hidden_contexts_for(uuid,uuid)',
        'jinxed.task_is_verification(uuid,uuid,uuid)',
        'jinxed.verification_due_projects(integer)',
        'jinxed.runner_due_runs(integer)',
        'jinxed.verification_artifact_objects(uuid,uuid,uuid,uuid[])',
        'jinxed.zone_candidate_artifact(uuid,uuid,uuid,uuid)',
        'jinxed.verification_attempt_family(uuid,uuid,uuid)',
        'jinxed.verification_family_available(uuid,uuid,text)',
        'jinxed.verification_co_available(uuid,uuid)',
        'jinxed.verification_review_assign(uuid,uuid,uuid,uuid)',
        'jinxed.verification_review_brief(uuid,uuid,uuid)',
        'jinxed.verification_review_submit(uuid,uuid,uuid,jsonb,integer)',
        'jinxed.verification_human_decide(uuid,uuid,uuid,text,text,text)',
        // WP-08 (0022): the pure independence-gate rule (immutable, reads nothing) and the system-only entry point
        // of the server-derived Independence Profile (JX404 for any other caller; the internal derivation is NOT
        // app-executable)
        'jinxed.verification_independent(jsonb)',
        'jinxed.verification_independence(uuid,uuid,uuid)',
        'jinxed.task_rework_feedback(uuid,uuid,uuid)',
        'jinxed.worker_enroll(text,text,jsonb,text,integer)',
        'jinxed.worker_session_authenticate(text)',
        'jinxed.worker_session_rotate(text,integer)',
        'jinxed.worker_heartbeat()',
        'jinxed.worker_set_status(uuid,uuid,text,integer)',
        'jinxed.worker_enrollment_revoke(uuid,uuid,uuid)',
        'jinxed.artifact_register_attempt(uuid,uuid,uuid,text,text,uuid,uuid)',
        'jinxed.attempt_context_open(uuid,uuid,uuid,uuid,text)',
        // WP-05 review round 1 (0015): scoped kill-switch read (NULL outside the project scope → treated as
        // engaged), enrollment token list/revoke (project owner/admin) and the attempt-output check of a report
        // (current lease holder only). The unscoped kill_switch_engaged_internal is NOT app-executable.
        'jinxed.kill_switch_engaged(uuid,uuid)',
        'jinxed.worker_enrollment_token_list(uuid,uuid)',
        'jinxed.worker_enrollment_token_list_ext(uuid,uuid)',
        'jinxed.worker_provider_connection_get(uuid,uuid,uuid)',
        'jinxed.worker_proxy_lease_check(uuid,uuid,uuid,uuid,uuid,bigint)',
        'jinxed.worker_enrollment_token_revoke(uuid,uuid,uuid,integer)',
        'jinxed.attempt_output_artifacts(uuid,uuid,uuid,uuid[])',
        // WP-07 (0016): orchestration definer entry points — instance ensure (system or task writer; derived from
        // the stored profile only), dynamic allocation + usage counts (system), session open (system or the task
        // creator), escalation decision (human project owner/admin), supervisor overview and due projects (system)
        'jinxed.orchestration_instances_ensure(uuid,uuid)',
        'jinxed.agent_definition_usage(uuid,uuid)',
        'jinxed.agent_instance_allocate(uuid,uuid,text,uuid,text,integer)',
        'jinxed.agent_session_open(uuid,uuid,uuid)',
        'jinxed.orchestration_plan_decide(uuid,uuid,uuid,boolean,integer)',
        'jinxed.supervisor_project_overview()',
        'jinxed.orchestration_due_projects(integer)',
        // WP-07 review round 1 (0017): current valid profile revision and the "request waits for a human / the Co"
        // predicate (invoker, read-only, RLS-scoped) and the definition retirement (org owner/admin, If-Match)
        'jinxed.orchestration_current_revision(uuid,uuid)',
        'jinxed.orchestration_request_waiting(uuid,uuid,uuid)',
        'jinxed.agent_definition_retire(uuid,uuid,integer)',
        // WP-10 (0025): Git RLS write helpers (invoker, read-only) and the system-only definer entry points
        // (webhook routing by provider repository id → ids only; polling due projects)
        'jinxed.git_caller_may_write(uuid,uuid,uuid)',
        'jinxed.git_caller_is_manager(uuid,uuid)',
        'jinxed.git_webhook_route(text,text)',
        'jinxed.git_due_projects(integer)',
        // WP-10 review round 1 (0027): the zone C/D reviewer's read of the frozen Git candidate (lease-checked)
        'jinxed.zone_candidate_git(uuid,uuid,uuid)',
        'jinxed.caller_org_roles(uuid)',
        'jinxed.caller_project_roles(uuid,uuid)',
        'jinxed.change_project_member(uuid,uuid,uuid,text[],integer)',
        'jinxed.current_org_id()',
        'jinxed.current_principal_id()',
        'jinxed.org_has_members(uuid)',
        'jinxed.org_project_directory(uuid,uuid)',
        'jinxed.project_has_members(uuid,uuid)',
        'jinxed.project_in_scope(uuid,uuid)',
        'jinxed.resolve_principal(text,text)',
      ].sort(),
    );
  });

  it('global default privileges revoke PUBLIC EXECUTE on future functions of jinxed_owner (0006)', async () => {
    const rows = (
      await api.db.appPool.query(
        `SELECT d.defaclnamespace::int AS ns, d.defaclacl::text AS acl FROM pg_default_acl d
         JOIN pg_roles r ON r.oid = d.defaclrole
         WHERE r.rolname = 'jinxed_owner' AND d.defaclobjtype = 'f'`,
      )
    ).rows as { ns: number; acl: string }[];
    // A global (namespace 0) entry must exist; without it the built-in PUBLIC grant applies to new functions.
    const global = rows.find((r) => r.ns === 0);
    expect(global, 'missing global default ACL for jinxed_owner functions').toBeDefined();
    for (const { acl } of rows) {
      expect(acl).not.toMatch(/jinxed_app=/);
      expect(acl).not.toMatch(/(^|[{,])=X/);
    }
  });

  it('a function newly created by jinxed_owner is not executable by PUBLIC or jinxed_app', async () => {
    const admin = new pg.Client({ connectionString: api.db.adminUrl });
    await admin.connect();
    try {
      await admin.query('SET ROLE jinxed_owner');
      await admin.query(
        'CREATE FUNCTION jinxed.zz_probe_new_fn() RETURNS int LANGUAGE sql AS $$ SELECT 1 $$',
      );
      await admin.query('RESET ROLE');
      const r = await admin.query(
        `SELECT has_function_privilege('public', 'jinxed.zz_probe_new_fn()', 'EXECUTE') AS pub,
                has_function_privilege('jinxed_app', 'jinxed.zz_probe_new_fn()', 'EXECUTE') AS app`,
      );
      expect(r.rows[0]).toEqual({ pub: false, app: false });
    } finally {
      await admin.query('RESET ROLE').catch(() => {});
      await admin.query('DROP FUNCTION IF EXISTS jinxed.zz_probe_new_fn()');
      await admin.end();
    }
  });

  it('trigger functions still fire for the runtime role without EXECUTE grants', async () => {
    const pid = await newProject('Trigger Fires');
    const r = await api
      .as('alice')
      .patch(`/api/v1/projects/${pid}`, { goal: 'x' }, { 'if-match': '1' });
    expect(r.statusCode).toBe(200);
  });
});

describe('WP-09 review rounds 2/3 (F1, R3-1): every task-linked table carries a RESTRICTIVE blind read policy', () => {
  // Columns that tie a row to a task (directly or through an attempt, run, session, action request or pull request),
  // matched by PATTERN so a new column such as origin_task_id or pull_request_ids is caught. A table with one of them
  // needs a RESTRICTIVE SELECT policy for the runtime role whose expression references a blind_* function
  // (a *_worker_binding or other restrictive policy does not count).
  const LINK_PATTERNS = [
    '%task_id%',
    '%attempt_id%',
    '%run_id%',
    '%session_id%',
    'pull_request_id%',
    'action_request_id',
  ];
  // Tables whose content is tied to tasks without such a column (event envelopes): also need a blind policy.
  const ENVELOPE_TABLES = ['outbox', 'dead_letters', 'project_events'];
  // Justified exemptions (anything else must have a blind policy).
  const EXEMPT: Record<string, string> = {
    orchestration_work:
      'scheduler bookkeeping (failure counter, timestamps; no content) readable by the system principal only',
  };

  it('no task-linked table in schema jinxed lacks a RESTRICTIVE blind SELECT policy for jinxed_app', async () => {
    const c = new pg.Client({ connectionString: api.db.adminUrl });
    await c.connect();
    try {
      const rows = (
        await c.query<{ table_name: string; cols: string[]; blind: boolean }>(
          `WITH linked AS (
             SELECT c.table_name::text AS table_name, array_agg(c.column_name::text ORDER BY c.column_name) AS cols
               FROM information_schema.columns c
               JOIN information_schema.tables t ON t.table_schema = c.table_schema
                                               AND t.table_name = c.table_name AND t.table_type = 'BASE TABLE'
              WHERE c.table_schema = 'jinxed' AND c.column_name::text LIKE ANY ($1::text[])
              GROUP BY c.table_name
             UNION ALL
             SELECT unnest($2::text[]), ARRAY['(envelope)'])
           SELECT l.table_name, l.cols,
                  EXISTS (SELECT 1 FROM pg_policies p
                           WHERE p.schemaname = 'jinxed' AND p.tablename = l.table_name
                             AND p.permissive = 'RESTRICTIVE' AND p.cmd IN ('SELECT', 'ALL')
                             AND 'jinxed_app' = ANY (p.roles)
                             AND p.qual ~ 'jinxed[.]blind_[a-z_]+[(]') AS blind
             FROM linked l ORDER BY l.table_name`,
          [LINK_PATTERNS, ENVELOPE_TABLES],
        )
      ).rows;
      expect(rows.length).toBeGreaterThan(35);
      for (const t of ['git_issues', 'delegations', 'git_releases', 'outbox', 'dead_letters'])
        expect(rows.map((r) => r.table_name)).toContain(t);
      const missing = rows
        .filter((r) => !r.blind && !(r.table_name in EXEMPT))
        .map((r) => `${r.table_name} (${r.cols.join(', ')})`);
      expect(missing).toEqual([]);
      // the exemptions are real tables and still have no read path for non-system principals
      const exempt = rows.filter((r) => r.table_name in EXEMPT);
      expect(exempt.map((r) => r.table_name)).toEqual(['orchestration_work']);
      const reads = (
        await c.query<{ qual: string }>(
          `SELECT qual FROM pg_policies WHERE schemaname = 'jinxed' AND tablename = 'orchestration_work'
             AND cmd IN ('SELECT', 'ALL') AND permissive = 'PERMISSIVE' AND 'jinxed_app' = ANY (roles)`,
        )
      ).rows;
      expect(reads.length).toBeGreaterThan(0);
      for (const r of reads) expect(r.qual).toContain('caller_is_system()');
    } finally {
      await c.end();
    }
  });

  it('the outbox is readable only by the relay (system) and by project owners/admins (DLQ runbook)', async () => {
    const c = new pg.Client({ connectionString: api.db.adminUrl });
    await c.connect();
    try {
      const reads = (
        await c.query<{ qual: string }>(
          `SELECT qual FROM pg_policies WHERE schemaname = 'jinxed' AND tablename = 'outbox'
             AND cmd IN ('SELECT', 'ALL') AND permissive = 'PERMISSIVE' AND 'jinxed_app' = ANY (roles)`,
        )
      ).rows;
      expect(reads).toHaveLength(1);
      expect(reads[0]!.qual).toContain('caller_is_system()');
      expect(reads[0]!.qual).toContain('project_owner');
      expect(reads[0]!.qual).not.toContain("'viewer'");
    } finally {
      await c.end();
    }
  });
});
