-- 0009 (WP-03): context memory namespaces with explicit per-read permissions and zone separation; artifacts with
-- content-addressed versions, quarantine verdicts and revocable grants (a reference is never a grant).
-- Spec refs: §6.3, §8.2, §9.1, §14; ADR-0003, ADR-0006, ADR-0018.
--
-- * Context namespace = project + agent instance + session + zone (A_EXECUTION/B_BLIND/C_ADVERSARIAL/D_ARBITRATION).
--   Memory entries carry the SAME (session, zone) as their context (composite FK). Reads and writes require an active
--   explicit permission of the calling principal AND that the transaction runs in exactly that session and zone
--   (`jinxed.session_id` / `jinxed.zone`, set by withScope). There is no global memory: every row is project-scoped.
-- * Memory entries are untrusted data: `verified` is false on insert (enforced), provenance is mandatory.
-- * Artifacts are readable only with an active grant (project membership alone is not enough). The creator receives an
--   explicit write grant atomically (artifact_register, SECURITY DEFINER). Grants are revocable (revoked_at).
-- * Versions are content-addressed: object_key is derived from org/project/sha256 by a CHECK; rejected (quarantined)
--   content lives under a separate prefix and is never served.

GRANT CREATE ON SCHEMA jinxed TO jinxed_definer;
SET ROLE jinxed_owner;
SET search_path = jinxed;

