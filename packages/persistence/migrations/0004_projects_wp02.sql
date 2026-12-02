-- 0004 (WP-02): teams, project lifecycle/audit hooks, orchestration profiles, agent assignments, project event
-- feed (SSE outbox-lite), idempotency keys, membership lifecycle and explicit authorized role changes.
-- Spec refs: §5.1, §5.2, §8.1, §14, §15; ADR-0003, ADR-0014 (membership changes), ADR-0015 (org project directory).
--
-- Design notes
-- * Every project-scoped table: organization_id + project_id NOT NULL, composite FK to projects, ENABLE + FORCE RLS,
--   per-command policies using jinxed.project_in_scope(...). Append-only tables grant SELECT, INSERT only.
-- * Rights re-checks inside the DB use caller_* helpers that read the caller's OWN active memberships
--   (visible to the runtime role through the existing "own rows" SELECT policies; no privilege elevation).
-- * The few operations the runtime role must not be able to do with plain DML (resolve a login subject, change or
--   revoke membership roles, list org project metadata) are SECURITY DEFINER functions owned by the NOLOGIN role
--   jinxed_definer. Each function re-checks the caller's rights from current_principal_id()/scope itself.

-- ---------------------------------------------------------------------------------------------------------------
-- Definer role (NOLOGIN, no bypass). Only reachable through the function bodies below.
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'jinxed_definer') THEN
    CREATE ROLE jinxed_definer NOLOGIN NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE NOINHERIT;
  END IF;
END $$;
GRANT jinxed_definer TO CURRENT_USER;
GRANT USAGE ON SCHEMA jinxed TO jinxed_definer;
-- CREATE is needed transiently so that ownership can be transferred; revoked again at the end of this file.
GRANT CREATE ON SCHEMA jinxed TO jinxed_definer;

SET ROLE jinxed_owner;
SET search_path = jinxed;

-- ---------------------------------------------------------------------------------------------------------------
-- Membership lifecycle: soft revoke + optimistic version (no hard deletes; ADR-0014).
ALTER TABLE jinxed.project_memberships
  ADD COLUMN revoked_at timestamptz,
  ADD COLUMN version int NOT NULL DEFAULT 1,
  ADD COLUMN granted_by uuid REFERENCES jinxed.users(id),
  ADD COLUMN updated_at timestamptz NOT NULL DEFAULT now(),
  ADD CONSTRAINT project_memberships_roles_nonempty CHECK (cardinality(roles) > 0);
ALTER TABLE jinxed.org_memberships
  ADD CONSTRAINT org_memberships_roles_nonempty CHECK (cardinality(roles) > 0);

