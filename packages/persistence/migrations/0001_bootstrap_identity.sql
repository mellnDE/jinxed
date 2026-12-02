-- 0001: bootstrap roles, scope helpers and the identity/project hierarchy.
-- Spec refs: §8.1 (RLS FORCED, non-owner runtime role, composite FKs), §14, ADR-0003.
-- Executed by the migration runner as an admin connection; objects are owned by jinxed_owner.

CREATE EXTENSION IF NOT EXISTS pgcrypto;

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'jinxed_owner') THEN
    CREATE ROLE jinxed_owner NOLOGIN NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'jinxed_app') THEN
    CREATE ROLE jinxed_app LOGIN NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE NOINHERIT;
  END IF;
END $$;

GRANT jinxed_owner TO CURRENT_USER;
CREATE SCHEMA IF NOT EXISTS jinxed AUTHORIZATION jinxed_owner;
REVOKE ALL ON SCHEMA public FROM PUBLIC;
GRANT USAGE ON SCHEMA jinxed TO jinxed_app;
SET ROLE jinxed_owner;
SET search_path = jinxed;

-- Transaction-local scope, set ONLY by trusted services via set_config(..., true).
CREATE FUNCTION jinxed.current_principal_id() RETURNS uuid
  LANGUAGE sql STABLE AS $$ SELECT NULLIF(current_setting('jinxed.principal_id', true), '')::uuid $$;
CREATE FUNCTION jinxed.current_org_id() RETURNS uuid
  LANGUAGE sql STABLE AS $$ SELECT NULLIF(current_setting('jinxed.org_id', true), '')::uuid $$;
CREATE FUNCTION jinxed.project_in_scope(p_org uuid, p_project uuid) RETURNS boolean
  LANGUAGE sql STABLE AS $$
    SELECT p_org IS NOT NULL AND p_project IS NOT NULL
      AND p_org = jinxed.current_org_id()
      AND p_project::text = ANY (string_to_array(COALESCE(current_setting('jinxed.project_ids', true), ''), ','))
  $$;

CREATE TABLE jinxed.organizations (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  slug text NOT NULL UNIQUE CHECK (slug ~ '^[a-z0-9][a-z0-9-]{1,62}$'),
  name text NOT NULL CHECK (length(name) BETWEEN 1 AND 200),
  status text NOT NULL DEFAULT 'ACTIVE' CHECK (status IN ('ACTIVE', 'SUSPENDED', 'DELETED')),
  schema_version int NOT NULL DEFAULT 1,
  version int NOT NULL DEFAULT 1,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE jinxed.users (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  external_subject text NOT NULL,
  issuer text NOT NULL,
  display_name text NOT NULL,
  email text,
  kind text NOT NULL DEFAULT 'human' CHECK (kind IN ('human', 'service', 'agent')),
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (issuer, external_subject)
);

CREATE TABLE jinxed.org_memberships (
  organization_id uuid NOT NULL REFERENCES jinxed.organizations(id),
  user_id uuid NOT NULL REFERENCES jinxed.users(id),
  roles text[] NOT NULL CHECK (roles <@ ARRAY['org_owner','org_admin','operator','auditor','member']::text[]),
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (organization_id, user_id)
);

CREATE TABLE jinxed.workspaces (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL REFERENCES jinxed.organizations(id),
  slug text NOT NULL CHECK (slug ~ '^[a-z0-9][a-z0-9-]{1,62}$'),
  name text NOT NULL,
  version int NOT NULL DEFAULT 1,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (organization_id, id),
  UNIQUE (organization_id, slug)
);

CREATE TABLE jinxed.projects (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL,
  workspace_id uuid NOT NULL,
  slug text NOT NULL CHECK (slug ~ '^[a-z0-9][a-z0-9-]{1,62}$'),
  name text NOT NULL CHECK (length(name) BETWEEN 1 AND 200),
  goal text NOT NULL DEFAULT '',
  lifecycle text NOT NULL DEFAULT 'DRAFT'
    CHECK (lifecycle IN ('DRAFT','CONFIGURED','ACTIVE','PAUSED','ARCHIVED','DELETING','DELETED')),
  schema_version int NOT NULL DEFAULT 1,
  version int NOT NULL DEFAULT 1,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (organization_id, id),
  UNIQUE (organization_id, slug),
  FOREIGN KEY (organization_id, workspace_id) REFERENCES jinxed.workspaces(organization_id, id)
);
CREATE INDEX projects_org_lifecycle_idx ON jinxed.projects (organization_id, lifecycle, created_at);

CREATE TABLE jinxed.project_memberships (
  organization_id uuid NOT NULL,
  project_id uuid NOT NULL,
  user_id uuid NOT NULL REFERENCES jinxed.users(id),
  roles text[] NOT NULL CHECK (roles <@ ARRAY['project_owner','project_admin','operator','contributor','reviewer','viewer','auditor']::text[]),
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (project_id, user_id),
  FOREIGN KEY (organization_id, project_id) REFERENCES jinxed.projects(organization_id, id),
  FOREIGN KEY (organization_id, user_id) REFERENCES jinxed.org_memberships(organization_id, user_id)
);

-- Row level security: enabled AND forced on every protected table.
ALTER TABLE jinxed.organizations ENABLE ROW LEVEL SECURITY;
ALTER TABLE jinxed.organizations FORCE ROW LEVEL SECURITY;
ALTER TABLE jinxed.org_memberships ENABLE ROW LEVEL SECURITY;
ALTER TABLE jinxed.org_memberships FORCE ROW LEVEL SECURITY;
ALTER TABLE jinxed.workspaces ENABLE ROW LEVEL SECURITY;
ALTER TABLE jinxed.workspaces FORCE ROW LEVEL SECURITY;
ALTER TABLE jinxed.projects ENABLE ROW LEVEL SECURITY;
ALTER TABLE jinxed.projects FORCE ROW LEVEL SECURITY;
ALTER TABLE jinxed.project_memberships ENABLE ROW LEVEL SECURITY;
ALTER TABLE jinxed.project_memberships FORCE ROW LEVEL SECURITY;
ALTER TABLE jinxed.users ENABLE ROW LEVEL SECURITY;
ALTER TABLE jinxed.users FORCE ROW LEVEL SECURITY;

-- A principal sees its own memberships; scoped org rows are visible within the active org scope.
CREATE POLICY org_memberships_self ON jinxed.org_memberships
  USING (user_id = jinxed.current_principal_id() OR organization_id = jinxed.current_org_id());
CREATE POLICY organizations_member ON jinxed.organizations
  USING (id = jinxed.current_org_id()
         OR EXISTS (SELECT 1 FROM jinxed.org_memberships m
                    WHERE m.organization_id = organizations.id AND m.user_id = jinxed.current_principal_id()));
CREATE POLICY workspaces_org ON jinxed.workspaces
  USING (organization_id = jinxed.current_org_id());
CREATE POLICY projects_scope ON jinxed.projects
  USING (jinxed.project_in_scope(organization_id, id));
CREATE POLICY project_memberships_scope ON jinxed.project_memberships
  USING (user_id = jinxed.current_principal_id() OR jinxed.project_in_scope(organization_id, project_id));
CREATE POLICY users_visible ON jinxed.users
  USING (id = jinxed.current_principal_id()
         OR EXISTS (SELECT 1 FROM jinxed.org_memberships m
                    WHERE m.user_id = users.id AND m.organization_id = jinxed.current_org_id()));

GRANT SELECT, INSERT, UPDATE ON ALL TABLES IN SCHEMA jinxed TO jinxed_app;
GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA jinxed TO jinxed_app;
RESET ROLE;
