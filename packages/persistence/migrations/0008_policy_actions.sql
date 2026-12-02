-- 0008 (WP-03): immutable policy revisions + bindings, autonomy profiles, kill switch, action requests, approvals,
-- action executions (idempotent), fake external writes and secret references.
-- Spec refs: §8.3, §12, §14 ("Approval bindet Payload-Hash und expires_at; external action unique idempotency_key
-- scoped"); ADR-0003, ADR-0010, ADR-0014, ADR-0016.
--
-- * All tables are append-only for jinxed_app (SELECT, INSERT). Approval state changes go exclusively through the
--   SECURITY DEFINER functions approval_decide / approval_revoke / approval_consume (owner jinxed_definer), which
--   re-check the caller inside the database: no self-approval, approver role, expiry, binding to payload hash,
--   resource version, policy revision, principal and project; approvals are single-use (consumed).
-- * The DB refuses the autonomous/yolo presets (CHECK) until the WP-13 gate widens the constraint.

GRANT CREATE ON SCHEMA jinxed TO jinxed_definer;
SET ROLE jinxed_owner;
SET search_path = jinxed;

-- Caller is a human principal (agents/services never author policy, autonomy, approvals or kill switches).
CREATE FUNCTION jinxed.caller_is_human() RETURNS boolean
  LANGUAGE sql STABLE SET search_path = jinxed, pg_temp AS $$
    SELECT COALESCE((SELECT u.kind = 'human' FROM jinxed.users u WHERE u.id = jinxed.current_principal_id()), false)
  $$;

-- ---------------------------------------------------------------------------------------------------------------
-- Policies: immutable documents (rule language v1, ADR-0016). project_id NULL = org-level document.
CREATE TABLE jinxed.policies (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL REFERENCES jinxed.organizations(id),
  project_id uuid,
  name text NOT NULL CHECK (name ~ '^[a-z0-9][a-z0-9-]{1,62}$'),
  revision int NOT NULL CHECK (revision >= 1),
  document jsonb NOT NULL CHECK (jsonb_typeof(document) = 'object' AND pg_column_size(document) <= 65536),
  document_hash text NOT NULL CHECK (document_hash ~ '^[0-9a-f]{64}$'),
  created_by uuid NOT NULL REFERENCES jinxed.users(id),
  schema_version int NOT NULL DEFAULT 1,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (organization_id, id),
  UNIQUE NULLS NOT DISTINCT (organization_id, project_id, name, revision),
  FOREIGN KEY (organization_id, project_id) REFERENCES jinxed.projects(organization_id, id)
);
ALTER TABLE jinxed.policies ENABLE ROW LEVEL SECURITY;
ALTER TABLE jinxed.policies FORCE ROW LEVEL SECURITY;
CREATE POLICY policies_read ON jinxed.policies FOR SELECT TO jinxed_app
  USING ((project_id IS NULL AND organization_id = jinxed.current_org_id())
      OR (project_id IS NOT NULL AND jinxed.project_in_scope(organization_id, project_id)));
CREATE POLICY policies_insert ON jinxed.policies FOR INSERT TO jinxed_app
  WITH CHECK (created_by = jinxed.current_principal_id() AND jinxed.caller_is_human()
              AND ((project_id IS NULL AND organization_id = jinxed.current_org_id()
                    AND jinxed.caller_org_roles(organization_id) && ARRAY['org_owner','org_admin'])
                OR (project_id IS NOT NULL AND jinxed.project_in_scope(organization_id, project_id)
                    AND jinxed.caller_project_roles(organization_id, project_id)
                        && ARRAY['project_owner','project_admin'])));

-- Bindings: append-only revisions per slot (level, workspace, project, target, name). Current = max(revision);
-- policy_id NULL = unbound.
CREATE TABLE jinxed.policy_bindings (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL REFERENCES jinxed.organizations(id),
  level text NOT NULL CHECK (level IN ('org', 'workspace', 'project', 'repo', 'task', 'action')),
  workspace_id uuid,
  project_id uuid,
  target text CHECK (length(target) BETWEEN 1 AND 300 AND target ~ '^[A-Za-z0-9._:/@*-]+$'),
  name text NOT NULL CHECK (name ~ '^[a-z0-9][a-z0-9-]{1,62}$'),
  revision int NOT NULL CHECK (revision >= 1),
  policy_id uuid,
  created_by uuid NOT NULL REFERENCES jinxed.users(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  CHECK ((level = 'org' AND workspace_id IS NULL AND project_id IS NULL AND target IS NULL)
      OR (level = 'workspace' AND workspace_id IS NOT NULL AND project_id IS NULL AND target IS NULL)
      OR (level = 'project' AND project_id IS NOT NULL AND target IS NULL)
      OR (level IN ('repo', 'task', 'action') AND project_id IS NOT NULL AND target IS NOT NULL)),
  UNIQUE NULLS NOT DISTINCT (organization_id, level, workspace_id, project_id, target, name, revision),
  FOREIGN KEY (organization_id, workspace_id) REFERENCES jinxed.workspaces(organization_id, id),
  FOREIGN KEY (organization_id, project_id) REFERENCES jinxed.projects(organization_id, id),
  FOREIGN KEY (organization_id, policy_id) REFERENCES jinxed.policies(organization_id, id)
);
ALTER TABLE jinxed.policy_bindings ENABLE ROW LEVEL SECURITY;
ALTER TABLE jinxed.policy_bindings FORCE ROW LEVEL SECURITY;
CREATE POLICY policy_bindings_read ON jinxed.policy_bindings FOR SELECT TO jinxed_app
  USING ((project_id IS NULL AND organization_id = jinxed.current_org_id())
      OR (project_id IS NOT NULL AND jinxed.project_in_scope(organization_id, project_id)));
CREATE POLICY policy_bindings_insert ON jinxed.policy_bindings FOR INSERT TO jinxed_app
  WITH CHECK (created_by = jinxed.current_principal_id() AND jinxed.caller_is_human()
              AND ((project_id IS NULL AND organization_id = jinxed.current_org_id()
                    AND jinxed.caller_org_roles(organization_id) && ARRAY['org_owner','org_admin'])
                OR (project_id IS NOT NULL AND jinxed.project_in_scope(organization_id, project_id)
                    AND jinxed.caller_project_roles(organization_id, project_id)
                        && ARRAY['project_owner','project_admin']))
              -- a binding may only reference an org-level policy or a policy of the same project
              AND (policy_id IS NULL OR EXISTS (
                    SELECT 1 FROM jinxed.policies p
                    WHERE p.organization_id = policy_bindings.organization_id AND p.id = policy_bindings.policy_id
                      AND (p.project_id IS NULL OR p.project_id = policy_bindings.project_id))));

-- ---------------------------------------------------------------------------------------------------------------
-- Autonomy profiles: immutable revisions; no row = default (supervised, external actions disabled).
CREATE TABLE jinxed.autonomy_profiles (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL,
  project_id uuid NOT NULL,
  revision int NOT NULL CHECK (revision >= 1),
  -- autonomous/yolo are refused until the WP-13 gate (a later migration widens this constraint).
  preset text NOT NULL CHECK (preset IN ('observe', 'assist', 'supervised')),
  preset_version int NOT NULL CHECK (preset_version >= 1),
  external_enabled boolean NOT NULL DEFAULT false,
  external_targets text[] NOT NULL DEFAULT '{}' CHECK (cardinality(external_targets) <= 50),
  created_by uuid NOT NULL REFERENCES jinxed.users(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (organization_id, project_id, revision),
  FOREIGN KEY (organization_id, project_id) REFERENCES jinxed.projects(organization_id, id)
);
ALTER TABLE jinxed.autonomy_profiles ENABLE ROW LEVEL SECURITY;
ALTER TABLE jinxed.autonomy_profiles FORCE ROW LEVEL SECURITY;
CREATE POLICY autonomy_profiles_read ON jinxed.autonomy_profiles FOR SELECT TO jinxed_app
  USING (jinxed.project_in_scope(organization_id, project_id));
CREATE POLICY autonomy_profiles_insert ON jinxed.autonomy_profiles FOR INSERT TO jinxed_app
  WITH CHECK (jinxed.project_in_scope(organization_id, project_id) AND created_by = jinxed.current_principal_id()
              AND jinxed.caller_is_human()
              AND jinxed.caller_project_roles(organization_id, project_id) && ARRAY['project_owner','project_admin']);

-- Kill switch (minimal persistent flag; full semantics WP-13). Current state = max(revision).
CREATE TABLE jinxed.project_kill_switch (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL,
  project_id uuid NOT NULL,
  revision int NOT NULL CHECK (revision >= 1),
  engaged boolean NOT NULL,
  reason text NOT NULL CHECK (length(reason) BETWEEN 1 AND 500),
  created_by uuid NOT NULL REFERENCES jinxed.users(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (organization_id, project_id, revision),
  FOREIGN KEY (organization_id, project_id) REFERENCES jinxed.projects(organization_id, id)
);
ALTER TABLE jinxed.project_kill_switch ENABLE ROW LEVEL SECURITY;
ALTER TABLE jinxed.project_kill_switch FORCE ROW LEVEL SECURITY;
CREATE POLICY project_kill_switch_read ON jinxed.project_kill_switch FOR SELECT TO jinxed_app
  USING (jinxed.project_in_scope(organization_id, project_id));
CREATE POLICY project_kill_switch_insert ON jinxed.project_kill_switch FOR INSERT TO jinxed_app
  WITH CHECK (jinxed.project_in_scope(organization_id, project_id) AND created_by = jinxed.current_principal_id()
              AND jinxed.caller_is_human()
              AND ((engaged AND jinxed.caller_project_roles(organization_id, project_id)
                                 && ARRAY['project_owner','project_admin','operator'])
                OR (NOT engaged AND jinxed.caller_project_roles(organization_id, project_id)
                                     && ARRAY['project_owner','project_admin'])));

-- ---------------------------------------------------------------------------------------------------------------
-- Action requests: one immutable decision record per evaluation.
CREATE TABLE jinxed.action_requests (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL,
  project_id uuid NOT NULL,
  principal_id uuid NOT NULL REFERENCES jinxed.users(id),
  task_id uuid,
  attempt_id uuid,
  action text NOT NULL CHECK (action ~ '^[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*)+$' AND length(action) <= 100),
  resource_id text NOT NULL CHECK (length(resource_id) BETWEEN 1 AND 300),
  resource_version text CHECK (length(resource_version) <= 200),
  payload_hash text NOT NULL CHECK (payload_hash ~ '^[0-9a-f]{64}$'),
  risk_class text NOT NULL CHECK (risk_class IN ('low', 'medium', 'high', 'critical')),
  effective_risk text CHECK (effective_risk IN ('low', 'medium', 'high', 'critical')),
  classification text NOT NULL CHECK (length(classification) <= 40),
  idempotency_key text NOT NULL CHECK (idempotency_key ~ '^[A-Za-z0-9._:-]{8,200}$'),
  decision text NOT NULL CHECK (decision IN ('ALLOW', 'DENY', 'REQUIRE_APPROVAL')),
  policy_revision text NOT NULL CHECK (length(policy_revision) <= 200),
  reason_codes text[] NOT NULL,
  obligations text[] NOT NULL DEFAULT '{}',
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (organization_id, project_id, id),
  FOREIGN KEY (organization_id, project_id) REFERENCES jinxed.projects(organization_id, id)
);
CREATE INDEX action_requests_key_idx ON jinxed.action_requests (organization_id, project_id, idempotency_key);
ALTER TABLE jinxed.action_requests ENABLE ROW LEVEL SECURITY;
ALTER TABLE jinxed.action_requests FORCE ROW LEVEL SECURITY;
CREATE POLICY action_requests_read ON jinxed.action_requests FOR SELECT TO jinxed_app
  USING (jinxed.project_in_scope(organization_id, project_id));
CREATE POLICY action_requests_insert ON jinxed.action_requests FOR INSERT TO jinxed_app
  WITH CHECK (jinxed.project_in_scope(organization_id, project_id)
              AND principal_id = jinxed.current_principal_id());

-- Approvals: bound to payload hash, resource id + version, policy revision, requesting principal, project, expiry.
CREATE TABLE jinxed.approvals (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL,
  project_id uuid NOT NULL,
  action_request_id uuid NOT NULL,
  action text NOT NULL,
  resource_id text NOT NULL,
  resource_version text,
  payload_hash text NOT NULL CHECK (payload_hash ~ '^[0-9a-f]{64}$'),
  policy_revision text NOT NULL,
  risk_class text NOT NULL CHECK (risk_class IN ('low', 'medium', 'high', 'critical')),
  obligations text[] NOT NULL DEFAULT '{}',
  reason_codes text[] NOT NULL DEFAULT '{}',
  requested_by uuid NOT NULL REFERENCES jinxed.users(id),
  status text NOT NULL DEFAULT 'requested'
    CHECK (status IN ('requested', 'approved', 'denied', 'expired', 'revoked', 'consumed')),
  expires_at timestamptz NOT NULL,
  decided_by uuid REFERENCES jinxed.users(id),
  decided_at timestamptz,
  decision_note text CHECK (length(decision_note) <= 500),
  revoked_by uuid REFERENCES jinxed.users(id),
  revoked_at timestamptz,
  consumed_at timestamptz,
  version int NOT NULL DEFAULT 1,
  created_at timestamptz NOT NULL DEFAULT now(),
  CHECK (expires_at > created_at),
  -- No self-approval, enforced by the schema itself.
  CHECK (decided_by IS NULL OR decided_by <> requested_by),
  CHECK ((status IN ('approved', 'denied', 'consumed')) = (decided_by IS NOT NULL) OR status = 'revoked'
         OR status = 'expired'),
  UNIQUE (organization_id, project_id, id),
  FOREIGN KEY (organization_id, project_id) REFERENCES jinxed.projects(organization_id, id),
  FOREIGN KEY (organization_id, project_id, action_request_id)
    REFERENCES jinxed.action_requests(organization_id, project_id, id)
);
CREATE INDEX approvals_scope_status_idx ON jinxed.approvals (organization_id, project_id, status, created_at);
ALTER TABLE jinxed.approvals ENABLE ROW LEVEL SECURITY;
ALTER TABLE jinxed.approvals FORCE ROW LEVEL SECURITY;
CREATE POLICY approvals_read ON jinxed.approvals FOR SELECT TO jinxed_app
  USING (jinxed.project_in_scope(organization_id, project_id));
CREATE POLICY approvals_insert ON jinxed.approvals FOR INSERT TO jinxed_app
  WITH CHECK (jinxed.project_in_scope(organization_id, project_id)
              AND requested_by = jinxed.current_principal_id()
              AND status = 'requested' AND decided_by IS NULL AND revoked_by IS NULL AND consumed_at IS NULL
              AND version = 1 AND expires_at <= now() + interval '1 day');

-- Executions: the idempotency record of a side effect. UNIQUE (project, idempotency key) = at most one execution.
CREATE TABLE jinxed.action_executions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL,
  project_id uuid NOT NULL,
  action_request_id uuid NOT NULL,
  approval_id uuid,
  idempotency_key text NOT NULL CHECK (idempotency_key ~ '^[A-Za-z0-9._:-]{8,200}$'),
  action text NOT NULL,
  resource_id text NOT NULL,
  payload_hash text NOT NULL CHECK (payload_hash ~ '^[0-9a-f]{64}$'),
  executor text NOT NULL CHECK (executor ~ '^(internal|fake)\.[a-z0-9_.]+$'),
  executed_by uuid NOT NULL REFERENCES jinxed.users(id),
  status text NOT NULL CHECK (status IN ('SUCCEEDED', 'FAILED')),
  result jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (pg_column_size(result) <= 16384),
  result_digest text NOT NULL CHECK (result_digest ~ '^[0-9a-f]{64}$'),
  policy_revision text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (organization_id, project_id, id),
  UNIQUE (organization_id, project_id, idempotency_key),
  FOREIGN KEY (organization_id, project_id) REFERENCES jinxed.projects(organization_id, id),
  FOREIGN KEY (organization_id, project_id, action_request_id)
    REFERENCES jinxed.action_requests(organization_id, project_id, id),
  FOREIGN KEY (organization_id, project_id, approval_id) REFERENCES jinxed.approvals(organization_id, project_id, id)
);
ALTER TABLE jinxed.action_executions ENABLE ROW LEVEL SECURITY;
ALTER TABLE jinxed.action_executions FORCE ROW LEVEL SECURITY;
CREATE POLICY action_executions_read ON jinxed.action_executions FOR SELECT TO jinxed_app
  USING (jinxed.project_in_scope(organization_id, project_id));
CREATE POLICY action_executions_insert ON jinxed.action_executions FOR INSERT TO jinxed_app
  WITH CHECK (jinxed.project_in_scope(organization_id, project_id)
              AND executed_by = jinxed.current_principal_id());

-- FAKE external system (WP-03 has no real external writes): the fake executor records what it "wrote".
CREATE TABLE jinxed.fake_external_writes (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL,
  project_id uuid NOT NULL,
  execution_key text NOT NULL CHECK (execution_key ~ '^[A-Za-z0-9._:-]{8,200}$'),
  target text NOT NULL CHECK (length(target) BETWEEN 1 AND 300),
  payload_digest text NOT NULL CHECK (payload_digest ~ '^[0-9a-f]{64}$'),
  -- HMAC of the payload digest with the brokered (fake) credential: proves use without storing the secret.
  credential_proof text CHECK (credential_proof ~ '^[0-9a-f]{64}$'),
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (organization_id, project_id, execution_key),
  FOREIGN KEY (organization_id, project_id) REFERENCES jinxed.projects(organization_id, id)
);
ALTER TABLE jinxed.fake_external_writes ENABLE ROW LEVEL SECURITY;
ALTER TABLE jinxed.fake_external_writes FORCE ROW LEVEL SECURITY;
CREATE POLICY fake_external_writes_read ON jinxed.fake_external_writes FOR SELECT TO jinxed_app
  USING (jinxed.project_in_scope(organization_id, project_id));
CREATE POLICY fake_external_writes_insert ON jinxed.fake_external_writes FOR INSERT TO jinxed_app
  WITH CHECK (jinxed.project_in_scope(organization_id, project_id));

-- Secret references only (ADR-0007): there is no column for secret material.
CREATE TABLE jinxed.secret_refs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL,
  project_id uuid NOT NULL,
  name text NOT NULL CHECK (name ~ '^[a-z0-9][a-z0-9-]{1,62}$'),
  ref text NOT NULL CHECK (ref ~ '^(fake|vault|kms)://[A-Za-z0-9._/-]+$' AND length(ref) <= 300),
  purposes text[] NOT NULL CHECK (cardinality(purposes) BETWEEN 1 AND 10),
  created_by uuid NOT NULL REFERENCES jinxed.users(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (organization_id, project_id, id),
  UNIQUE (organization_id, project_id, name),
  FOREIGN KEY (organization_id, project_id) REFERENCES jinxed.projects(organization_id, id)
);
ALTER TABLE jinxed.secret_refs ENABLE ROW LEVEL SECURITY;
ALTER TABLE jinxed.secret_refs FORCE ROW LEVEL SECURITY;
CREATE POLICY secret_refs_read ON jinxed.secret_refs FOR SELECT TO jinxed_app
  USING (jinxed.project_in_scope(organization_id, project_id));
CREATE POLICY secret_refs_insert ON jinxed.secret_refs FOR INSERT TO jinxed_app
  WITH CHECK (jinxed.project_in_scope(organization_id, project_id) AND created_by = jinxed.current_principal_id()
              AND jinxed.caller_is_human()
              AND jinxed.caller_project_roles(organization_id, project_id) && ARRAY['project_owner','project_admin']);

GRANT SELECT, INSERT ON jinxed.policies, jinxed.policy_bindings, jinxed.autonomy_profiles,
  jinxed.project_kill_switch, jinxed.action_requests, jinxed.approvals, jinxed.action_executions,
  jinxed.fake_external_writes, jinxed.secret_refs TO jinxed_app;

-- ---------------------------------------------------------------------------------------------------------------
-- Approval state changes (definer).
GRANT SELECT, UPDATE (status, decided_by, decided_at, decision_note, revoked_by, revoked_at, consumed_at, version)
  ON jinxed.approvals TO jinxed_definer;
CREATE POLICY approvals_definer_read ON jinxed.approvals FOR SELECT TO jinxed_definer
  USING (jinxed.project_in_scope(organization_id, project_id));
CREATE POLICY approvals_definer_update ON jinxed.approvals FOR UPDATE TO jinxed_definer
  USING (jinxed.project_in_scope(organization_id, project_id))
  WITH CHECK (jinxed.project_in_scope(organization_id, project_id));

-- Approve (p_approve = true) or deny a requested approval. The approver must be a human project owner/admin/
-- reviewer other than the requester; EXTERNAL_APPROVAL obligations additionally require owner/admin.
CREATE FUNCTION jinxed.approval_decide(p_org uuid, p_project uuid, p_id uuid, p_approve boolean,
                                       p_expected_version int, p_note text)
  RETURNS int
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = jinxed, pg_temp AS $$
  DECLARE a record; roles text[];
  BEGIN
    IF NOT jinxed.project_in_scope(p_org, p_project) THEN
      RAISE EXCEPTION 'not found' USING ERRCODE = 'JX404';
    END IF;
    SELECT * INTO a FROM jinxed.approvals x
      WHERE x.organization_id = p_org AND x.project_id = p_project AND x.id = p_id FOR UPDATE;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'not found' USING ERRCODE = 'JX404';
    END IF;
    IF NOT jinxed.caller_is_human() THEN
      RAISE EXCEPTION 'only human principals may decide approvals' USING ERRCODE = 'JX403';
    END IF;
    roles := jinxed.caller_project_roles(p_org, p_project);
    IF NOT roles && ARRAY['project_owner','project_admin','reviewer'] THEN
      RAISE EXCEPTION 'deciding approvals requires project_owner, project_admin or reviewer' USING ERRCODE = 'JX403';
    END IF;
    IF 'EXTERNAL_APPROVAL' = ANY(a.obligations) AND NOT roles && ARRAY['project_owner','project_admin'] THEN
      RAISE EXCEPTION 'external approval requires project_owner or project_admin' USING ERRCODE = 'JX403';
    END IF;
    IF a.requested_by = jinxed.current_principal_id() THEN
      RAISE EXCEPTION 'self-approval is not permitted' USING ERRCODE = 'JX403';
    END IF;
    IF a.version <> p_expected_version THEN
      RAISE EXCEPTION 'stale approval version' USING ERRCODE = 'JX409';
    END IF;
    IF a.status <> 'requested' THEN
      RAISE EXCEPTION 'approval is not pending' USING ERRCODE = 'JX409';
    END IF;
    IF a.expires_at <= now() THEN
      RAISE EXCEPTION 'approval expired' USING ERRCODE = 'JX409';
    END IF;
    UPDATE jinxed.approvals x
      SET status = CASE WHEN p_approve THEN 'approved' ELSE 'denied' END,
          decided_by = jinxed.current_principal_id(), decided_at = now(),
          decision_note = left(p_note, 500), version = x.version + 1
      WHERE x.organization_id = p_org AND x.project_id = p_project AND x.id = p_id;
    RETURN a.version + 1;
  END $$;

-- Revoke a requested/approved approval (the requester or a project owner/admin).
CREATE FUNCTION jinxed.approval_revoke(p_org uuid, p_project uuid, p_id uuid, p_expected_version int)
  RETURNS int
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = jinxed, pg_temp AS $$
  DECLARE a record;
  BEGIN
    IF NOT jinxed.project_in_scope(p_org, p_project) THEN
      RAISE EXCEPTION 'not found' USING ERRCODE = 'JX404';
    END IF;
    SELECT * INTO a FROM jinxed.approvals x
      WHERE x.organization_id = p_org AND x.project_id = p_project AND x.id = p_id FOR UPDATE;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'not found' USING ERRCODE = 'JX404';
    END IF;
    IF a.requested_by <> jinxed.current_principal_id()
       AND NOT jinxed.caller_project_roles(p_org, p_project) && ARRAY['project_owner','project_admin'] THEN
      RAISE EXCEPTION 'revoking requires the requester or project_owner/project_admin' USING ERRCODE = 'JX403';
    END IF;
    IF a.version <> p_expected_version THEN
      RAISE EXCEPTION 'stale approval version' USING ERRCODE = 'JX409';
    END IF;
    IF a.status NOT IN ('requested', 'approved') THEN
      RAISE EXCEPTION 'approval cannot be revoked in its current state' USING ERRCODE = 'JX409';
    END IF;
    UPDATE jinxed.approvals x
      SET status = 'revoked', revoked_by = jinxed.current_principal_id(), revoked_at = now(), version = x.version + 1
      WHERE x.organization_id = p_org AND x.project_id = p_project AND x.id = p_id;
    RETURN a.version + 1;
  END $$;

-- Single-use consumption right before execution. Returns 'OK' (and marks the approval consumed) or a reason code;
-- every binding is re-checked under a row lock, so a concurrent revoke/decision serializes with it.
CREATE FUNCTION jinxed.approval_consume(p_org uuid, p_project uuid, p_id uuid, p_action text, p_resource_id text,
                                        p_resource_version text, p_payload_hash text, p_policy_revision text)
  RETURNS text
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = jinxed, pg_temp AS $$
  DECLARE a record;
  BEGIN
    IF NOT jinxed.project_in_scope(p_org, p_project) THEN
      RETURN 'APPROVAL_NOT_FOUND';
    END IF;
    SELECT * INTO a FROM jinxed.approvals x
      WHERE x.organization_id = p_org AND x.project_id = p_project AND x.id = p_id FOR UPDATE;
    IF NOT FOUND THEN
      RETURN 'APPROVAL_NOT_FOUND';
    END IF;
    IF a.requested_by <> jinxed.current_principal_id() THEN
      RETURN 'APPROVAL_PRINCIPAL_MISMATCH';
    END IF;
    IF a.status = 'consumed' THEN
      RETURN 'APPROVAL_ALREADY_USED';
    END IF;
    IF a.status = 'revoked' THEN
      RETURN 'APPROVAL_REVOKED';
    END IF;
    IF a.status = 'denied' THEN
      RETURN 'APPROVAL_DENIED';
    END IF;
    IF a.expires_at <= now() THEN
      RETURN 'APPROVAL_EXPIRED';
    END IF;
    IF a.status <> 'approved' THEN
      RETURN 'APPROVAL_NOT_GRANTED';
    END IF;
    IF a.decided_by = jinxed.current_principal_id() THEN
      RETURN 'APPROVAL_SELF_EXECUTION';
    END IF;
    IF a.action <> p_action OR a.resource_id <> p_resource_id
       OR a.resource_version IS DISTINCT FROM p_resource_version THEN
      RETURN 'APPROVAL_RESOURCE_MISMATCH';
    END IF;
    IF a.payload_hash <> p_payload_hash THEN
      RETURN 'APPROVAL_PAYLOAD_MISMATCH';
    END IF;
    IF a.policy_revision <> p_policy_revision THEN
      RETURN 'APPROVAL_POLICY_REVISION_CHANGED';
    END IF;
    UPDATE jinxed.approvals x SET status = 'consumed', consumed_at = now(), version = x.version + 1
      WHERE x.organization_id = p_org AND x.project_id = p_project AND x.id = p_id;
    RETURN 'OK';
  END $$;

RESET ROLE;

ALTER FUNCTION jinxed.approval_decide(uuid, uuid, uuid, boolean, int, text) OWNER TO jinxed_definer;
ALTER FUNCTION jinxed.approval_revoke(uuid, uuid, uuid, int) OWNER TO jinxed_definer;
ALTER FUNCTION jinxed.approval_consume(uuid, uuid, uuid, text, text, text, text, text) OWNER TO jinxed_definer;
REVOKE CREATE ON SCHEMA jinxed FROM jinxed_definer;

GRANT EXECUTE ON FUNCTION
  jinxed.caller_is_human(),
  jinxed.approval_decide(uuid, uuid, uuid, boolean, int, text),
  jinxed.approval_revoke(uuid, uuid, uuid, int),
  jinxed.approval_consume(uuid, uuid, uuid, text, text, text, text, text)
  TO jinxed_app;
GRANT EXECUTE ON FUNCTION jinxed.caller_is_human() TO jinxed_definer;