-- Caller rights helpers (SECURITY INVOKER: they only read the caller's own membership rows).
CREATE FUNCTION jinxed.caller_org_roles(p_org uuid) RETURNS text[]
  LANGUAGE sql STABLE SET search_path = jinxed, pg_temp AS $$
    SELECT COALESCE((SELECT m.roles FROM jinxed.org_memberships m
                     WHERE m.organization_id = p_org AND m.user_id = jinxed.current_principal_id()),
                    '{}'::text[])
  $$;
CREATE FUNCTION jinxed.caller_project_roles(p_org uuid, p_project uuid) RETURNS text[]
  LANGUAGE sql STABLE SET search_path = jinxed, pg_temp AS $$
    SELECT COALESCE((SELECT m.roles FROM jinxed.project_memberships m
                     WHERE m.organization_id = p_org AND m.project_id = p_project
                       AND m.user_id = jinxed.current_principal_id() AND m.revoked_at IS NULL),
                    '{}'::text[])
  $$;

-- ---------------------------------------------------------------------------------------------------------------
-- Tighten write policies of 0001/0002 with in-DB role checks (defence in depth behind packages/authz).

-- organizations: creation stays possible for the org placed in scope by the API (creator becomes owner below).
-- workspaces: read by org members in scope, created by org_owner/org_admin only.
DROP POLICY workspaces_org ON jinxed.workspaces;
CREATE POLICY workspaces_read ON jinxed.workspaces FOR SELECT
  USING (organization_id = jinxed.current_org_id());
CREATE POLICY workspaces_insert ON jinxed.workspaces FOR INSERT
  WITH CHECK (organization_id = jinxed.current_org_id()
              AND jinxed.caller_org_roles(organization_id) && ARRAY['org_owner','org_admin']);
REVOKE UPDATE ON jinxed.workspaces FROM jinxed_app;

-- org_memberships: insert only by an org_owner of the org in scope, or the creator bootstrapping a brand-new org.
CREATE FUNCTION jinxed.org_has_members(p_org uuid) RETURNS boolean
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = jinxed, pg_temp AS $$
    SELECT p_org = jinxed.current_org_id()
       AND EXISTS (SELECT 1 FROM jinxed.org_memberships m WHERE m.organization_id = p_org)
  $$;
DROP POLICY org_memberships_insert ON jinxed.org_memberships;
DROP POLICY org_memberships_update ON jinxed.org_memberships;
CREATE POLICY org_memberships_insert ON jinxed.org_memberships FOR INSERT
  WITH CHECK (organization_id = jinxed.current_org_id()
              AND (jinxed.caller_org_roles(organization_id) && ARRAY['org_owner']
                   OR (user_id = jinxed.current_principal_id() AND roles = ARRAY['org_owner']
                       AND NOT jinxed.org_has_members(organization_id))));

-- projects: read in scope; create by org_owner/org_admin; update only listed columns by project owner/admin/operator.
DROP POLICY projects_scope ON jinxed.projects;
CREATE POLICY projects_read ON jinxed.projects FOR SELECT
  USING (jinxed.project_in_scope(organization_id, id));
CREATE POLICY projects_insert ON jinxed.projects FOR INSERT
  WITH CHECK (jinxed.project_in_scope(organization_id, id)
              AND jinxed.caller_org_roles(organization_id) && ARRAY['org_owner','org_admin']
              AND lifecycle = 'DRAFT');
CREATE POLICY projects_update ON jinxed.projects FOR UPDATE
  USING (jinxed.project_in_scope(organization_id, id)
         AND jinxed.caller_project_roles(organization_id, id) && ARRAY['project_owner','project_admin','operator'])
  WITH CHECK (jinxed.project_in_scope(organization_id, id));
REVOKE UPDATE ON jinxed.projects FROM jinxed_app;
GRANT UPDATE (name, goal, lifecycle, version, updated_at) ON jinxed.projects TO jinxed_app;

-- Lifecycle transitions are additionally enforced in the DB (mirror of packages/domain lifecycle machine).
CREATE FUNCTION jinxed.projects_lifecycle_guard() RETURNS trigger
  LANGUAGE plpgsql SET search_path = jinxed, pg_temp AS $$
  BEGIN
    IF NEW.lifecycle IS DISTINCT FROM OLD.lifecycle AND NOT (
         (OLD.lifecycle, NEW.lifecycle) IN (('DRAFT','CONFIGURED'), ('CONFIGURED','DRAFT'),
                                            ('CONFIGURED','ACTIVE'), ('ACTIVE','PAUSED'), ('PAUSED','ACTIVE'),
                                            ('DRAFT','ARCHIVED'), ('CONFIGURED','ARCHIVED'), ('PAUSED','ARCHIVED'))) THEN
      RAISE EXCEPTION 'invalid project lifecycle transition % -> %', OLD.lifecycle, NEW.lifecycle
        USING ERRCODE = 'JX409';
    END IF;
    IF OLD.lifecycle = 'ARCHIVED' THEN
      RAISE EXCEPTION 'archived project is read-only' USING ERRCODE = 'JX409';
    END IF;
    IF NEW.version <> OLD.version + 1 THEN
      RAISE EXCEPTION 'project version must increase by exactly one' USING ERRCODE = 'JX409';
    END IF;
    RETURN NEW;
  END $$;
CREATE TRIGGER projects_lifecycle_guard BEFORE UPDATE ON jinxed.projects
  FOR EACH ROW EXECUTE FUNCTION jinxed.projects_lifecycle_guard();

-- project_memberships: direct INSERT only by an active project owner/admin of the project in scope (owner grants by
-- owners only), or by the project creator bootstrapping the first owner membership of a project without members.
CREATE FUNCTION jinxed.project_has_members(p_org uuid, p_project uuid) RETURNS boolean
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = jinxed, pg_temp AS $$
    SELECT jinxed.project_in_scope(p_org, p_project)
       AND EXISTS (SELECT 1 FROM jinxed.project_memberships m
                   WHERE m.organization_id = p_org AND m.project_id = p_project)
  $$;
DROP POLICY project_memberships_insert ON jinxed.project_memberships;
DROP POLICY project_memberships_update ON jinxed.project_memberships;
CREATE POLICY project_memberships_insert ON jinxed.project_memberships FOR INSERT
  WITH CHECK (jinxed.project_in_scope(organization_id, project_id)
              AND revoked_at IS NULL
              AND (
                (jinxed.caller_project_roles(organization_id, project_id) && ARRAY['project_owner','project_admin']
                 AND user_id <> jinxed.current_principal_id()
                 AND (NOT roles && ARRAY['project_owner']
                      OR jinxed.caller_project_roles(organization_id, project_id) && ARRAY['project_owner']))
                OR (user_id = jinxed.current_principal_id() AND roles = ARRAY['project_owner']
                    AND jinxed.caller_org_roles(organization_id) && ARRAY['org_owner','org_admin']
                    AND NOT jinxed.project_has_members(organization_id, project_id))));

-- ---------------------------------------------------------------------------------------------------------------
-- teams (org-scoped skeleton; spec §5.1/§14). Members/teams binding arrives with later WPs.
CREATE TABLE jinxed.teams (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL REFERENCES jinxed.organizations(id),
  slug text NOT NULL CHECK (slug ~ '^[a-z0-9][a-z0-9-]{1,62}$'),
  name text NOT NULL CHECK (length(name) BETWEEN 1 AND 200),
  schema_version int NOT NULL DEFAULT 1,
  version int NOT NULL DEFAULT 1,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (organization_id, id),
  UNIQUE (organization_id, slug)
);
ALTER TABLE jinxed.teams ENABLE ROW LEVEL SECURITY;
ALTER TABLE jinxed.teams FORCE ROW LEVEL SECURITY;
CREATE POLICY teams_read ON jinxed.teams FOR SELECT USING (organization_id = jinxed.current_org_id());
CREATE POLICY teams_insert ON jinxed.teams FOR INSERT
  WITH CHECK (organization_id = jinxed.current_org_id()
              AND jinxed.caller_org_roles(organization_id) && ARRAY['org_owner','org_admin']);

-- ---------------------------------------------------------------------------------------------------------------
-- Org-scoped audit hook (org/workspace mutations). Append-only for the runtime role.
CREATE TABLE jinxed.org_audit_events (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL REFERENCES jinxed.organizations(id),
  actor_id uuid NOT NULL REFERENCES jinxed.users(id),
  action text NOT NULL CHECK (action ~ '^[a-z][a-z0-9_.]{2,99}$'),
  resource_type text NOT NULL CHECK (length(resource_type) BETWEEN 1 AND 100),
  resource_id uuid NOT NULL,
  resource_version int,
  decision text NOT NULL DEFAULT 'ALLOW' CHECK (decision IN ('ALLOW', 'DENY')),
  request_id text NOT NULL CHECK (length(request_id) <= 100),
  details jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (pg_column_size(details) <= 32768),
  schema_version int NOT NULL DEFAULT 1,
  occurred_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (organization_id, id)
);
CREATE INDEX org_audit_events_org_time_idx ON jinxed.org_audit_events (organization_id, occurred_at);
ALTER TABLE jinxed.org_audit_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE jinxed.org_audit_events FORCE ROW LEVEL SECURITY;
CREATE POLICY org_audit_events_read ON jinxed.org_audit_events FOR SELECT
  USING (organization_id = jinxed.current_org_id());
CREATE POLICY org_audit_events_insert ON jinxed.org_audit_events FOR INSERT
  WITH CHECK (organization_id = jinxed.current_org_id() AND actor_id = jinxed.current_principal_id());

-- ---------------------------------------------------------------------------------------------------------------
-- Project-scoped audit hook (every project mutation incl. lifecycle transitions). Append-only for the runtime role.
CREATE TABLE jinxed.project_audit_events (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL,
  project_id uuid NOT NULL,
  actor_id uuid NOT NULL REFERENCES jinxed.users(id),
  action text NOT NULL CHECK (action ~ '^[a-z][a-z0-9_.]{2,99}$'),
  resource_type text NOT NULL CHECK (length(resource_type) BETWEEN 1 AND 100),
  resource_id uuid NOT NULL,
  resource_version int,
  decision text NOT NULL DEFAULT 'ALLOW' CHECK (decision IN ('ALLOW', 'DENY')),
  request_id text NOT NULL CHECK (length(request_id) <= 100),
  details jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (pg_column_size(details) <= 32768),
  schema_version int NOT NULL DEFAULT 1,
  occurred_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (organization_id, project_id, id),
  FOREIGN KEY (organization_id, project_id) REFERENCES jinxed.projects(organization_id, id)
);
CREATE INDEX project_audit_events_scope_time_idx
  ON jinxed.project_audit_events (organization_id, project_id, occurred_at);
ALTER TABLE jinxed.project_audit_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE jinxed.project_audit_events FORCE ROW LEVEL SECURITY;
CREATE POLICY project_audit_events_read ON jinxed.project_audit_events FOR SELECT
  USING (jinxed.project_in_scope(organization_id, project_id));
CREATE POLICY project_audit_events_insert ON jinxed.project_audit_events FOR INSERT
  WITH CHECK (jinxed.project_in_scope(organization_id, project_id)
              AND actor_id = jinxed.current_principal_id());

-- ---------------------------------------------------------------------------------------------------------------
-- Project event feed (outbox-lite for SSE). Per-project gap-free sequence assigned by trigger under a per-project
-- transaction lock, so commit order equals sequence order and cursors never reveal other projects' activity.
CREATE TABLE jinxed.project_events (
  id uuid NOT NULL DEFAULT gen_random_uuid() UNIQUE,
  organization_id uuid NOT NULL,
  project_id uuid NOT NULL,
  seq bigint NOT NULL,
  type text NOT NULL CHECK (type ~ '^[a-z][a-z_]*(\.[a-z_]+)+$' AND length(type) <= 100),
  schema_version int NOT NULL DEFAULT 1,
  actor_id uuid NOT NULL REFERENCES jinxed.users(id),
  aggregate_id uuid NOT NULL,
  aggregate_version int NOT NULL DEFAULT 0,
  correlation_id text NOT NULL CHECK (length(correlation_id) <= 100),
  payload jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (pg_column_size(payload) <= 32768),
  occurred_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (organization_id, project_id, seq),
  FOREIGN KEY (organization_id, project_id) REFERENCES jinxed.projects(organization_id, id)
);
ALTER TABLE jinxed.project_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE jinxed.project_events FORCE ROW LEVEL SECURITY;
CREATE POLICY project_events_read ON jinxed.project_events FOR SELECT
  USING (jinxed.project_in_scope(organization_id, project_id));
CREATE POLICY project_events_insert ON jinxed.project_events FOR INSERT
  WITH CHECK (jinxed.project_in_scope(organization_id, project_id)
              AND actor_id = jinxed.current_principal_id());

CREATE FUNCTION jinxed.project_events_assign_seq() RETURNS trigger
  LANGUAGE plpgsql SET search_path = jinxed, pg_temp AS $$
  BEGIN
    PERFORM pg_advisory_xact_lock(hashtextextended('jinxed.project_events:' || NEW.project_id::text, 0));
    SELECT COALESCE(MAX(e.seq), 0) + 1 INTO NEW.seq FROM jinxed.project_events e
      WHERE e.organization_id = NEW.organization_id AND e.project_id = NEW.project_id;
    RETURN NEW;
  END $$;
CREATE TRIGGER project_events_assign_seq BEFORE INSERT ON jinxed.project_events
  FOR EACH ROW EXECUTE FUNCTION jinxed.project_events_assign_seq();

-- ---------------------------------------------------------------------------------------------------------------
-- Orchestration profiles: immutable revisions per project (spec §5.1 "versioned"); current = max(revision).
CREATE TABLE jinxed.orchestration_profiles (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL,
  project_id uuid NOT NULL,
  revision int NOT NULL CHECK (revision >= 1),
  kind text NOT NULL CHECK (kind IN ('development', 'research', 'security', 'release', 'general')),
  config jsonb NOT NULL CHECK (jsonb_typeof(config) = 'object' AND pg_column_size(config) <= 16384),
  valid boolean NOT NULL,
  created_by uuid NOT NULL REFERENCES jinxed.users(id),
  schema_version int NOT NULL DEFAULT 1,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (organization_id, project_id, id),
  UNIQUE (organization_id, project_id, revision),
  FOREIGN KEY (organization_id, project_id) REFERENCES jinxed.projects(organization_id, id)
);
ALTER TABLE jinxed.orchestration_profiles ENABLE ROW LEVEL SECURITY;
ALTER TABLE jinxed.orchestration_profiles FORCE ROW LEVEL SECURITY;
CREATE POLICY orchestration_profiles_read ON jinxed.orchestration_profiles FOR SELECT
  USING (jinxed.project_in_scope(organization_id, project_id));
CREATE POLICY orchestration_profiles_insert ON jinxed.orchestration_profiles FOR INSERT
  WITH CHECK (jinxed.project_in_scope(organization_id, project_id)
              AND created_by = jinxed.current_principal_id()
              AND jinxed.caller_project_roles(organization_id, project_id) && ARRAY['project_owner','project_admin']);

-- ---------------------------------------------------------------------------------------------------------------
-- Agent assignments skeleton (spec §5.1 modes). No agent registry yet: definition refs are opaque identifiers.
CREATE TABLE jinxed.agent_assignments (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL,
  project_id uuid NOT NULL,
  role text NOT NULL CHECK (role IN ('primary_orchestrator', 'co_orchestrator', 'executor', 'blind_reviewer',
                                     'adversarial_reviewer', 'researcher', 'qa', 'security_analyst',
                                     'release_agent')),
  mode text NOT NULL CHECK (mode IN ('SHARED_TEMPLATE', 'DEDICATED', 'DYNAMIC')),
  agent_definition_ref text CHECK (agent_definition_ref ~ '^[A-Za-z0-9._:/@-]{1,200}$'),
  requirements jsonb NOT NULL DEFAULT '{}'::jsonb
    CHECK (jsonb_typeof(requirements) = 'object' AND pg_column_size(requirements) <= 8192),
  status text NOT NULL DEFAULT 'ACTIVE' CHECK (status IN ('ACTIVE', 'REVOKED')),
  created_by uuid NOT NULL REFERENCES jinxed.users(id),
  schema_version int NOT NULL DEFAULT 1,
  version int NOT NULL DEFAULT 1,
  created_at timestamptz NOT NULL DEFAULT now(),
  -- DYNAMIC requests an agent by capability at task time; the other modes bind a concrete definition.
  CHECK ((mode = 'DYNAMIC') = (agent_definition_ref IS NULL)),
  UNIQUE (organization_id, project_id, id),
  FOREIGN KEY (organization_id, project_id) REFERENCES jinxed.projects(organization_id, id)
);
CREATE INDEX agent_assignments_scope_idx ON jinxed.agent_assignments (organization_id, project_id, status, created_at);
ALTER TABLE jinxed.agent_assignments ENABLE ROW LEVEL SECURITY;
ALTER TABLE jinxed.agent_assignments FORCE ROW LEVEL SECURITY;
CREATE POLICY agent_assignments_read ON jinxed.agent_assignments FOR SELECT
  USING (jinxed.project_in_scope(organization_id, project_id));
CREATE POLICY agent_assignments_insert ON jinxed.agent_assignments FOR INSERT
  WITH CHECK (jinxed.project_in_scope(organization_id, project_id)
              AND created_by = jinxed.current_principal_id()
              AND status = 'ACTIVE'
              AND jinxed.caller_project_roles(organization_id, project_id) && ARRAY['project_owner','project_admin']);

-- ---------------------------------------------------------------------------------------------------------------
-- Idempotency keys (spec §14 "eindeutige Idempotency-Constraints"): bound to principal + route scope; rows of
-- another principal or outside the active org/project scope are invisible. Append-only for the runtime role.
CREATE TABLE jinxed.idempotency_keys (
  principal_id uuid NOT NULL REFERENCES jinxed.users(id),
  scope_key text NOT NULL CHECK (length(scope_key) <= 500),
  idem_key text NOT NULL CHECK (idem_key ~ '^[A-Za-z0-9._:-]{8,200}$'),
  organization_id uuid REFERENCES jinxed.organizations(id),
  project_id uuid,
  request_hash text NOT NULL CHECK (request_hash ~ '^[0-9a-f]{64}$'),
  response_status int NOT NULL CHECK (response_status BETWEEN 200 AND 299),
  response_body jsonb NOT NULL CHECK (pg_column_size(response_body) <= 65536),
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (principal_id, scope_key, idem_key),
  CHECK (project_id IS NULL OR organization_id IS NOT NULL),
  FOREIGN KEY (organization_id, project_id) REFERENCES jinxed.projects(organization_id, id)
);
ALTER TABLE jinxed.idempotency_keys ENABLE ROW LEVEL SECURITY;
ALTER TABLE jinxed.idempotency_keys FORCE ROW LEVEL SECURITY;
CREATE POLICY idempotency_keys_read ON jinxed.idempotency_keys FOR SELECT
  USING (principal_id = jinxed.current_principal_id()
         AND (organization_id IS NULL OR organization_id = jinxed.current_org_id())
         AND (project_id IS NULL OR jinxed.project_in_scope(organization_id, project_id)));
CREATE POLICY idempotency_keys_insert ON jinxed.idempotency_keys FOR INSERT
  WITH CHECK (principal_id = jinxed.current_principal_id()
              AND (organization_id IS NULL OR organization_id = jinxed.current_org_id())
              AND (project_id IS NULL OR jinxed.project_in_scope(organization_id, project_id)));

GRANT SELECT, INSERT ON jinxed.teams, jinxed.org_audit_events, jinxed.project_audit_events, jinxed.project_events,
  jinxed.orchestration_profiles, jinxed.agent_assignments, jinxed.idempotency_keys TO jinxed_app;

-- ---------------------------------------------------------------------------------------------------------------
-- SECURITY DEFINER operations (owned by jinxed_definer, see ADR-0014/0015). The definer role gets narrowly targeted
-- policies; jinxed_app cannot SET ROLE to it (not a member).
GRANT SELECT ON jinxed.users, jinxed.org_memberships, jinxed.projects TO jinxed_definer;
GRANT SELECT, UPDATE (roles, revoked_at, version, granted_by, updated_at), INSERT
  ON jinxed.project_memberships TO jinxed_definer;
CREATE POLICY users_definer_read ON jinxed.users FOR SELECT TO jinxed_definer USING (true);
CREATE POLICY org_memberships_definer_read ON jinxed.org_memberships FOR SELECT TO jinxed_definer USING (true);
CREATE POLICY projects_definer_read ON jinxed.projects FOR SELECT TO jinxed_definer USING (true);
CREATE POLICY project_memberships_definer_read ON jinxed.project_memberships FOR SELECT TO jinxed_definer
  USING (true);
CREATE POLICY project_memberships_definer_update ON jinxed.project_memberships FOR UPDATE TO jinxed_definer
  USING (jinxed.project_in_scope(organization_id, project_id))
  WITH CHECK (jinxed.project_in_scope(organization_id, project_id));

-- Maps an authenticated (issuer, subject) to the internal user id. Exact match only; returns no row otherwise.
CREATE FUNCTION jinxed.resolve_principal(p_issuer text, p_subject text)
  RETURNS TABLE (id uuid, kind text, display_name text)
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = jinxed, pg_temp AS $$
    SELECT u.id, u.kind, u.display_name FROM jinxed.users u
    WHERE u.issuer = p_issuer AND u.external_subject = p_subject
  $$;

-- Org project directory: METADATA ONLY (no goal/config/content) for org_owner/org_admin of the org in scope.
CREATE FUNCTION jinxed.org_project_directory(p_org uuid, p_workspace uuid)
  RETURNS TABLE (id uuid, organization_id uuid, workspace_id uuid, slug text, name text, lifecycle text,
                 version int, created_at timestamptz, updated_at timestamptz)
  LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = jinxed, pg_temp AS $$
  BEGIN
    IF p_org IS NULL OR p_org IS DISTINCT FROM jinxed.current_org_id()
       OR NOT EXISTS (SELECT 1 FROM jinxed.org_memberships m
                      WHERE m.organization_id = p_org AND m.user_id = jinxed.current_principal_id()
                        AND m.roles && ARRAY['org_owner','org_admin']) THEN
      RAISE EXCEPTION 'project directory requires org_owner or org_admin' USING ERRCODE = 'JX403';
    END IF;
    RETURN QUERY
      SELECT p.id, p.organization_id, p.workspace_id, p.slug, p.name, p.lifecycle, p.version, p.created_at,
             p.updated_at
      FROM jinxed.projects p
      WHERE p.organization_id = p_org AND p.workspace_id = p_workspace
      ORDER BY p.id;
  END $$;

-- Internal: asserts the caller may manage memberships of the project in scope; returns the caller's roles.
CREATE FUNCTION jinxed.assert_member_manager(p_org uuid, p_project uuid, p_user uuid) RETURNS text[]
  LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = jinxed, pg_temp AS $$
  DECLARE caller_roles text[];
  BEGIN
    IF NOT jinxed.project_in_scope(p_org, p_project) THEN
      RAISE EXCEPTION 'not found' USING ERRCODE = 'JX404';
    END IF;
    SELECT m.roles INTO caller_roles FROM jinxed.project_memberships m
      WHERE m.organization_id = p_org AND m.project_id = p_project
        AND m.user_id = jinxed.current_principal_id() AND m.revoked_at IS NULL;
    IF caller_roles IS NULL OR NOT caller_roles && ARRAY['project_owner','project_admin'] THEN
      RAISE EXCEPTION 'membership management requires project_owner or project_admin' USING ERRCODE = 'JX403';
    END IF;
    IF p_user = jinxed.current_principal_id() THEN
      RAISE EXCEPTION 'principals cannot change their own membership' USING ERRCODE = 'JX403';
    END IF;
    RETURN caller_roles;
  END $$;

-- Adds a member or re-activates a revoked membership. Returns the new membership version.
CREATE FUNCTION jinxed.add_project_member(p_org uuid, p_project uuid, p_user uuid, p_roles text[])
  RETURNS int
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = jinxed, pg_temp AS $$
  DECLARE caller_roles text[]; cur record;
  BEGIN
    caller_roles := jinxed.assert_member_manager(p_org, p_project, p_user);
    IF p_roles IS NULL OR cardinality(p_roles) = 0 THEN
      RAISE EXCEPTION 'roles required' USING ERRCODE = 'JX422';
    END IF;
    IF p_roles && ARRAY['project_owner'] AND NOT caller_roles && ARRAY['project_owner'] THEN
      RAISE EXCEPTION 'only project owners may grant project_owner' USING ERRCODE = 'JX403';
    END IF;
    IF NOT EXISTS (SELECT 1 FROM jinxed.org_memberships om WHERE om.organization_id = p_org AND om.user_id = p_user) THEN
      RAISE EXCEPTION 'user is not a member of the organization' USING ERRCODE = 'JX422';
    END IF;
    SELECT m.version, m.revoked_at INTO cur FROM jinxed.project_memberships m
      WHERE m.organization_id = p_org AND m.project_id = p_project AND m.user_id = p_user FOR UPDATE;
    IF NOT FOUND THEN
      INSERT INTO jinxed.project_memberships (organization_id, project_id, user_id, roles, granted_by)
        VALUES (p_org, p_project, p_user, p_roles, jinxed.current_principal_id());
      RETURN 1;
    END IF;
    IF cur.revoked_at IS NULL THEN
      RAISE EXCEPTION 'membership already exists' USING ERRCODE = 'JX409';
    END IF;
    UPDATE jinxed.project_memberships m
      SET roles = p_roles, revoked_at = NULL, version = m.version + 1,
          granted_by = jinxed.current_principal_id(), updated_at = now()
      WHERE m.organization_id = p_org AND m.project_id = p_project AND m.user_id = p_user;
    RETURN cur.version + 1;
  END $$;

-- Changes roles (p_roles non-empty) or soft-revokes (p_roles NULL) a membership, with optimistic version check.
CREATE FUNCTION jinxed.change_project_member(p_org uuid, p_project uuid, p_user uuid, p_roles text[],
                                             p_expected_version int)
  RETURNS int
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = jinxed, pg_temp AS $$
  DECLARE caller_roles text[]; cur record; remaining_owners int;
  BEGIN
    caller_roles := jinxed.assert_member_manager(p_org, p_project, p_user);
    SELECT m.roles, m.version INTO cur FROM jinxed.project_memberships m
      WHERE m.organization_id = p_org AND m.project_id = p_project AND m.user_id = p_user
        AND m.revoked_at IS NULL FOR UPDATE;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'not found' USING ERRCODE = 'JX404';
    END IF;
    IF cur.version <> p_expected_version THEN
      RAISE EXCEPTION 'stale membership version' USING ERRCODE = 'JX409';
    END IF;
    IF p_roles IS NOT NULL AND cardinality(p_roles) = 0 THEN
      RAISE EXCEPTION 'roles required' USING ERRCODE = 'JX422';
    END IF;
    IF (cur.roles && ARRAY['project_owner'] OR COALESCE(p_roles && ARRAY['project_owner'], false))
       AND NOT caller_roles && ARRAY['project_owner'] THEN
      RAISE EXCEPTION 'only project owners may grant or change project_owner' USING ERRCODE = 'JX403';
    END IF;
    IF cur.roles && ARRAY['project_owner'] AND NOT COALESCE(p_roles && ARRAY['project_owner'], false) THEN
      SELECT count(*) INTO remaining_owners FROM jinxed.project_memberships m
        WHERE m.organization_id = p_org AND m.project_id = p_project AND m.user_id <> p_user
          AND m.revoked_at IS NULL AND m.roles && ARRAY['project_owner'];
      IF remaining_owners = 0 THEN
        RAISE EXCEPTION 'a project must keep at least one owner' USING ERRCODE = 'JX409';
      END IF;
    END IF;
    UPDATE jinxed.project_memberships m
      SET roles = COALESCE(p_roles, m.roles),
          revoked_at = CASE WHEN p_roles IS NULL THEN now() ELSE NULL END,
          version = m.version + 1, granted_by = jinxed.current_principal_id(), updated_at = now()
      WHERE m.organization_id = p_org AND m.project_id = p_project AND m.user_id = p_user;
    RETURN cur.version + 1;
  END $$;

RESET ROLE;

-- Ownership transfer and EXECUTE grants run as the migration admin (jinxed_owner is not a member of
-- jinxed_definer and therefore cannot assign ownership to it).
ALTER FUNCTION jinxed.org_has_members(uuid) OWNER TO jinxed_definer;
ALTER FUNCTION jinxed.project_has_members(uuid, uuid) OWNER TO jinxed_definer;
ALTER FUNCTION jinxed.resolve_principal(text, text) OWNER TO jinxed_definer;
ALTER FUNCTION jinxed.org_project_directory(uuid, uuid) OWNER TO jinxed_definer;
ALTER FUNCTION jinxed.assert_member_manager(uuid, uuid, uuid) OWNER TO jinxed_definer;
ALTER FUNCTION jinxed.add_project_member(uuid, uuid, uuid, text[]) OWNER TO jinxed_definer;
ALTER FUNCTION jinxed.change_project_member(uuid, uuid, uuid, text[], int) OWNER TO jinxed_definer;

-- No PUBLIC execute; only the runtime role (and the definer for nested calls) may execute.
REVOKE EXECUTE ON ALL FUNCTIONS IN SCHEMA jinxed FROM PUBLIC;
GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA jinxed TO jinxed_app;
GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA jinxed TO jinxed_definer;
-- assert_member_manager is an internal building block, not an API for the runtime role.
REVOKE EXECUTE ON FUNCTION jinxed.assert_member_manager(uuid, uuid, uuid) FROM jinxed_app;
REVOKE CREATE ON SCHEMA jinxed FROM jinxed_definer;