-- ---------------------------------------------------------------------------------------------------------------
CREATE TABLE jinxed.contexts (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL,
  project_id uuid NOT NULL,
  agent_instance_id text NOT NULL CHECK (agent_instance_id ~ '^[a-z0-9][a-z0-9._:-]{0,99}$'),
  session_id uuid NOT NULL,
  zone text NOT NULL CHECK (zone IN ('A_EXECUTION', 'B_BLIND', 'C_ADVERSARIAL', 'D_ARBITRATION')),
  name text NOT NULL CHECK (name ~ '^[a-z0-9][a-z0-9-]{1,62}$'),
  created_by uuid NOT NULL REFERENCES jinxed.users(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (organization_id, project_id, id),
  UNIQUE (organization_id, project_id, id, session_id, zone),
  UNIQUE (organization_id, project_id, agent_instance_id, session_id, zone, name),
  FOREIGN KEY (organization_id, project_id) REFERENCES jinxed.projects(organization_id, id)
);

CREATE TABLE jinxed.context_permissions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL,
  project_id uuid NOT NULL,
  context_id uuid NOT NULL,
  principal_id uuid NOT NULL REFERENCES jinxed.users(id),
  access text NOT NULL CHECK (access IN ('read', 'read_write')),
  granted_by uuid NOT NULL REFERENCES jinxed.users(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz,
  revoked_at timestamptz,
  revoked_by uuid REFERENCES jinxed.users(id),
  CHECK (expires_at IS NULL OR expires_at > created_at),
  CHECK ((revoked_at IS NULL) = (revoked_by IS NULL)),
  FOREIGN KEY (organization_id, project_id, context_id) REFERENCES jinxed.contexts(organization_id, project_id, id)
);
CREATE INDEX context_permissions_lookup_idx
  ON jinxed.context_permissions (organization_id, project_id, context_id, principal_id);

CREATE TABLE jinxed.memory_entries (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL,
  project_id uuid NOT NULL,
  context_id uuid NOT NULL,
  session_id uuid NOT NULL,
  zone text NOT NULL,
  content text NOT NULL CHECK (length(content) BETWEEN 1 AND 16384),
  content_digest text NOT NULL CHECK (content_digest ~ '^[0-9a-f]{64}$'),
  provenance jsonb NOT NULL CHECK (jsonb_typeof(provenance) = 'object' AND provenance ? 'source'
                                   AND pg_column_size(provenance) <= 4096),
  verified boolean NOT NULL DEFAULT false,
  created_by uuid NOT NULL REFERENCES jinxed.users(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  -- An entry can only be filed under a context of the SAME session and zone.
  FOREIGN KEY (organization_id, project_id, context_id, session_id, zone)
    REFERENCES jinxed.contexts(organization_id, project_id, id, session_id, zone)
);
CREATE INDEX memory_entries_ctx_idx ON jinxed.memory_entries (organization_id, project_id, context_id, created_at);

ALTER TABLE jinxed.contexts ENABLE ROW LEVEL SECURITY;
ALTER TABLE jinxed.contexts FORCE ROW LEVEL SECURITY;
ALTER TABLE jinxed.context_permissions ENABLE ROW LEVEL SECURITY;
ALTER TABLE jinxed.context_permissions FORCE ROW LEVEL SECURITY;
ALTER TABLE jinxed.memory_entries ENABLE ROW LEVEL SECURITY;
ALTER TABLE jinxed.memory_entries FORCE ROW LEVEL SECURITY;

-- Contexts: managers see all contexts of their projects; others only contexts they hold a permission for.
CREATE POLICY contexts_read ON jinxed.contexts FOR SELECT TO jinxed_app
  USING (jinxed.project_in_scope(organization_id, project_id)
         AND (jinxed.caller_project_roles(organization_id, project_id) && ARRAY['project_owner','project_admin']
              OR EXISTS (SELECT 1 FROM jinxed.context_permissions cp
                         WHERE cp.organization_id = contexts.organization_id AND cp.project_id = contexts.project_id
                           AND cp.context_id = contexts.id AND cp.principal_id = jinxed.current_principal_id()
                           AND cp.revoked_at IS NULL AND (cp.expires_at IS NULL OR cp.expires_at > now()))));
CREATE POLICY contexts_insert ON jinxed.contexts FOR INSERT TO jinxed_app
  WITH CHECK (jinxed.project_in_scope(organization_id, project_id) AND created_by = jinxed.current_principal_id()
              AND jinxed.caller_is_human()
              AND jinxed.caller_project_roles(organization_id, project_id) && ARRAY['project_owner','project_admin']);

CREATE POLICY context_permissions_read ON jinxed.context_permissions FOR SELECT TO jinxed_app
  USING (jinxed.project_in_scope(organization_id, project_id)
         AND (principal_id = jinxed.current_principal_id()
              OR jinxed.caller_project_roles(organization_id, project_id) && ARRAY['project_owner','project_admin']));
CREATE POLICY context_permissions_insert ON jinxed.context_permissions FOR INSERT TO jinxed_app
  WITH CHECK (jinxed.project_in_scope(organization_id, project_id) AND granted_by = jinxed.current_principal_id()
              AND revoked_at IS NULL AND revoked_by IS NULL AND jinxed.caller_is_human()
              AND jinxed.caller_project_roles(organization_id, project_id) && ARRAY['project_owner','project_admin']
              -- the grantee must be an active member of the same project
              AND EXISTS (SELECT 1 FROM jinxed.project_memberships m
                          WHERE m.organization_id = context_permissions.organization_id
                            AND m.project_id = context_permissions.project_id
                            AND m.user_id = context_permissions.principal_id AND m.revoked_at IS NULL));
CREATE POLICY context_permissions_revoke ON jinxed.context_permissions FOR UPDATE TO jinxed_app
  USING (jinxed.project_in_scope(organization_id, project_id) AND revoked_at IS NULL
         AND jinxed.caller_project_roles(organization_id, project_id) && ARRAY['project_owner','project_admin'])
  WITH CHECK (revoked_by = jinxed.current_principal_id() AND revoked_at IS NOT NULL);

-- Memory: explicit permission per read/write AND the transaction's own session + zone (no cross-session/zone access,
-- not even for project owners).
CREATE POLICY memory_entries_read ON jinxed.memory_entries FOR SELECT TO jinxed_app
  USING (jinxed.project_in_scope(organization_id, project_id)
         AND session_id::text = current_setting('jinxed.session_id', true)
         AND zone = current_setting('jinxed.zone', true)
         AND EXISTS (SELECT 1 FROM jinxed.context_permissions cp
                     WHERE cp.organization_id = memory_entries.organization_id
                       AND cp.project_id = memory_entries.project_id AND cp.context_id = memory_entries.context_id
                       AND cp.principal_id = jinxed.current_principal_id()
                       AND cp.revoked_at IS NULL AND (cp.expires_at IS NULL OR cp.expires_at > now())));
CREATE POLICY memory_entries_insert ON jinxed.memory_entries FOR INSERT TO jinxed_app
  WITH CHECK (jinxed.project_in_scope(organization_id, project_id) AND created_by = jinxed.current_principal_id()
              AND verified = false
              AND session_id::text = current_setting('jinxed.session_id', true)
              AND zone = current_setting('jinxed.zone', true)
              AND EXISTS (SELECT 1 FROM jinxed.context_permissions cp
                          WHERE cp.organization_id = memory_entries.organization_id
                            AND cp.project_id = memory_entries.project_id
                            AND cp.context_id = memory_entries.context_id
                            AND cp.principal_id = jinxed.current_principal_id() AND cp.access = 'read_write'
                            AND cp.revoked_at IS NULL AND (cp.expires_at IS NULL OR cp.expires_at > now())));

GRANT SELECT, INSERT ON jinxed.contexts, jinxed.context_permissions, jinxed.memory_entries TO jinxed_app;
GRANT UPDATE (revoked_at, revoked_by) ON jinxed.context_permissions TO jinxed_app;

-- ---------------------------------------------------------------------------------------------------------------
CREATE TABLE jinxed.artifacts (
  id uuid PRIMARY KEY,
  organization_id uuid NOT NULL,
  project_id uuid NOT NULL,
  name text NOT NULL CHECK (name ~ '^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$' AND position('..' IN name) = 0),
  classification text NOT NULL CHECK (classification IN ('public', 'internal', 'confidential', 'restricted')),
  created_by uuid NOT NULL REFERENCES jinxed.users(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (organization_id, project_id, id),
  FOREIGN KEY (organization_id, project_id) REFERENCES jinxed.projects(organization_id, id)
);

CREATE TABLE jinxed.artifact_grants (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL,
  project_id uuid NOT NULL,
  artifact_id uuid NOT NULL,
  principal_id uuid NOT NULL REFERENCES jinxed.users(id),
  -- NULL = any session of the principal; otherwise only reads within that session (jinxed.session_id).
  session_id uuid,
  access text NOT NULL CHECK (access IN ('read', 'write')),
  granted_by uuid NOT NULL REFERENCES jinxed.users(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz,
  revoked_at timestamptz,
  revoked_by uuid REFERENCES jinxed.users(id),
  CHECK (expires_at IS NULL OR expires_at > created_at),
  CHECK ((revoked_at IS NULL) = (revoked_by IS NULL)),
  UNIQUE (organization_id, project_id, id),
  FOREIGN KEY (organization_id, project_id, artifact_id) REFERENCES jinxed.artifacts(organization_id, project_id, id)
);
CREATE INDEX artifact_grants_lookup_idx
  ON jinxed.artifact_grants (organization_id, project_id, artifact_id, principal_id);

CREATE TABLE jinxed.artifact_versions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL,
  project_id uuid NOT NULL,
  artifact_id uuid NOT NULL,
  version int NOT NULL CHECK (version >= 1),
  sha256 text NOT NULL CHECK (sha256 ~ '^[0-9a-f]{64}$'),
  size_bytes int NOT NULL CHECK (size_bytes BETWEEN 1 AND 10485760),
  mime_type text NOT NULL CHECK (mime_type IN ('text/plain', 'text/markdown', 'application/json', 'application/pdf',
                                               'image/png', 'image/jpeg')),
  state text NOT NULL CHECK (state IN ('released', 'rejected')),
  scan_verdict text NOT NULL CHECK (scan_verdict ~ '^[A-Z][A-Z0-9_]{1,63}$'),
  object_key text NOT NULL,
  created_by uuid NOT NULL REFERENCES jinxed.users(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  -- Content addressing under the org/project prefix; rejected content stays in quarantine and is never served.
  CHECK (object_key = 'orgs/' || organization_id::text || '/projects/' || project_id::text
                      || CASE WHEN state = 'released' THEN '/sha256/' ELSE '/quarantine/' END || sha256),
  UNIQUE (organization_id, project_id, id),
  UNIQUE (organization_id, project_id, artifact_id, version),
  FOREIGN KEY (organization_id, project_id, artifact_id) REFERENCES jinxed.artifacts(organization_id, project_id, id)
);

ALTER TABLE jinxed.artifacts ENABLE ROW LEVEL SECURITY;
ALTER TABLE jinxed.artifacts FORCE ROW LEVEL SECURITY;
ALTER TABLE jinxed.artifact_grants ENABLE ROW LEVEL SECURITY;
ALTER TABLE jinxed.artifact_grants FORCE ROW LEVEL SECURITY;
ALTER TABLE jinxed.artifact_versions ENABLE ROW LEVEL SECURITY;
ALTER TABLE jinxed.artifact_versions FORCE ROW LEVEL SECURITY;

-- Active grant of the calling principal for an artifact (session-bound grants only inside that session).
CREATE FUNCTION jinxed.artifact_access(p_org uuid, p_project uuid, p_artifact uuid, p_write boolean)
  RETURNS boolean LANGUAGE sql STABLE SET search_path = jinxed, pg_temp AS $$
    SELECT EXISTS (
      SELECT 1 FROM jinxed.artifact_grants g
      WHERE g.organization_id = p_org AND g.project_id = p_project AND g.artifact_id = p_artifact
        AND g.principal_id = jinxed.current_principal_id()
        AND g.revoked_at IS NULL AND (g.expires_at IS NULL OR g.expires_at > now())
        AND (g.session_id IS NULL OR g.session_id::text = current_setting('jinxed.session_id', true))
        AND (NOT p_write OR g.access = 'write'))
  $$;

CREATE POLICY artifacts_read ON jinxed.artifacts FOR SELECT TO jinxed_app
  USING (jinxed.project_in_scope(organization_id, project_id)
         AND jinxed.artifact_access(organization_id, project_id, id, false));
CREATE POLICY artifact_versions_read ON jinxed.artifact_versions FOR SELECT TO jinxed_app
  USING (jinxed.project_in_scope(organization_id, project_id)
         AND jinxed.artifact_access(organization_id, project_id, artifact_id, false));
CREATE POLICY artifact_versions_insert ON jinxed.artifact_versions FOR INSERT TO jinxed_app
  WITH CHECK (jinxed.project_in_scope(organization_id, project_id) AND created_by = jinxed.current_principal_id()
              AND jinxed.caller_project_roles(organization_id, project_id)
                  && ARRAY['project_owner','project_admin','operator','contributor']
              AND jinxed.artifact_access(organization_id, project_id, artifact_id, true));

CREATE POLICY artifact_grants_read ON jinxed.artifact_grants FOR SELECT TO jinxed_app
  USING (jinxed.project_in_scope(organization_id, project_id)
         AND (principal_id = jinxed.current_principal_id() OR granted_by = jinxed.current_principal_id()
              OR jinxed.caller_project_roles(organization_id, project_id) && ARRAY['project_owner','project_admin']));
-- Further grants: by a holder of a WRITE grant (read grants only) or by a project owner/admin; the grantee must be an
-- active member of the same project.
CREATE POLICY artifact_grants_insert ON jinxed.artifact_grants FOR INSERT TO jinxed_app
  WITH CHECK (jinxed.project_in_scope(organization_id, project_id) AND granted_by = jinxed.current_principal_id()
              AND revoked_at IS NULL AND revoked_by IS NULL AND jinxed.caller_is_human()
              AND (jinxed.caller_project_roles(organization_id, project_id) && ARRAY['project_owner','project_admin']
                   OR (access = 'read' AND jinxed.artifact_access(organization_id, project_id, artifact_id, true)))
              AND EXISTS (SELECT 1 FROM jinxed.project_memberships m
                          WHERE m.organization_id = artifact_grants.organization_id
                            AND m.project_id = artifact_grants.project_id
                            AND m.user_id = artifact_grants.principal_id AND m.revoked_at IS NULL));
CREATE POLICY artifact_grants_revoke ON jinxed.artifact_grants FOR UPDATE TO jinxed_app
  USING (jinxed.project_in_scope(organization_id, project_id) AND revoked_at IS NULL
         AND (granted_by = jinxed.current_principal_id()
              OR jinxed.caller_project_roles(organization_id, project_id) && ARRAY['project_owner','project_admin']))
  WITH CHECK (revoked_by = jinxed.current_principal_id() AND revoked_at IS NOT NULL);

GRANT SELECT ON jinxed.artifacts TO jinxed_app;
GRANT SELECT, INSERT ON jinxed.artifact_versions, jinxed.artifact_grants TO jinxed_app;
GRANT UPDATE (revoked_at, revoked_by) ON jinxed.artifact_grants TO jinxed_app;

-- Definer: register an artifact and the creator's explicit write grant atomically (the creator is a human
-- project writer in scope). Without this function the creator would need a grant to see the row it creates.
GRANT INSERT ON jinxed.artifacts, jinxed.artifact_grants TO jinxed_definer;
CREATE POLICY artifacts_definer_insert ON jinxed.artifacts FOR INSERT TO jinxed_definer
  WITH CHECK (jinxed.project_in_scope(organization_id, project_id) AND created_by = jinxed.current_principal_id());
CREATE POLICY artifact_grants_definer_insert ON jinxed.artifact_grants FOR INSERT TO jinxed_definer
  WITH CHECK (jinxed.project_in_scope(organization_id, project_id) AND principal_id = jinxed.current_principal_id()
              AND granted_by = jinxed.current_principal_id() AND access = 'write' AND session_id IS NULL);

CREATE FUNCTION jinxed.artifact_register(p_org uuid, p_project uuid, p_id uuid, p_name text, p_classification text)
  RETURNS void
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = jinxed, pg_temp AS $$
  BEGIN
    IF NOT jinxed.project_in_scope(p_org, p_project) THEN
      RAISE EXCEPTION 'not found' USING ERRCODE = 'JX404';
    END IF;
    IF NOT jinxed.caller_project_roles(p_org, p_project)
           && ARRAY['project_owner','project_admin','operator','contributor'] THEN
      RAISE EXCEPTION 'artifact upload requires a writer role' USING ERRCODE = 'JX403';
    END IF;
    INSERT INTO jinxed.artifacts (id, organization_id, project_id, name, classification, created_by)
      VALUES (p_id, p_org, p_project, p_name, p_classification, jinxed.current_principal_id());
    INSERT INTO jinxed.artifact_grants (organization_id, project_id, artifact_id, principal_id, access, granted_by)
      VALUES (p_org, p_project, p_id, jinxed.current_principal_id(), 'write', jinxed.current_principal_id());
  END $$;

RESET ROLE;

ALTER FUNCTION jinxed.artifact_register(uuid, uuid, uuid, text, text) OWNER TO jinxed_definer;
REVOKE CREATE ON SCHEMA jinxed FROM jinxed_definer;

GRANT EXECUTE ON FUNCTION
  jinxed.artifact_access(uuid, uuid, uuid, boolean),
  jinxed.artifact_register(uuid, uuid, uuid, text, text)
  TO jinxed_app;
