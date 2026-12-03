-- 0014 (WP-05): worker registry, enrollment, sessions, worker <-> project binding and runtime-bound sessions/zones.
-- Spec refs: §6.1, §7.2, §8.1, §8.2, §9.1, §13, §15 (worker API); ADR-0006, ADR-0018, ADR-0019 (G05 obligations),
-- ADR-0020.
--
-- * Workers are ORG-scoped execution-plane principals (users.kind = 'service', issuer 'jinxed:worker'). A worker is
--   created only by redeeming a ONE-TIME, short-lived enrollment token that a human project owner/admin issued for an
--   explicit project list and sandbox tier. Only SHA-256 hashes of enrollment and session secrets are stored.
-- * Every worker request authenticates a short-lived worker SESSION (hash lookup through the worker-gateway principal,
--   which can do nothing else). The control plane then runs the request as the worker principal with the session id in
--   the transaction-local setting `jinxed.worker_session_id`.
-- * G05 obligation 1 (ADR-0019 MINOR 5): jinxed.lease_acquire issues a lease to a worker ONLY when the transaction
--   carries a valid session of a registered, ACTIVE worker of the org that is enrolled (ACTIVE) for the project and
--   whose sandbox tier satisfies the task's minimum tier. Lease holders keep their write rights only while their
--   session stays valid and their enrollment active (caller_holds_lease / caller_attempt_valid); revoking a worker or
--   an enrollment expires its leases immediately (the scheduler tick recovers the tasks).
-- * G05 obligation 3 (ADR-0019 round 3): lease_acquire refuses tasks whose attempt counter already reached
--   max_retries + 1, so a holder that re-queues its own task (ASSIGNED -> RECOVERING -> QUEUED) cannot run it past the
--   retry limit; the tick fails such tasks RETRY_LIMIT_EXCEEDED.
-- * G05 obligation 4 (ADR-0018 #5): tasks carry a verification zone and a verification subject; attempts carry the
--   zone; contexts carry a task subject. A_EXECUTION / B_BLIND exclusivity is enforced PER SUBJECT for task-bound
--   contexts and attempts (a principal that executed subject S can never hold a blind context/attempt on S and vice
--   versa), and per project for untasked (human) contexts as before. For worker principals, session and zone are bound
--   by the runtime: memory/context/artifact rows are only reachable when `jinxed.session_id` is the caller's CURRENT
--   valid attempt and `jinxed.zone` is that attempt's zone (restrictive RLS) — never a caller-declared value.

SET ROLE jinxed_owner;
SET search_path = jinxed;

-- ---------------------------------------------------------------------------------------------------------------
-- Helpers
CREATE FUNCTION jinxed.worker_gateway_principal_id() RETURNS uuid
  LANGUAGE sql IMMUTABLE AS $$ SELECT '00000000-0000-4000-8000-00000000f002'::uuid $$;
CREATE FUNCTION jinxed.caller_is_worker_gateway() RETURNS boolean
  LANGUAGE sql STABLE SET search_path = jinxed, pg_temp AS $$
    SELECT COALESCE(jinxed.current_principal_id() = jinxed.worker_gateway_principal_id(), false)
  $$;
-- The session id of the authenticated worker request (malformed or absent -> NULL -> fail closed).
CREATE FUNCTION jinxed.current_worker_session_id() RETURNS uuid
  LANGUAGE plpgsql STABLE SET search_path = jinxed, pg_temp AS $$
  DECLARE raw text := current_setting('jinxed.worker_session_id', true);
  BEGIN
    IF raw IS NULL OR raw !~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' THEN
      RETURN NULL;
    END IF;
    RETURN raw::uuid;
  END $$;
CREATE FUNCTION jinxed.sandbox_tier_rank(p_tier text) RETURNS int
  LANGUAGE sql IMMUTABLE AS $$
    SELECT CASE p_tier WHEN 'fake' THEN 0 WHEN 'process' THEN 1 WHEN 'container' THEN 2 WHEN 'vm' THEN 3 END
  $$;

-- ---------------------------------------------------------------------------------------------------------------
-- Registry
CREATE TABLE jinxed.workers (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL REFERENCES jinxed.organizations(id),
  principal_id uuid NOT NULL UNIQUE REFERENCES jinxed.users(id),
  name text NOT NULL CHECK (name ~ '^[a-z0-9][a-z0-9._-]{0,62}$'),
  -- Granted by the enrollment token (an admin decision), never self-declared by the worker.
  sandbox_tier text NOT NULL CHECK (sandbox_tier IN ('fake', 'process', 'container', 'vm')),
  -- Self-reported, informational only (harness ids/versions, os/arch); never an authorization source.
  capabilities jsonb NOT NULL DEFAULT '{}'::jsonb
    CHECK (jsonb_typeof(capabilities) = 'object' AND pg_column_size(capabilities) <= 4096),
  status text NOT NULL DEFAULT 'ACTIVE' CHECK (status IN ('ACTIVE', 'DRAINING', 'REVOKED')),
  enrolled_by uuid NOT NULL REFERENCES jinxed.users(id),
  last_heartbeat_at timestamptz,
  version int NOT NULL DEFAULT 1,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (organization_id, id)
);

CREATE TABLE jinxed.worker_enrollment_tokens (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL REFERENCES jinxed.organizations(id),
  token_hash text NOT NULL UNIQUE CHECK (token_hash ~ '^[0-9a-f]{64}$'),
  project_ids uuid[] NOT NULL CHECK (cardinality(project_ids) BETWEEN 1 AND 50),
  sandbox_tier text NOT NULL CHECK (sandbox_tier IN ('fake', 'process', 'container', 'vm')),
  created_by uuid NOT NULL REFERENCES jinxed.users(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL,
  used_at timestamptz,
  used_by_worker uuid,
  revoked_at timestamptz,
  CHECK (expires_at > created_at AND expires_at <= created_at + interval '24 hours'),
  CHECK ((used_at IS NULL) = (used_by_worker IS NULL)),
  UNIQUE (organization_id, id)
);

CREATE TABLE jinxed.worker_project_enrollments (
  organization_id uuid NOT NULL,
  project_id uuid NOT NULL,
  worker_id uuid NOT NULL,
  status text NOT NULL DEFAULT 'ACTIVE' CHECK (status IN ('ACTIVE', 'REVOKED')),
  created_by uuid NOT NULL REFERENCES jinxed.users(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  revoked_at timestamptz,
  revoked_by uuid REFERENCES jinxed.users(id),
  CHECK ((status = 'REVOKED') = (revoked_at IS NOT NULL)),
  PRIMARY KEY (project_id, worker_id),
  FOREIGN KEY (organization_id, project_id) REFERENCES jinxed.projects(organization_id, id),
  FOREIGN KEY (organization_id, worker_id) REFERENCES jinxed.workers(organization_id, id)
);

CREATE TABLE jinxed.worker_sessions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL,
  worker_id uuid NOT NULL,
  token_hash text NOT NULL UNIQUE CHECK (token_hash ~ '^[0-9a-f]{64}$'),
  created_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL,
  last_seen_at timestamptz,
  revoked_at timestamptz,
  CHECK (expires_at > created_at AND expires_at <= created_at + interval '24 hours'),
  FOREIGN KEY (organization_id, worker_id) REFERENCES jinxed.workers(organization_id, id)
);
CREATE INDEX worker_sessions_worker_idx ON jinxed.worker_sessions (worker_id) WHERE revoked_at IS NULL;

ALTER TABLE jinxed.workers ENABLE ROW LEVEL SECURITY;
ALTER TABLE jinxed.workers FORCE ROW LEVEL SECURITY;
ALTER TABLE jinxed.worker_enrollment_tokens ENABLE ROW LEVEL SECURITY;
ALTER TABLE jinxed.worker_enrollment_tokens FORCE ROW LEVEL SECURITY;
ALTER TABLE jinxed.worker_project_enrollments ENABLE ROW LEVEL SECURITY;
ALTER TABLE jinxed.worker_project_enrollments FORCE ROW LEVEL SECURITY;
ALTER TABLE jinxed.worker_sessions ENABLE ROW LEVEL SECURITY;
ALTER TABLE jinxed.worker_sessions FORCE ROW LEVEL SECURITY;

-- The caller's own worker id (definer: avoids RLS recursion between workers and enrollments).
CREATE FUNCTION jinxed.caller_registered_worker_id() RETURNS uuid
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = jinxed, pg_temp AS $$
    SELECT w.id FROM jinxed.workers w WHERE w.principal_id = jinxed.current_principal_id()
  $$;

-- Runtime role: read-only views of the registry (the worker itself, org owners/admins, project managers of a project
-- the worker is enrolled in). Tokens and sessions are not readable at all (hashes stay inside the definer functions).
-- Every write goes through the SECURITY DEFINER functions below.
CREATE POLICY workers_read ON jinxed.workers FOR SELECT TO jinxed_app
  USING (organization_id = jinxed.current_org_id()
         AND (principal_id = jinxed.current_principal_id()
              OR jinxed.caller_org_roles(organization_id) && ARRAY['org_owner', 'org_admin']
              OR EXISTS (SELECT 1 FROM jinxed.worker_project_enrollments e
                         WHERE e.organization_id = workers.organization_id AND e.worker_id = workers.id
                           AND jinxed.project_in_scope(e.organization_id, e.project_id)
                           AND jinxed.caller_project_roles(e.organization_id, e.project_id)
                               && ARRAY['project_owner', 'project_admin', 'operator'])));
CREATE POLICY worker_project_enrollments_read ON jinxed.worker_project_enrollments FOR SELECT TO jinxed_app
  USING (jinxed.project_in_scope(organization_id, project_id)
         AND (jinxed.caller_project_roles(organization_id, project_id)
                && ARRAY['project_owner', 'project_admin', 'operator']
              OR jinxed.caller_org_roles(organization_id) && ARRAY['org_owner', 'org_admin']
              OR worker_id = jinxed.caller_registered_worker_id()));
GRANT SELECT ON jinxed.workers, jinxed.worker_project_enrollments TO jinxed_app;

-- ---------------------------------------------------------------------------------------------------------------
-- Task zone / subject / minimum sandbox tier; attempt worker binding + zone; context task subject.
ALTER TABLE jinxed.tasks
  ADD COLUMN zone text NOT NULL DEFAULT 'A_EXECUTION'
    CHECK (zone IN ('A_EXECUTION', 'B_BLIND', 'C_ADVERSARIAL', 'D_ARBITRATION')),
  ADD COLUMN verification_subject_id uuid,
  ADD COLUMN min_sandbox_tier text NOT NULL DEFAULT 'container'
    CHECK (min_sandbox_tier IN ('fake', 'process', 'container', 'vm')),
  ADD CONSTRAINT tasks_zone_subject CHECK ((zone = 'A_EXECUTION') = (verification_subject_id IS NULL)),
  ADD CONSTRAINT tasks_verification_subject_fk FOREIGN KEY (organization_id, project_id, verification_subject_id)
    REFERENCES jinxed.tasks(organization_id, project_id, id);
-- zone/subject/tier are immutable for the runtime role: no UPDATE grant on these columns (column grants, 0011/0012).

ALTER TABLE jinxed.task_attempts
  ADD COLUMN worker_id uuid,
  ADD COLUMN worker_session_id uuid REFERENCES jinxed.worker_sessions(id),
  ADD COLUMN zone text NOT NULL DEFAULT 'A_EXECUTION'
    CHECK (zone IN ('A_EXECUTION', 'B_BLIND', 'C_ADVERSARIAL', 'D_ARBITRATION')),
  ADD CONSTRAINT task_attempts_worker_fk FOREIGN KEY (organization_id, worker_id)
    REFERENCES jinxed.workers(organization_id, id),
  ADD CONSTRAINT task_attempts_worker_session CHECK ((worker_id IS NULL) = (worker_session_id IS NULL));

ALTER TABLE jinxed.contexts
  ADD COLUMN task_id uuid,
  ADD COLUMN attempt_id uuid,
  ADD CONSTRAINT contexts_task_fk FOREIGN KEY (organization_id, project_id, task_id)
    REFERENCES jinxed.tasks(organization_id, project_id, id),
  ADD CONSTRAINT contexts_attempt_fk FOREIGN KEY (organization_id, project_id, attempt_id)
    REFERENCES jinxed.task_attempts(organization_id, project_id, id),
  ADD CONSTRAINT contexts_attempt_needs_task CHECK (attempt_id IS NULL OR task_id IS NOT NULL);

RESET ROLE;

-- ---------------------------------------------------------------------------------------------------------------
-- Worker gateway principal: may only enroll and authenticate sessions (functions below); no memberships, never
-- resolvable through the user API (issuer jinxed:system).
INSERT INTO jinxed.users (id, external_subject, issuer, display_name, kind)
VALUES ('00000000-0000-4000-8000-00000000f002', 'worker-gateway', 'jinxed:system', 'jinxed worker gateway (system)',
        'service')
ON CONFLICT (id) DO NOTHING;

-- Definer access to the registry (the functions re-check every caller right themselves).
GRANT SELECT, INSERT, UPDATE ON jinxed.workers, jinxed.worker_enrollment_tokens, jinxed.worker_project_enrollments,
  jinxed.worker_sessions TO jinxed_definer;
CREATE POLICY workers_definer ON jinxed.workers FOR ALL TO jinxed_definer USING (true) WITH CHECK (true);
CREATE POLICY worker_enrollment_tokens_definer ON jinxed.worker_enrollment_tokens FOR ALL TO jinxed_definer
  USING (true) WITH CHECK (true);
CREATE POLICY worker_project_enrollments_definer ON jinxed.worker_project_enrollments FOR ALL TO jinxed_definer
  USING (true) WITH CHECK (true);
CREATE POLICY worker_sessions_definer ON jinxed.worker_sessions FOR ALL TO jinxed_definer
  USING (true) WITH CHECK (true);
GRANT INSERT ON jinxed.users TO jinxed_definer;
CREATE POLICY users_definer_worker_insert ON jinxed.users FOR INSERT TO jinxed_definer
  WITH CHECK (kind = 'service' AND issuer = 'jinxed:worker' AND external_subject ~ '^worker:[0-9a-f-]{36}$');
GRANT UPDATE (lease_expires_at) ON jinxed.task_attempts TO jinxed_definer;
GRANT INSERT ON jinxed.contexts, jinxed.context_permissions TO jinxed_definer;
CREATE POLICY contexts_definer_attempt_insert ON jinxed.contexts FOR INSERT TO jinxed_definer
  WITH CHECK (jinxed.project_in_scope(organization_id, project_id) AND created_by = jinxed.current_principal_id()
              AND attempt_id IS NOT NULL AND session_id = attempt_id);
CREATE POLICY context_permissions_definer_attempt_insert ON jinxed.context_permissions FOR INSERT TO jinxed_definer
  WITH CHECK (jinxed.project_in_scope(organization_id, project_id) AND principal_id = jinxed.current_principal_id()
              AND granted_by = jinxed.current_principal_id() AND revoked_at IS NULL);
CREATE POLICY artifact_grants_definer_attempt_insert ON jinxed.artifact_grants FOR INSERT TO jinxed_definer
  WITH CHECK (jinxed.project_in_scope(organization_id, project_id) AND principal_id = jinxed.current_principal_id()
              AND granted_by = jinxed.current_principal_id() AND access = 'write' AND session_id IS NOT NULL
              AND session_id::text = current_setting('jinxed.session_id', true));
GRANT SELECT ON jinxed.artifacts TO jinxed_definer;
CREATE POLICY artifacts_definer_read ON jinxed.artifacts FOR SELECT TO jinxed_definer
  USING (jinxed.project_in_scope(organization_id, project_id));

GRANT CREATE ON SCHEMA jinxed TO jinxed_definer;
SET ROLE jinxed_owner;
SET search_path = jinxed;

-- ---------------------------------------------------------------------------------------------------------------
-- Session / binding checks (definer: they read the registry, which the runtime role cannot).

-- The worker id of the caller when the transaction carries a VALID session of an ACTIVE (or, for existing leases,
-- DRAINING) worker of p_org whose enrollment for p_project is ACTIVE; NULL otherwise.
CREATE FUNCTION jinxed.caller_worker_id(p_org uuid, p_project uuid, p_new_lease boolean) RETURNS uuid
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = jinxed, pg_temp AS $$
    SELECT w.id FROM jinxed.worker_sessions s
      JOIN jinxed.workers w ON w.organization_id = s.organization_id AND w.id = s.worker_id
      JOIN jinxed.worker_project_enrollments e
        ON e.organization_id = w.organization_id AND e.worker_id = w.id AND e.project_id = p_project
    WHERE s.id = jinxed.current_worker_session_id() AND s.revoked_at IS NULL AND s.expires_at > now()
      AND w.principal_id = jinxed.current_principal_id() AND w.organization_id = p_org
      AND (w.status = 'ACTIVE' OR (NOT p_new_lease AND w.status = 'DRAINING'))
      AND e.organization_id = p_org AND e.status = 'ACTIVE'
    LIMIT 1
  $$;

-- True if the caller is a registered worker principal (any status). Such principals get runtime-bound data access.
CREATE FUNCTION jinxed.caller_is_registered_worker() RETURNS boolean
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = jinxed, pg_temp AS $$
    SELECT EXISTS (SELECT 1 FROM jinxed.workers w WHERE w.principal_id = jinxed.current_principal_id())
  $$;

RESET ROLE;

-- "Is a worker" now means: a registered, not revoked worker principal (0011 accepted any agent/service user). The
-- system and worker-gateway principals are never workers.
CREATE OR REPLACE FUNCTION jinxed.caller_is_worker() RETURNS boolean
  LANGUAGE sql STABLE SET search_path = jinxed, pg_temp AS $$
    SELECT COALESCE((SELECT w.status <> 'REVOKED' FROM jinxed.workers w
                     WHERE w.principal_id = jinxed.current_principal_id()), false)
  $$;
CREATE POLICY workers_self_read ON jinxed.workers FOR SELECT TO jinxed_app
  USING (principal_id = jinxed.current_principal_id());

-- Lease checks (replace 0012): a worker-held attempt is only usable with a valid session of THAT worker and an
-- active enrollment for the project. Attempts acquired by the system principal carry no worker.
CREATE OR REPLACE FUNCTION jinxed.caller_attempt_valid(p_org uuid, p_project uuid, p_task uuid, p_attempt uuid)
  RETURNS boolean
  LANGUAGE sql STABLE SET search_path = jinxed, pg_temp AS $$
    SELECT COALESCE((
      SELECT true FROM jinxed.task_attempts a JOIN jinxed.tasks t
        ON t.organization_id = a.organization_id AND t.project_id = a.project_id AND t.id = a.task_id
      WHERE a.organization_id = p_org AND a.project_id = p_project AND a.task_id = p_task AND a.id = p_attempt
        AND a.status = 'ACTIVE' AND a.holder_id = jinxed.current_principal_id()
        AND a.fencing_token = t.lease_epoch AND a.lease_expires_at > now()
        AND (a.worker_id IS NULL OR a.worker_id = jinxed.caller_worker_id(p_org, p_project, false))), false)
  $$;
CREATE OR REPLACE FUNCTION jinxed.caller_holds_lease(p_org uuid, p_project uuid, p_task uuid) RETURNS boolean
  LANGUAGE sql STABLE SET search_path = jinxed, pg_temp AS $$
    SELECT COALESCE((
      SELECT true FROM jinxed.task_attempts a JOIN jinxed.tasks t
        ON t.organization_id = a.organization_id AND t.project_id = a.project_id AND t.id = a.task_id
      WHERE a.organization_id = p_org AND a.project_id = p_project AND a.task_id = p_task
        AND a.status = 'ACTIVE' AND a.holder_id = jinxed.current_principal_id()
        AND a.fencing_token = t.lease_epoch AND a.lease_expires_at > now()
        AND (a.worker_id IS NULL OR a.worker_id = jinxed.caller_worker_id(p_org, p_project, false))), false)
  $$;

GRANT CREATE ON SCHEMA jinxed TO jinxed_definer;
SET ROLE jinxed_owner;
SET search_path = jinxed;

-- The transaction's session namespace is the caller's CURRENT valid attempt and its zone (runtime binding for workers;
-- ADR-0018 #5). Non-workers are not restricted by this check (humans keep their documented caller-declared sessions).
CREATE FUNCTION jinxed.worker_session_binding_ok(p_org uuid, p_project uuid) RETURNS boolean
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = jinxed, pg_temp AS $$
    SELECT CASE WHEN NOT jinxed.caller_is_registered_worker() THEN true
      ELSE COALESCE((
        SELECT true FROM jinxed.task_attempts a JOIN jinxed.tasks t
          ON t.organization_id = a.organization_id AND t.project_id = a.project_id AND t.id = a.task_id
        WHERE a.organization_id = p_org AND a.project_id = p_project
          AND a.id::text = current_setting('jinxed.session_id', true)
          AND a.zone = current_setting('jinxed.zone', true)
          AND a.status = 'ACTIVE' AND a.holder_id = jinxed.current_principal_id()
          AND a.fencing_token = t.lease_epoch AND a.lease_expires_at > now()
          AND t.state IN ('ASSIGNED', 'RUNNING')
          AND a.worker_id = jinxed.caller_worker_id(p_org, p_project, false)), false) END
  $$;

-- Opposite-zone contamination check for a principal on a verification subject (task id of the executed task).
CREATE FUNCTION jinxed.principal_zone_conflict(p_org uuid, p_project uuid, p_principal uuid, p_subject uuid,
                                               p_zone text) RETURNS boolean
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = jinxed, pg_temp AS $$
    SELECT CASE WHEN p_zone NOT IN ('A_EXECUTION', 'B_BLIND') THEN false ELSE
      EXISTS (
        -- attempts of the principal on the same subject in the opposite zone (any status: once seen, always seen)
        SELECT 1 FROM jinxed.task_attempts a JOIN jinxed.tasks t
          ON t.organization_id = a.organization_id AND t.project_id = a.project_id AND t.id = a.task_id
        WHERE a.organization_id = p_org AND a.project_id = p_project AND a.holder_id = p_principal
          AND COALESCE(t.verification_subject_id, t.id) = p_subject
          AND a.zone = CASE p_zone WHEN 'A_EXECUTION' THEN 'B_BLIND' ELSE 'A_EXECUTION' END)
      OR EXISTS (
        -- active context permissions of the principal in the opposite zone: task-bound on the same subject, or
        -- untasked (project-wide, the human API's namespaces)
        SELECT 1 FROM jinxed.context_permissions p JOIN jinxed.contexts c
          ON c.organization_id = p.organization_id AND c.project_id = p.project_id AND c.id = p.context_id
        LEFT JOIN jinxed.tasks t ON t.organization_id = c.organization_id AND t.project_id = c.project_id
          AND t.id = c.task_id
        WHERE p.organization_id = p_org AND p.project_id = p_project AND p.principal_id = p_principal
          AND p.revoked_at IS NULL AND (p.expires_at IS NULL OR p.expires_at > now())
          AND c.zone = CASE p_zone WHEN 'A_EXECUTION' THEN 'B_BLIND' ELSE 'A_EXECUTION' END
          AND (c.task_id IS NULL OR COALESCE(t.verification_subject_id, t.id) = p_subject)) END
  $$;

-- ---------------------------------------------------------------------------------------------------------------
-- Enrollment and sessions

CREATE FUNCTION jinxed.worker_enrollment_token_create(p_org uuid, p_projects uuid[], p_tier text, p_ttl_seconds int,
                                                      p_token_hash text)
  RETURNS TABLE (o_id uuid, o_expires_at timestamptz)
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = jinxed, pg_temp AS $$
  DECLARE p uuid; tid uuid; exp timestamptz;
  BEGIN
    IF p_org IS NULL OR p_org IS DISTINCT FROM jinxed.current_org_id() THEN
      RAISE EXCEPTION 'not found' USING ERRCODE = 'JX404';
    END IF;
    IF NOT jinxed.caller_is_human() THEN
      RAISE EXCEPTION 'only human principals may issue enrollment tokens' USING ERRCODE = 'JX403';
    END IF;
    IF p_projects IS NULL OR cardinality(p_projects) < 1 OR cardinality(p_projects) > 50 THEN
      RAISE EXCEPTION 'invalid project list' USING ERRCODE = 'JX422';
    END IF;
    FOREACH p IN ARRAY p_projects LOOP
      IF NOT jinxed.project_in_scope(p_org, p) THEN
        RAISE EXCEPTION 'not found' USING ERRCODE = 'JX404';
      END IF;
      IF NOT jinxed.caller_project_roles(p_org, p) && ARRAY['project_owner', 'project_admin'] THEN
        RAISE EXCEPTION 'enrollment tokens require project_owner or project_admin' USING ERRCODE = 'JX403';
      END IF;
    END LOOP;
    IF p_tier IS NULL OR jinxed.sandbox_tier_rank(p_tier) IS NULL THEN
      RAISE EXCEPTION 'invalid sandbox tier' USING ERRCODE = 'JX422';
    END IF;
    IF p_ttl_seconds IS NULL OR p_ttl_seconds < 60 OR p_ttl_seconds > 86400 THEN
      RAISE EXCEPTION 'enrollment token ttl out of range' USING ERRCODE = 'JX422';
    END IF;
    IF p_token_hash IS NULL OR p_token_hash !~ '^[0-9a-f]{64}$' THEN
      RAISE EXCEPTION 'invalid token hash' USING ERRCODE = 'JX422';
    END IF;
    exp := now() + make_interval(secs => p_ttl_seconds);
    INSERT INTO jinxed.worker_enrollment_tokens (organization_id, token_hash, project_ids, sandbox_tier, created_by,
                                                  expires_at)
    VALUES (p_org, p_token_hash, (SELECT array_agg(DISTINCT x) FROM unnest(p_projects) x), p_tier,
            jinxed.current_principal_id(), exp)
    RETURNING id INTO tid;
    RETURN QUERY SELECT tid, exp;
  END $$;

-- Redeems a one-time enrollment token (worker gateway only). Every refusal is the same generic JX403.
CREATE FUNCTION jinxed.worker_enroll(p_token_hash text, p_name text, p_capabilities jsonb, p_session_hash text,
                                     p_session_ttl int)
  RETURNS TABLE (o_worker_id uuid, o_principal_id uuid, o_organization_id uuid, o_session_id uuid,
                 o_session_expires_at timestamptz, o_project_ids uuid[], o_sandbox_tier text)
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = jinxed, pg_temp AS $$
  DECLARE tok record; wid uuid := gen_random_uuid(); pid uuid := gen_random_uuid(); sid uuid; sexp timestamptz;
          projects uuid[];
  BEGIN
    IF NOT jinxed.caller_is_worker_gateway() THEN
      RAISE EXCEPTION 'worker gateway principal required' USING ERRCODE = '42501';
    END IF;
    IF p_name IS NULL OR p_name !~ '^[a-z0-9][a-z0-9._-]{0,62}$'
       OR p_capabilities IS NULL OR jsonb_typeof(p_capabilities) <> 'object' OR pg_column_size(p_capabilities) > 4096
       OR p_session_hash IS NULL OR p_session_hash !~ '^[0-9a-f]{64}$'
       OR p_session_ttl IS NULL OR p_session_ttl < 60 OR p_session_ttl > 86400 THEN
      RAISE EXCEPTION 'invalid enrollment request' USING ERRCODE = 'JX422';
    END IF;
    SELECT * INTO tok FROM jinxed.worker_enrollment_tokens t WHERE t.token_hash = p_token_hash FOR UPDATE;
    IF NOT FOUND OR tok.used_at IS NOT NULL OR tok.revoked_at IS NOT NULL OR tok.expires_at <= now() THEN
      RAISE EXCEPTION 'enrollment refused' USING ERRCODE = 'JX403';
    END IF;
    SELECT array_agg(p.id ORDER BY p.id) INTO projects FROM jinxed.projects p
      WHERE p.organization_id = tok.organization_id AND p.id = ANY (tok.project_ids)
        AND p.lifecycle NOT IN ('DELETING', 'DELETED');
    IF projects IS NULL THEN
      RAISE EXCEPTION 'enrollment refused' USING ERRCODE = 'JX403';
    END IF;
    INSERT INTO jinxed.users (id, external_subject, issuer, display_name, kind)
      VALUES (pid, 'worker:' || wid::text, 'jinxed:worker', 'worker ' || p_name, 'service');
    INSERT INTO jinxed.workers (id, organization_id, principal_id, name, sandbox_tier, capabilities, enrolled_by,
                                last_heartbeat_at)
      VALUES (wid, tok.organization_id, pid, p_name, tok.sandbox_tier, p_capabilities, tok.created_by, now());
    INSERT INTO jinxed.worker_project_enrollments (organization_id, project_id, worker_id, created_by)
      SELECT tok.organization_id, x, wid, tok.created_by FROM unnest(projects) x;
    sexp := now() + make_interval(secs => p_session_ttl);
    INSERT INTO jinxed.worker_sessions (organization_id, worker_id, token_hash, expires_at, last_seen_at)
      VALUES (tok.organization_id, wid, p_session_hash, sexp, now()) RETURNING id INTO sid;
    UPDATE jinxed.worker_enrollment_tokens SET used_at = now(), used_by_worker = wid WHERE id = tok.id;
    RETURN QUERY SELECT wid, pid, tok.organization_id, sid, sexp, projects, tok.sandbox_tier;
  END $$;

-- Session lookup by secret hash (worker gateway only): valid, unrevoked session of a non-revoked worker.
CREATE FUNCTION jinxed.worker_session_authenticate(p_session_hash text)
  RETURNS TABLE (o_session_id uuid, o_worker_id uuid, o_principal_id uuid, o_organization_id uuid,
                 o_worker_status text, o_session_expires_at timestamptz, o_project_ids uuid[], o_sandbox_tier text)
  LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = jinxed, pg_temp AS $$
  BEGIN
    IF NOT jinxed.caller_is_worker_gateway() THEN
      RAISE EXCEPTION 'worker gateway principal required' USING ERRCODE = '42501';
    END IF;
    IF p_session_hash IS NULL OR p_session_hash !~ '^[0-9a-f]{64}$' THEN
      RETURN;
    END IF;
    RETURN QUERY
      SELECT s.id, w.id, w.principal_id, w.organization_id, w.status, s.expires_at,
             COALESCE((SELECT array_agg(e.project_id ORDER BY e.project_id) FROM jinxed.worker_project_enrollments e
                       WHERE e.organization_id = w.organization_id AND e.worker_id = w.id AND e.status = 'ACTIVE'),
                      '{}'::uuid[]),
             w.sandbox_tier
      FROM jinxed.worker_sessions s JOIN jinxed.workers w ON w.organization_id = s.organization_id AND w.id = s.worker_id
      WHERE s.token_hash = p_session_hash AND s.revoked_at IS NULL AND s.expires_at > now()
        AND w.status <> 'REVOKED';
  END $$;

-- The authenticated worker rotates its own session secret (old session revoked in the same transaction).
CREATE FUNCTION jinxed.worker_session_rotate(p_new_hash text, p_ttl int)
  RETURNS TABLE (o_session_id uuid, o_expires_at timestamptz)
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = jinxed, pg_temp AS $$
  DECLARE s record; sid uuid; sexp timestamptz;
  BEGIN
    SELECT x.id, x.organization_id, x.worker_id INTO s FROM jinxed.worker_sessions x
      JOIN jinxed.workers w ON w.organization_id = x.organization_id AND w.id = x.worker_id
      WHERE x.id = jinxed.current_worker_session_id() AND x.revoked_at IS NULL AND x.expires_at > now()
        AND w.principal_id = jinxed.current_principal_id() AND w.status <> 'REVOKED'
      FOR UPDATE OF x;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'valid worker session required' USING ERRCODE = '42501';
    END IF;
    IF p_new_hash IS NULL OR p_new_hash !~ '^[0-9a-f]{64}$' OR p_ttl IS NULL OR p_ttl < 60 OR p_ttl > 86400 THEN
      RAISE EXCEPTION 'invalid session request' USING ERRCODE = 'JX422';
    END IF;
    sexp := now() + make_interval(secs => p_ttl);
    INSERT INTO jinxed.worker_sessions (organization_id, worker_id, token_hash, expires_at, last_seen_at)
      VALUES (s.organization_id, s.worker_id, p_new_hash, sexp, now()) RETURNING id INTO sid;
    UPDATE jinxed.worker_sessions SET revoked_at = now() WHERE id = s.id;
    RETURN QUERY SELECT sid, sexp;
  END $$;

-- Liveness of the authenticated worker; returns its status (ACTIVE / DRAINING) so it learns about drain requests.
CREATE FUNCTION jinxed.worker_heartbeat() RETURNS text
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = jinxed, pg_temp AS $$
  DECLARE st text; wid uuid;
  BEGIN
    SELECT w.status, w.id INTO st, wid FROM jinxed.worker_sessions x
      JOIN jinxed.workers w ON w.organization_id = x.organization_id AND w.id = x.worker_id
      WHERE x.id = jinxed.current_worker_session_id() AND x.revoked_at IS NULL AND x.expires_at > now()
        AND w.principal_id = jinxed.current_principal_id() AND w.status <> 'REVOKED';
    IF NOT FOUND THEN
      RAISE EXCEPTION 'valid worker session required' USING ERRCODE = '42501';
    END IF;
    UPDATE jinxed.workers SET last_heartbeat_at = now() WHERE id = wid;
    UPDATE jinxed.worker_sessions SET last_seen_at = now() WHERE id = jinxed.current_worker_session_id();
    RETURN st;
  END $$;

-- Ends the leases of a worker's ACTIVE attempts (optionally only in one project) immediately; the scheduler tick then
-- recovers the tasks (RECOVERING -> QUEUED, LEASE_LOST). Used by revocation; never callable directly.
CREATE FUNCTION jinxed.worker_expire_leases(p_org uuid, p_worker uuid, p_project uuid) RETURNS int
  LANGUAGE plpgsql VOLATILE SET search_path = jinxed, pg_temp AS $$
  DECLARE n int;
  BEGIN
    -- Only unfenced leases (a fenced ACTIVE attempt is already orphaned; the tick ends it LOST). RLS limits this to
    -- the projects in the caller's scope; the revoked session already makes every other lease unusable.
    UPDATE jinxed.task_attempts a SET lease_expires_at = now(), version = a.version + 1
      FROM jinxed.tasks t
      WHERE t.organization_id = a.organization_id AND t.project_id = a.project_id AND t.id = a.task_id
        AND a.fencing_token = t.lease_epoch
        AND a.organization_id = p_org AND a.worker_id = p_worker AND a.status = 'ACTIVE'
        AND (p_project IS NULL OR a.project_id = p_project) AND a.lease_expires_at > now();
    GET DIAGNOSTICS n = ROW_COUNT;
    RETURN n;
  END $$;

-- Drain / undrain / revoke. Revoke and undrain: org owner/admin. Drain: org owner/admin or the worker itself.
CREATE FUNCTION jinxed.worker_set_status(p_org uuid, p_worker uuid, p_status text, p_expected_version int)
  RETURNS int
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = jinxed, pg_temp AS $$
  DECLARE w record; admin boolean;
  BEGIN
    IF p_org IS NULL OR p_org IS DISTINCT FROM jinxed.current_org_id() THEN
      RAISE EXCEPTION 'not found' USING ERRCODE = 'JX404';
    END IF;
    SELECT * INTO w FROM jinxed.workers x WHERE x.organization_id = p_org AND x.id = p_worker FOR UPDATE;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'not found' USING ERRCODE = 'JX404';
    END IF;
    admin := jinxed.caller_is_human() AND jinxed.caller_org_roles(p_org) && ARRAY['org_owner', 'org_admin'];
    IF NOT (admin OR (p_status = 'DRAINING' AND w.principal_id = jinxed.current_principal_id()
                      AND jinxed.current_worker_session_id() IS NOT NULL)) THEN
      RAISE EXCEPTION 'changing a worker requires org_owner or org_admin' USING ERRCODE = 'JX403';
    END IF;
    IF p_expected_version IS NOT NULL AND w.version <> p_expected_version THEN
      RAISE EXCEPTION 'stale worker version' USING ERRCODE = 'JX409';
    END IF;
    IF w.status = 'REVOKED' OR p_status NOT IN ('ACTIVE', 'DRAINING', 'REVOKED') THEN
      RAISE EXCEPTION 'worker status change not allowed' USING ERRCODE = 'JX409';
    END IF;
    UPDATE jinxed.workers SET status = p_status, version = version + 1, updated_at = now() WHERE id = w.id;
    IF p_status = 'REVOKED' THEN
      UPDATE jinxed.worker_sessions SET revoked_at = now() WHERE worker_id = w.id AND revoked_at IS NULL;
      UPDATE jinxed.worker_project_enrollments
        SET status = 'REVOKED', revoked_at = now(), revoked_by = jinxed.current_principal_id()
        WHERE worker_id = w.id AND status = 'ACTIVE';
      PERFORM jinxed.worker_expire_leases(p_org, w.id, NULL);
    END IF;
    RETURN w.version + 1;
  END $$;

-- A project owner/admin removes a worker from ONE project (its leases there end immediately).
CREATE FUNCTION jinxed.worker_enrollment_revoke(p_org uuid, p_project uuid, p_worker uuid) RETURNS boolean
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = jinxed, pg_temp AS $$
  DECLARE n int;
  BEGIN
    IF NOT jinxed.project_in_scope(p_org, p_project) THEN
      RAISE EXCEPTION 'not found' USING ERRCODE = 'JX404';
    END IF;
    IF NOT (jinxed.caller_is_human()
            AND jinxed.caller_project_roles(p_org, p_project) && ARRAY['project_owner', 'project_admin']) THEN
      RAISE EXCEPTION 'revoking an enrollment requires project_owner or project_admin' USING ERRCODE = 'JX403';
    END IF;
    UPDATE jinxed.worker_project_enrollments
      SET status = 'REVOKED', revoked_at = now(), revoked_by = jinxed.current_principal_id()
      WHERE organization_id = p_org AND project_id = p_project AND worker_id = p_worker AND status = 'ACTIVE';
    GET DIAGNOSTICS n = ROW_COUNT;
    IF n = 0 THEN
      RAISE EXCEPTION 'not found' USING ERRCODE = 'JX404';
    END IF;
    PERFORM jinxed.worker_expire_leases(p_org, p_worker, p_project);
    RETURN true;
  END $$;

-- ---------------------------------------------------------------------------------------------------------------
-- Worker data access bound to the attempt (artifacts + context memory)

-- Registers an output artifact of the CURRENT attempt; the write grant is bound to the attempt session.
CREATE FUNCTION jinxed.artifact_register_attempt(p_org uuid, p_project uuid, p_id uuid, p_name text,
                                                 p_classification text, p_task uuid, p_attempt uuid)
  RETURNS void
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = jinxed, pg_temp AS $$
  BEGIN
    IF NOT jinxed.project_in_scope(p_org, p_project) THEN
      RAISE EXCEPTION 'not found' USING ERRCODE = 'JX404';
    END IF;
    IF NOT jinxed.caller_attempt_valid(p_org, p_project, p_task, p_attempt)
       OR current_setting('jinxed.session_id', true) IS DISTINCT FROM p_attempt::text
       OR NOT jinxed.worker_session_binding_ok(p_org, p_project) THEN
      RAISE EXCEPTION 'artifact output requires the current lease of this attempt' USING ERRCODE = 'JX409';
    END IF;
    INSERT INTO jinxed.artifacts (id, organization_id, project_id, name, classification, created_by)
      VALUES (p_id, p_org, p_project, p_name, p_classification, jinxed.current_principal_id());
    INSERT INTO jinxed.artifact_grants (organization_id, project_id, artifact_id, principal_id, session_id, access,
                                        granted_by)
      VALUES (p_org, p_project, p_id, jinxed.current_principal_id(), p_attempt, 'write',
              jinxed.current_principal_id());
  END $$;

-- Opens (or returns) the attempt's context namespace: session = attempt id, zone = attempt zone, task subject bound.
CREATE FUNCTION jinxed.attempt_context_open(p_org uuid, p_project uuid, p_task uuid, p_attempt uuid, p_name text)
  RETURNS uuid
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = jinxed, pg_temp AS $$
  DECLARE a record; cid uuid;
  BEGIN
    IF NOT jinxed.project_in_scope(p_org, p_project) THEN
      RAISE EXCEPTION 'not found' USING ERRCODE = 'JX404';
    END IF;
    IF NOT jinxed.caller_attempt_valid(p_org, p_project, p_task, p_attempt)
       OR NOT jinxed.worker_session_binding_ok(p_org, p_project) THEN
      RAISE EXCEPTION 'context access requires the current lease of this attempt' USING ERRCODE = 'JX409';
    END IF;
    SELECT x.zone, x.worker_id INTO a FROM jinxed.task_attempts x
      WHERE x.organization_id = p_org AND x.project_id = p_project AND x.id = p_attempt;
    IF a.worker_id IS NULL OR current_setting('jinxed.session_id', true) IS DISTINCT FROM p_attempt::text
       OR current_setting('jinxed.zone', true) IS DISTINCT FROM a.zone THEN
      RAISE EXCEPTION 'context session and zone are bound to the attempt' USING ERRCODE = 'JX409';
    END IF;
    IF p_name IS NULL OR p_name !~ '^[a-z0-9][a-z0-9-]{1,62}$' THEN
      RAISE EXCEPTION 'invalid context name' USING ERRCODE = 'JX422';
    END IF;
    SELECT c.id INTO cid FROM jinxed.contexts c
      WHERE c.organization_id = p_org AND c.project_id = p_project AND c.attempt_id = p_attempt AND c.name = p_name;
    IF cid IS NULL THEN
      INSERT INTO jinxed.contexts (organization_id, project_id, agent_instance_id, session_id, zone, name, created_by,
                                   task_id, attempt_id)
        VALUES (p_org, p_project, 'worker:' || a.worker_id::text, p_attempt, a.zone, p_name,
                jinxed.current_principal_id(), p_task, p_attempt)
        RETURNING id INTO cid;
      INSERT INTO jinxed.context_permissions (organization_id, project_id, context_id, principal_id, access,
                                              granted_by)
        VALUES (p_org, p_project, cid, jinxed.current_principal_id(), 'read_write', jinxed.current_principal_id());
    END IF;
    RETURN cid;
  END $$;

RESET ROLE;

-- ---------------------------------------------------------------------------------------------------------------
-- Lease claim (replaces 0013): worker binding, attempt limit, sandbox tier, per-subject zone exclusivity.
CREATE OR REPLACE FUNCTION jinxed.lease_acquire(p_org uuid, p_project uuid, p_task uuid, p_ttl_seconds int)
  RETURNS TABLE (o_task_id uuid, o_attempt_id uuid, o_attempt_no int, o_fencing_token bigint,
                 o_expires_at timestamptz, o_granted_actions text[])
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = jinxed, pg_temp AS $$
  DECLARE root record; n int; cand uuid; t record; a record; engaged boolean; wtier text; wid uuid; sys boolean;
  BEGIN
    IF NOT jinxed.project_in_scope(p_org, p_project) THEN
      RAISE EXCEPTION 'not found' USING ERRCODE = 'JX404';
    END IF;
    sys := jinxed.caller_is_system();
    IF NOT sys THEN
      -- G05 obligation 1: only an authenticated session of a registered, ACTIVE worker enrolled for this project.
      wid := jinxed.caller_worker_id(p_org, p_project, true);
      IF wid IS NULL THEN
        RAISE EXCEPTION 'lease acquisition requires an enrolled worker session or the system principal'
          USING ERRCODE = '42501';
      END IF;
      SELECT x.sandbox_tier INTO wtier FROM jinxed.workers x WHERE x.id = wid;
    END IF;
    IF p_ttl_seconds IS NULL OR p_ttl_seconds < 1 OR p_ttl_seconds > 3600 THEN
      RAISE EXCEPTION 'lease ttl out of range' USING ERRCODE = '22023';
    END IF;
    PERFORM pg_advisory_xact_lock(hashtextextended('leases:' || p_project::text, 0));
    SELECT b.max_parallel INTO root FROM jinxed.budgets b
      WHERE b.organization_id = p_org AND b.project_id = p_project AND b.parent_budget_id IS NULL;
    IF NOT FOUND THEN RETURN; END IF;
    IF NOT EXISTS (SELECT 1 FROM jinxed.projects p
                   WHERE p.organization_id = p_org AND p.id = p_project AND p.lifecycle = 'ACTIVE') THEN
      RETURN;
    END IF;
    SELECT k.engaged INTO engaged FROM jinxed.project_kill_switch k
      WHERE k.organization_id = p_org AND k.project_id = p_project ORDER BY k.revision DESC LIMIT 1;
    IF engaged IS TRUE THEN RETURN; END IF;
    SELECT count(*) INTO n FROM jinxed.task_attempts x JOIN jinxed.tasks y
        ON y.organization_id = x.organization_id AND y.project_id = x.project_id AND y.id = x.task_id
      WHERE x.organization_id = p_org AND x.project_id = p_project AND x.status = 'ACTIVE'
        AND y.state IN ('ASSIGNED', 'RUNNING');
    IF n >= root.max_parallel THEN RETURN; END IF;
    SELECT x.id INTO cand FROM jinxed.tasks x JOIN jinxed.budgets b
        ON b.organization_id = x.organization_id AND b.project_id = x.project_id AND b.id = x.budget_id
      WHERE x.organization_id = p_org AND x.project_id = p_project AND x.state = 'QUEUED'
        AND x.next_eligible_at <= now() AND x.deadline_at > now() AND (p_task IS NULL OR x.id = p_task)
        -- G05 obligation 3: never more than max_retries + 1 attempts, whoever re-queued the task
        AND x.attempt_count <= x.max_retries
        AND b.status = 'OPEN' AND b.limit_tokens - b.reserved_tokens - b.consumed_tokens > 0
        AND (b.limit_cost_micros = 0 OR b.limit_cost_micros - b.reserved_cost_micros - b.consumed_cost_micros > 0)
        AND NOT EXISTS (SELECT 1 FROM jinxed.task_attempts z
                        WHERE z.organization_id = x.organization_id AND z.project_id = x.project_id
                          AND z.task_id = x.id AND z.status = 'ACTIVE')
        AND (sys OR jinxed.sandbox_tier_rank(wtier) >= jinxed.sandbox_tier_rank(x.min_sandbox_tier))
        -- G05 obligation 4: a principal that saw the opposite zone of this subject can never take it
        AND NOT jinxed.principal_zone_conflict(p_org, p_project, jinxed.current_principal_id(),
                                               COALESCE(x.verification_subject_id, x.id), x.zone)
      ORDER BY x.priority DESC, x.created_at, x.id LIMIT 1 FOR UPDATE OF x SKIP LOCKED;
    IF cand IS NULL THEN RETURN; END IF;
    UPDATE jinxed.tasks SET state = 'ASSIGNED', transition_reason = 'LEASE_ACQUIRED', lease_epoch = lease_epoch + 1,
                            attempt_count = attempt_count + 1, version = version + 1
      WHERE organization_id = p_org AND project_id = p_project AND id = cand
      RETURNING id, lease_epoch, attempt_count, requested_capabilities, zone INTO t;
    INSERT INTO jinxed.task_attempts (organization_id, project_id, task_id, attempt_no, holder_id, fencing_token,
                                      granted_actions, lease_expires_at, worker_id, worker_session_id, zone)
    VALUES (p_org, p_project, t.id, t.attempt_count, jinxed.current_principal_id(), t.lease_epoch,
            t.requested_capabilities, now() + make_interval(secs => p_ttl_seconds),
            CASE WHEN sys THEN NULL ELSE wid END,
            CASE WHEN sys THEN NULL ELSE jinxed.current_worker_session_id() END, t.zone)
    RETURNING id, lease_expires_at INTO a;
    RETURN QUERY SELECT t.id, a.id, t.attempt_count, t.lease_epoch, a.lease_expires_at, t.requested_capabilities;
  END $$;

-- Zone guard (replaces 0010): A/B exclusivity per verification subject for task-bound contexts, per project for
-- untasked contexts; attempts of the grantee on the same subject count as well.
CREATE OR REPLACE FUNCTION jinxed.context_permission_zone_guard() RETURNS trigger
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = jinxed, pg_temp AS $$
  DECLARE c record; subject uuid; opposite text;
  BEGIN
    SELECT x.zone, x.task_id INTO c FROM jinxed.contexts x
      WHERE x.organization_id = NEW.organization_id AND x.project_id = NEW.project_id AND x.id = NEW.context_id;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'not found' USING ERRCODE = 'JX404';
    END IF;
    opposite := CASE c.zone WHEN 'A_EXECUTION' THEN 'B_BLIND' WHEN 'B_BLIND' THEN 'A_EXECUTION' END;
    IF opposite IS NULL THEN
      RETURN NEW;
    END IF;
    PERFORM pg_advisory_xact_lock(hashtextextended(
      'ctxzone:' || NEW.organization_id::text || ':' || NEW.project_id::text || ':' || NEW.principal_id::text, 0));
    IF c.task_id IS NULL THEN
      -- untasked namespace (human API): any opposite-zone permission in the project conflicts (0010 behaviour)
      IF EXISTS (
        SELECT 1 FROM jinxed.context_permissions p JOIN jinxed.contexts x
          ON x.organization_id = p.organization_id AND x.project_id = p.project_id AND x.id = p.context_id
        WHERE p.organization_id = NEW.organization_id AND p.project_id = NEW.project_id
          AND p.principal_id = NEW.principal_id AND p.revoked_at IS NULL
          AND (p.expires_at IS NULL OR p.expires_at > now()) AND x.zone = opposite) THEN
        RAISE EXCEPTION 'principal already holds a permission in zone % of this project', opposite
          USING ERRCODE = 'JX409';
      END IF;
      RETURN NEW;
    END IF;
    SELECT COALESCE(t.verification_subject_id, t.id) INTO subject FROM jinxed.tasks t
      WHERE t.organization_id = NEW.organization_id AND t.project_id = NEW.project_id AND t.id = c.task_id;
    IF jinxed.principal_zone_conflict(NEW.organization_id, NEW.project_id, NEW.principal_id, subject, c.zone) THEN
      RAISE EXCEPTION 'principal already holds zone % of this verification subject', opposite
        USING ERRCODE = 'JX409';
    END IF;
    RETURN NEW;
  END $$;

-- Runtime binding for worker principals (RESTRICTIVE: combined with AND on top of the 0009 grant/permission rules).
CREATE POLICY memory_entries_worker_binding ON jinxed.memory_entries AS RESTRICTIVE FOR ALL TO jinxed_app
  USING (jinxed.worker_session_binding_ok(organization_id, project_id))
  WITH CHECK (jinxed.worker_session_binding_ok(organization_id, project_id));
CREATE POLICY contexts_worker_binding ON jinxed.contexts AS RESTRICTIVE FOR SELECT TO jinxed_app
  USING (jinxed.worker_session_binding_ok(organization_id, project_id));
CREATE POLICY artifacts_worker_binding ON jinxed.artifacts AS RESTRICTIVE FOR SELECT TO jinxed_app
  USING (jinxed.worker_session_binding_ok(organization_id, project_id));
CREATE POLICY artifact_versions_worker_binding ON jinxed.artifact_versions AS RESTRICTIVE FOR ALL TO jinxed_app
  USING (jinxed.worker_session_binding_ok(organization_id, project_id))
  WITH CHECK (jinxed.worker_session_binding_ok(organization_id, project_id));
-- Workers write output versions of artifacts registered by their current attempt (grant bound to the session).
CREATE POLICY artifact_versions_insert_attempt ON jinxed.artifact_versions FOR INSERT TO jinxed_app
  WITH CHECK (jinxed.project_in_scope(organization_id, project_id) AND created_by = jinxed.current_principal_id()
              AND jinxed.caller_is_registered_worker()
              AND jinxed.artifact_access(organization_id, project_id, artifact_id, true)
              AND jinxed.worker_session_binding_ok(organization_id, project_id));

-- Due work also includes QUEUED tasks whose attempt counter is exhausted (failed by the tick).
CREATE OR REPLACE FUNCTION jinxed.scheduler_due_projects(p_limit int)
  RETURNS TABLE (o_organization_id uuid, o_project_id uuid)
  LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = jinxed, pg_temp AS $$
  BEGIN
    IF NOT jinxed.caller_is_system() THEN
      RAISE EXCEPTION 'system principal required' USING ERRCODE = 'JX403';
    END IF;
    RETURN QUERY
      SELECT d.org, d.proj FROM (
        SELECT o.organization_id AS org, o.project_id AS proj FROM jinxed.outbox o
          WHERE o.status = 'PENDING' AND o.next_attempt_at <= now()
        UNION
        SELECT t.organization_id, t.project_id FROM jinxed.tasks t
          WHERE t.state IN ('READY', 'RECOVERING')
             OR (t.state NOT IN ('COMPLETED', 'CANCELLED', 'FAILED', 'TIMED_OUT') AND t.deadline_at <= now())
             OR (t.state IN ('VERIFYING', 'ACCEPTED') AND NOT EXISTS (
                   SELECT 1 FROM jinxed.tasks c
                   WHERE c.organization_id = t.organization_id AND c.project_id = t.project_id
                     AND c.parent_task_id = t.id AND c.required
                     AND c.state <> ALL (CASE WHEN t.state = 'VERIFYING' THEN ARRAY['ACCEPTED', 'COMPLETED']
                                              ELSE ARRAY['COMPLETED'] END)))
             OR (t.state = 'QUEUED' AND t.attempt_count > t.max_retries)
             OR (t.state = 'QUEUED' AND EXISTS (
                   SELECT 1 FROM jinxed.budgets b
                   WHERE b.organization_id = t.organization_id AND b.project_id = t.project_id AND b.id = t.budget_id
                     AND (b.status <> 'OPEN' OR b.limit_tokens - b.reserved_tokens - b.consumed_tokens <= 0
                          OR (b.limit_cost_micros > 0
                              AND b.limit_cost_micros - b.reserved_cost_micros - b.consumed_cost_micros <= 0))))
        UNION
        SELECT a.organization_id, a.project_id FROM jinxed.task_attempts a JOIN jinxed.tasks t
            ON t.organization_id = a.organization_id AND t.project_id = a.project_id AND t.id = a.task_id
          WHERE a.status = 'ACTIVE'
            AND (a.lease_expires_at <= now() OR t.state NOT IN ('ASSIGNED', 'RUNNING')
                 OR a.fencing_token <> t.lease_epoch)
        UNION
        SELECT m.organization_id, m.project_id FROM jinxed.agent_messages m
          WHERE m.delivery_status IN ('QUEUED', 'DELIVERED', 'NATIVE_ACCEPTED') AND m.expires_at <= now()
      ) d
      ORDER BY 1, 2
      LIMIT GREATEST(1, LEAST(p_limit, 1000));
  END $$;

-- ---------------------------------------------------------------------------------------------------------------
-- Ownership and EXECUTE rights
ALTER FUNCTION jinxed.caller_worker_id(uuid, uuid, boolean) OWNER TO jinxed_definer;
ALTER FUNCTION jinxed.caller_is_registered_worker() OWNER TO jinxed_definer;
ALTER FUNCTION jinxed.caller_registered_worker_id() OWNER TO jinxed_definer;
ALTER FUNCTION jinxed.worker_session_binding_ok(uuid, uuid) OWNER TO jinxed_definer;
ALTER FUNCTION jinxed.principal_zone_conflict(uuid, uuid, uuid, uuid, text) OWNER TO jinxed_definer;
ALTER FUNCTION jinxed.worker_enrollment_token_create(uuid, uuid[], text, int, text) OWNER TO jinxed_definer;
ALTER FUNCTION jinxed.worker_enroll(text, text, jsonb, text, int) OWNER TO jinxed_definer;
ALTER FUNCTION jinxed.worker_session_authenticate(text) OWNER TO jinxed_definer;
ALTER FUNCTION jinxed.worker_session_rotate(text, int) OWNER TO jinxed_definer;
ALTER FUNCTION jinxed.worker_heartbeat() OWNER TO jinxed_definer;
ALTER FUNCTION jinxed.worker_expire_leases(uuid, uuid, uuid) OWNER TO jinxed_definer;
ALTER FUNCTION jinxed.worker_set_status(uuid, uuid, text, int) OWNER TO jinxed_definer;
ALTER FUNCTION jinxed.worker_enrollment_revoke(uuid, uuid, uuid) OWNER TO jinxed_definer;
ALTER FUNCTION jinxed.artifact_register_attempt(uuid, uuid, uuid, text, text, uuid, uuid) OWNER TO jinxed_definer;
ALTER FUNCTION jinxed.attempt_context_open(uuid, uuid, uuid, uuid, text) OWNER TO jinxed_definer;
REVOKE CREATE ON SCHEMA jinxed FROM jinxed_definer;

REVOKE EXECUTE ON FUNCTION jinxed.caller_registered_worker_id() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION jinxed.caller_registered_worker_id() TO jinxed_app, jinxed_definer;
REVOKE EXECUTE ON FUNCTION jinxed.worker_gateway_principal_id(), jinxed.caller_is_worker_gateway(),
  jinxed.current_worker_session_id(), jinxed.sandbox_tier_rank(text), jinxed.caller_worker_id(uuid, uuid, boolean),
  jinxed.caller_is_registered_worker(), jinxed.worker_session_binding_ok(uuid, uuid),
  jinxed.principal_zone_conflict(uuid, uuid, uuid, uuid, text),
  jinxed.worker_enrollment_token_create(uuid, uuid[], text, int, text),
  jinxed.worker_enroll(text, text, jsonb, text, int), jinxed.worker_session_authenticate(text),
  jinxed.worker_session_rotate(text, int), jinxed.worker_heartbeat(), jinxed.worker_expire_leases(uuid, uuid, uuid),
  jinxed.worker_set_status(uuid, uuid, text, int), jinxed.worker_enrollment_revoke(uuid, uuid, uuid),
  jinxed.artifact_register_attempt(uuid, uuid, uuid, text, text, uuid, uuid),
  jinxed.attempt_context_open(uuid, uuid, uuid, uuid, text) FROM PUBLIC;
-- helpers used inside definer functions / RLS
GRANT EXECUTE ON FUNCTION jinxed.worker_gateway_principal_id(), jinxed.caller_is_worker_gateway(),
  jinxed.current_worker_session_id(), jinxed.sandbox_tier_rank(text), jinxed.caller_worker_id(uuid, uuid, boolean),
  jinxed.caller_is_registered_worker(), jinxed.worker_session_binding_ok(uuid, uuid),
  jinxed.principal_zone_conflict(uuid, uuid, uuid, uuid, text) TO jinxed_definer;
GRANT EXECUTE ON FUNCTION jinxed.worker_expire_leases(uuid, uuid, uuid) TO jinxed_definer;
-- runtime role: RLS helpers (invoker policies call them) and the definer entry points (each re-checks its caller)
GRANT EXECUTE ON FUNCTION jinxed.caller_worker_id(uuid, uuid, boolean), jinxed.caller_is_registered_worker(),
  jinxed.worker_session_binding_ok(uuid, uuid),
  jinxed.worker_enrollment_token_create(uuid, uuid[], text, int, text),
  jinxed.worker_enroll(text, text, jsonb, text, int), jinxed.worker_session_authenticate(text),
  jinxed.worker_session_rotate(text, int), jinxed.worker_heartbeat(),
  jinxed.worker_set_status(uuid, uuid, text, int), jinxed.worker_enrollment_revoke(uuid, uuid, uuid),
  jinxed.artifact_register_attempt(uuid, uuid, uuid, text, text, uuid, uuid),
  jinxed.attempt_context_open(uuid, uuid, uuid, uuid, text) TO jinxed_app;
