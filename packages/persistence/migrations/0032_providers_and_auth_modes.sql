-- 0032 (Track M2.5, ADR-0026): Unified multi-agent providers, auth/execution modes, project grants, and attested gating.
-- Spec & ADR refs: ADR-0022, ADR-0026; RLS using jinxed.project_in_scope(...) + ENABLE/FORCE ROW LEVEL SECURITY.

SET ROLE jinxed_owner;
SET search_path = jinxed;

-- ---------------------------------------------------------------------------------------------------------------
-- 1. Organization-wide central provider connections (API keys via write-only secret_ref, local Ollama/vLLM URLs,
--    operator CLI session presets, MCP bridges). Never contains plaintext secrets or task/attempt/run columns.
CREATE TABLE jinxed.provider_connections (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL REFERENCES jinxed.organizations(id),
  name text NOT NULL CHECK (name ~ '^[a-z0-9][a-z0-9._-]{0,78}$'),
  harness text NOT NULL CHECK (harness IN (
    'fake', 'anthropic-api', 'openai-api', 'gemini-api',
    'ollama', 'vllm', 'openai-compat',
    'pi', 'codex', 'claude-code', 'antigravity', 'gemini-cli', 'opencode', 'mcp-bridge'
  )),
  auth_mode text NOT NULL CHECK (auth_mode IN (
    'fake', 'api_key', 'local_no_auth', 'operator_cli_session', 'mcp_bridge'
  )),
  execution_mode text NOT NULL CHECK (execution_mode IN (
    'in_process', 'proxy_api', 'headless_cli', 'interactive_bridge'
  )),
  capability_status text NOT NULL DEFAULT 'unverified' CHECK (capability_status IN (
    'fake', 'unverified', 'operator_attested', 'validated'
  )),
  base_url text CHECK (base_url IS NULL OR (length(base_url) BETWEEN 8 AND 500 AND base_url ~ '^https?://')),
  secret_ref text CHECK (secret_ref IS NULL OR secret_ref ~ '^[a-z][a-z0-9+.-]{1,20}://[A-Za-z0-9._:/-]+$'),
  default_model text CHECK (default_model IS NULL OR (length(default_model) BETWEEN 1 AND 120)),
  allowed_models text[] NOT NULL DEFAULT '{}' CHECK (cardinality(allowed_models) <= 100),
  region text CHECK (region IS NULL OR region ~ '^[a-z0-9][a-z0-9._-]{0,62}$'),
  enabled boolean NOT NULL DEFAULT true,
  operator_terms_ack boolean NOT NULL DEFAULT false,
  metadata jsonb NOT NULL DEFAULT '{}'::jsonb
    CHECK (jsonb_typeof(metadata) = 'object' AND pg_column_size(metadata) <= 8192),
  version int NOT NULL DEFAULT 1 CHECK (version >= 1),
  created_by uuid NOT NULL REFERENCES jinxed.users(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CHECK ((harness = 'fake') = (capability_status = 'fake')),
  CHECK ((harness = 'fake') = (auth_mode = 'fake')),
  CHECK (auth_mode <> 'operator_cli_session' OR operator_terms_ack = true),
  UNIQUE (organization_id, id),
  UNIQUE (organization_id, name)
);
CREATE INDEX provider_connections_org_idx ON jinxed.provider_connections (organization_id, enabled, harness);
ALTER TABLE jinxed.provider_connections ENABLE ROW LEVEL SECURITY;
ALTER TABLE jinxed.provider_connections FORCE ROW LEVEL SECURITY;

CREATE POLICY provider_connections_definer_read ON jinxed.provider_connections FOR SELECT TO jinxed_definer
  USING (organization_id = jinxed.current_org_id());
CREATE POLICY provider_connections_read ON jinxed.provider_connections FOR SELECT TO jinxed_app
  USING (organization_id = jinxed.current_org_id()
         AND (jinxed.caller_is_system()
              OR jinxed.caller_is_worker_gateway()
              OR cardinality(COALESCE(jinxed.caller_org_roles(organization_id), '{}'::text[])) > 0));
CREATE POLICY provider_connections_insert ON jinxed.provider_connections FOR INSERT TO jinxed_app
  WITH CHECK (organization_id = jinxed.current_org_id()
              AND created_by = jinxed.current_principal_id()
              AND jinxed.caller_is_human()
              AND version = 1
              AND jinxed.caller_org_roles(organization_id) && ARRAY['org_owner', 'org_admin']);
CREATE POLICY provider_connections_update ON jinxed.provider_connections FOR UPDATE TO jinxed_app
  USING (organization_id = jinxed.current_org_id()
         AND jinxed.caller_is_human()
         AND jinxed.caller_org_roles(organization_id) && ARRAY['org_owner', 'org_admin'])
  WITH CHECK (organization_id = jinxed.current_org_id()
              AND jinxed.caller_is_human()
              AND jinxed.caller_org_roles(organization_id) && ARRAY['org_owner', 'org_admin']);
CREATE POLICY provider_connections_delete ON jinxed.provider_connections FOR DELETE TO jinxed_app
  USING (organization_id = jinxed.current_org_id()
         AND jinxed.caller_is_human()
         AND jinxed.caller_org_roles(organization_id) && ARRAY['org_owner', 'org_admin']);

GRANT SELECT, INSERT, UPDATE, DELETE ON jinxed.provider_connections TO jinxed_app;
GRANT SELECT ON jinxed.provider_connections TO jinxed_definer;

-- ---------------------------------------------------------------------------------------------------------------
-- 2. Per-project provider grants (composite FKs to both projects and provider_connections).
CREATE TABLE jinxed.project_provider_grants (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL,
  project_id uuid NOT NULL,
  provider_connection_id uuid NOT NULL,
  allowed_models text[] CHECK (allowed_models IS NULL OR cardinality(allowed_models) <= 100),
  max_tokens_per_task bigint CHECK (max_tokens_per_task IS NULL OR max_tokens_per_task > 0),
  enabled boolean NOT NULL DEFAULT true,
  created_by uuid NOT NULL REFERENCES jinxed.users(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (organization_id, project_id, provider_connection_id),
  FOREIGN KEY (organization_id, project_id) REFERENCES jinxed.projects(organization_id, id) ON DELETE CASCADE,
  FOREIGN KEY (organization_id, provider_connection_id)
    REFERENCES jinxed.provider_connections(organization_id, id) ON DELETE CASCADE
);
CREATE INDEX project_provider_grants_proj_idx
  ON jinxed.project_provider_grants (organization_id, project_id, enabled);
ALTER TABLE jinxed.project_provider_grants ENABLE ROW LEVEL SECURITY;
ALTER TABLE jinxed.project_provider_grants FORCE ROW LEVEL SECURITY;

CREATE POLICY project_provider_grants_definer_read ON jinxed.project_provider_grants FOR SELECT TO jinxed_definer
  USING (jinxed.project_in_scope(organization_id, project_id));
CREATE POLICY project_provider_grants_read ON jinxed.project_provider_grants FOR SELECT TO jinxed_app
  USING (jinxed.project_in_scope(organization_id, project_id)
         AND (jinxed.caller_is_system()
              OR jinxed.caller_is_worker_gateway()
              OR cardinality(COALESCE(jinxed.caller_project_roles(organization_id, project_id), '{}'::text[])) > 0
              OR jinxed.caller_org_roles(organization_id) && ARRAY['org_owner', 'org_admin']));
CREATE POLICY project_provider_grants_insert ON jinxed.project_provider_grants FOR INSERT TO jinxed_app
  WITH CHECK (jinxed.project_in_scope(organization_id, project_id)
              AND created_by = jinxed.current_principal_id()
              AND jinxed.caller_is_human()
              AND jinxed.caller_project_roles(organization_id, project_id) && ARRAY['project_owner', 'project_admin']);
CREATE POLICY project_provider_grants_update ON jinxed.project_provider_grants FOR UPDATE TO jinxed_app
  USING (jinxed.project_in_scope(organization_id, project_id)
         AND jinxed.caller_is_human()
         AND jinxed.caller_project_roles(organization_id, project_id) && ARRAY['project_owner', 'project_admin'])
  WITH CHECK (jinxed.project_in_scope(organization_id, project_id)
              AND jinxed.caller_is_human()
              AND jinxed.caller_project_roles(organization_id, project_id) && ARRAY['project_owner', 'project_admin']);
CREATE POLICY project_provider_grants_delete ON jinxed.project_provider_grants FOR DELETE TO jinxed_app
  USING (jinxed.project_in_scope(organization_id, project_id)
         AND jinxed.caller_is_human()
         AND jinxed.caller_project_roles(organization_id, project_id) && ARRAY['project_owner', 'project_admin']);

GRANT SELECT, INSERT, UPDATE, DELETE ON jinxed.project_provider_grants TO jinxed_app;
GRANT SELECT ON jinxed.project_provider_grants TO jinxed_definer;

-- ---------------------------------------------------------------------------------------------------------------
-- 3. Per-project opt-in for operator-attested providers (ADR-0026; off by default).
ALTER TABLE jinxed.projects ADD COLUMN allow_operator_attested boolean NOT NULL DEFAULT false;
GRANT UPDATE (allow_operator_attested) ON jinxed.projects TO jinxed_app;

CREATE OR REPLACE FUNCTION jinxed.projects_lifecycle_guard() RETURNS trigger
  LANGUAGE plpgsql SET search_path = jinxed, pg_temp AS $$
  DECLARE
    caller_roles text[];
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

    caller_roles := jinxed.caller_project_roles(OLD.organization_id, OLD.id);
    IF (NEW.name IS DISTINCT FROM OLD.name OR NEW.goal IS DISTINCT FROM OLD.goal)
       AND NOT caller_roles && ARRAY['project_owner','project_admin'] THEN
      RAISE EXCEPTION 'changing project content requires project_owner or project_admin' USING ERRCODE = 'JX403';
    END IF;
    IF (NEW.allow_operator_attested IS DISTINCT FROM OLD.allow_operator_attested)
       AND NOT (jinxed.caller_is_human() AND caller_roles && ARRAY['project_owner','project_admin']) THEN
      RAISE EXCEPTION 'changing allow_operator_attested requires human project_owner or project_admin' USING ERRCODE = 'JX403';
    END IF;
    IF NEW.lifecycle IS DISTINCT FROM OLD.lifecycle THEN
      IF NEW.lifecycle = 'ARCHIVED' AND NOT caller_roles && ARRAY['project_owner'] THEN
        RAISE EXCEPTION 'archiving requires project_owner' USING ERRCODE = 'JX403';
      ELSIF NEW.lifecycle = 'PAUSED'
            AND NOT caller_roles && ARRAY['project_owner','project_admin','operator'] THEN
        RAISE EXCEPTION 'pausing requires project_owner, project_admin or operator' USING ERRCODE = 'JX403';
      ELSIF NEW.lifecycle IN ('ACTIVE', 'CONFIGURED', 'DRAFT')
            AND NOT caller_roles && ARRAY['project_owner','project_admin'] THEN
        RAISE EXCEPTION 'this transition requires project_owner or project_admin' USING ERRCODE = 'JX403';
      END IF;
      IF NEW.lifecycle IN ('CONFIGURED', 'ACTIVE') AND NOT COALESCE((
           SELECT op.valid FROM jinxed.orchestration_profiles op
           WHERE op.organization_id = OLD.organization_id AND op.project_id = OLD.id
           ORDER BY op.revision DESC LIMIT 1), false) THEN
        RAISE EXCEPTION 'a valid orchestration profile is required' USING ERRCODE = 'JX409';
      END IF;
      IF NEW.lifecycle = 'ACTIVE' AND NOT EXISTS (
           SELECT 1 FROM jinxed.project_memberships m
           WHERE m.organization_id = OLD.organization_id AND m.project_id = OLD.id
             AND m.revoked_at IS NULL AND m.roles && ARRAY['project_owner']) THEN
        RAISE EXCEPTION 'an active project owner is required' USING ERRCODE = 'JX409';
      END IF;
    END IF;
    RETURN NEW;
  END $$;

-- ---------------------------------------------------------------------------------------------------------------
-- 4. Expand worker_enrollment_tokens & workers for all 14 harnesses, auth/execution modes, capability status,
--    region, provider connection binding, terms ack, and supported roles.
ALTER TABLE jinxed.worker_enrollment_tokens
  DROP CONSTRAINT worker_enrollment_tokens_harness_check;
ALTER TABLE jinxed.worker_enrollment_tokens
  ADD CONSTRAINT worker_enrollment_tokens_harness_check CHECK (harness IN (
    'fake', 'anthropic-api', 'openai-api', 'gemini-api',
    'ollama', 'vllm', 'openai-compat',
    'pi', 'codex', 'claude-code', 'antigravity', 'gemini-cli', 'opencode', 'mcp-bridge'
  ));
ALTER TABLE jinxed.worker_enrollment_tokens
  ADD COLUMN auth_mode text,
  ADD COLUMN execution_mode text,
  ADD COLUMN capability_status text,
  ADD COLUMN region text,
  ADD COLUMN provider_connection_id uuid,
  ADD COLUMN operator_terms_ack boolean NOT NULL DEFAULT false,
  ADD COLUMN supported_roles text[] NOT NULL DEFAULT '{}';

UPDATE jinxed.worker_enrollment_tokens
  SET auth_mode = CASE WHEN harness = 'fake' THEN 'fake' ELSE 'api_key' END,
      execution_mode = CASE WHEN harness = 'fake' THEN 'in_process' ELSE 'headless_cli' END,
      capability_status = CASE WHEN harness = 'fake' THEN 'fake' ELSE 'unverified' END;

ALTER TABLE jinxed.worker_enrollment_tokens
  ALTER COLUMN auth_mode SET NOT NULL,
  ALTER COLUMN auth_mode SET DEFAULT 'fake',
  ALTER COLUMN execution_mode SET NOT NULL,
  ALTER COLUMN execution_mode SET DEFAULT 'in_process',
  ALTER COLUMN capability_status SET NOT NULL,
  ALTER COLUMN capability_status SET DEFAULT 'fake',
  ADD CONSTRAINT worker_enrollment_tokens_auth_mode_check
    CHECK (auth_mode IN ('fake', 'api_key', 'local_no_auth', 'operator_cli_session', 'mcp_bridge')),
  ADD CONSTRAINT worker_enrollment_tokens_execution_mode_check
    CHECK (execution_mode IN ('in_process', 'proxy_api', 'headless_cli', 'interactive_bridge')),
  ADD CONSTRAINT worker_enrollment_tokens_capability_status_check
    CHECK (capability_status IN ('fake', 'unverified', 'operator_attested', 'validated')),
  ADD CONSTRAINT worker_enrollment_tokens_fake_capability_check
    CHECK ((harness = 'fake') = (capability_status = 'fake')),
  ADD CONSTRAINT worker_enrollment_tokens_fake_auth_check
    CHECK ((harness = 'fake') = (auth_mode = 'fake')),
  ADD CONSTRAINT worker_enrollment_tokens_terms_ack_check
    CHECK (auth_mode <> 'operator_cli_session' OR operator_terms_ack = true),
  ADD CONSTRAINT worker_enrollment_tokens_region_check
    CHECK (region IS NULL OR region ~ '^[a-z0-9][a-z0-9._-]{0,62}$'),
  ADD CONSTRAINT worker_enrollment_tokens_supported_roles_check
    CHECK (cardinality(supported_roles) <= 12
           AND supported_roles <@ ARRAY['primary_orchestrator','co_orchestrator','executor','blind_reviewer',
                                        'adversarial_reviewer','reviewer','arbiter','researcher','qa',
                                        'security_analyst','release_agent']::text[]),
  ADD CONSTRAINT worker_enrollment_tokens_provider_fk
    FOREIGN KEY (organization_id, provider_connection_id)
    REFERENCES jinxed.provider_connections(organization_id, id);

ALTER TABLE jinxed.workers
  DROP CONSTRAINT workers_harness_check;
ALTER TABLE jinxed.workers
  ADD CONSTRAINT workers_harness_check CHECK (harness IN (
    'fake', 'anthropic-api', 'openai-api', 'gemini-api',
    'ollama', 'vllm', 'openai-compat',
    'pi', 'codex', 'claude-code', 'antigravity', 'gemini-cli', 'opencode', 'mcp-bridge'
  ));
ALTER TABLE jinxed.workers
  ADD COLUMN auth_mode text,
  ADD COLUMN execution_mode text,
  ADD COLUMN capability_status text,
  ADD COLUMN region text,
  ADD COLUMN provider_connection_id uuid,
  ADD COLUMN operator_terms_ack boolean NOT NULL DEFAULT false,
  ADD COLUMN supported_roles text[] NOT NULL DEFAULT '{}';

UPDATE jinxed.workers
  SET auth_mode = CASE WHEN harness = 'fake' THEN 'fake' ELSE 'api_key' END,
      execution_mode = CASE WHEN harness = 'fake' THEN 'in_process' ELSE 'headless_cli' END,
      capability_status = CASE WHEN harness = 'fake' THEN 'fake' ELSE 'unverified' END;

ALTER TABLE jinxed.workers
  ALTER COLUMN auth_mode SET NOT NULL,
  ALTER COLUMN auth_mode SET DEFAULT 'fake',
  ALTER COLUMN execution_mode SET NOT NULL,
  ALTER COLUMN execution_mode SET DEFAULT 'in_process',
  ALTER COLUMN capability_status SET NOT NULL,
  ALTER COLUMN capability_status SET DEFAULT 'fake',
  ADD CONSTRAINT workers_auth_mode_check
    CHECK (auth_mode IN ('fake', 'api_key', 'local_no_auth', 'operator_cli_session', 'mcp_bridge')),
  ADD CONSTRAINT workers_execution_mode_check
    CHECK (execution_mode IN ('in_process', 'proxy_api', 'headless_cli', 'interactive_bridge')),
  ADD CONSTRAINT workers_capability_status_check
    CHECK (capability_status IN ('fake', 'unverified', 'operator_attested', 'validated')),
  ADD CONSTRAINT workers_fake_capability_check
    CHECK ((harness = 'fake') = (capability_status = 'fake')),
  ADD CONSTRAINT workers_fake_auth_check
    CHECK ((harness = 'fake') = (auth_mode = 'fake')),
  ADD CONSTRAINT workers_terms_ack_check
    CHECK (auth_mode <> 'operator_cli_session' OR operator_terms_ack = true),
  ADD CONSTRAINT workers_region_check
    CHECK (region IS NULL OR region ~ '^[a-z0-9][a-z0-9._-]{0,62}$'),
  ADD CONSTRAINT workers_supported_roles_check
    CHECK (cardinality(supported_roles) <= 12
           AND supported_roles <@ ARRAY['primary_orchestrator','co_orchestrator','executor','blind_reviewer',
                                        'adversarial_reviewer','reviewer','arbiter','researcher','qa',
                                        'security_analyst','release_agent']::text[]),
  ADD CONSTRAINT workers_provider_fk
    FOREIGN KEY (organization_id, provider_connection_id)
    REFERENCES jinxed.provider_connections(organization_id, id);

GRANT SELECT (auth_mode, execution_mode, capability_status, region, provider_connection_id,
              operator_terms_ack, supported_roles) ON jinxed.workers TO jinxed_app;

-- Protect M2.5 grant fields on jinxed.workers: settable only during definer enrollment, immutable afterward.
CREATE FUNCTION jinxed.workers_m25_guard() RETURNS trigger
  LANGUAGE plpgsql SET search_path = jinxed, pg_temp AS $$
  BEGIN
    IF current_user = 'jinxed_definer' THEN
      RETURN NEW;
    END IF;
    IF TG_OP = 'INSERT' THEN
      NEW.auth_mode := CASE WHEN NEW.harness = 'fake' THEN 'fake' ELSE 'api_key' END;
      NEW.execution_mode := CASE WHEN NEW.harness = 'fake' THEN 'in_process' ELSE 'headless_cli' END;
      NEW.capability_status := CASE WHEN NEW.harness = 'fake' THEN 'fake' ELSE 'unverified' END;
      NEW.region := NULL;
      NEW.provider_connection_id := NULL;
      NEW.operator_terms_ack := false;
      NEW.supported_roles := '{}';
    ELSIF NEW.auth_mode IS DISTINCT FROM OLD.auth_mode
       OR NEW.execution_mode IS DISTINCT FROM OLD.execution_mode
       OR NEW.capability_status IS DISTINCT FROM OLD.capability_status
       OR NEW.region IS DISTINCT FROM OLD.region
       OR NEW.provider_connection_id IS DISTINCT FROM OLD.provider_connection_id
       OR NEW.operator_terms_ack IS DISTINCT FROM OLD.operator_terms_ack
       OR NEW.supported_roles IS DISTINCT FROM OLD.supported_roles THEN
      RAISE EXCEPTION 'worker provider/auth grants are immutable' USING ERRCODE = 'JX409';
    END IF;
    RETURN NEW;
  END $$;
CREATE TRIGGER workers_m25_guard BEFORE INSERT OR UPDATE ON jinxed.workers
  FOR EACH ROW EXECUTE FUNCTION jinxed.workers_m25_guard();

-- ---------------------------------------------------------------------------------------------------------------
-- 5. Expand agent_definitions capability_status & provider bindings.
ALTER TABLE jinxed.agent_definitions
  DROP CONSTRAINT agent_definitions_capability_status_check;
ALTER TABLE jinxed.agent_definitions
  ADD CONSTRAINT agent_definitions_capability_status_check
    CHECK (capability_status IN ('fake', 'unverified', 'operator_attested', 'validated'));

ALTER TABLE jinxed.agent_definitions
  ADD COLUMN auth_mode text,
  ADD COLUMN execution_mode text,
  ADD COLUMN provider_connection_id uuid,
  ADD COLUMN default_model text,
  ADD COLUMN operator_terms_ack boolean NOT NULL DEFAULT false;

UPDATE jinxed.agent_definitions
  SET auth_mode = CASE WHEN harness = 'fake' THEN 'fake' ELSE 'api_key' END,
      execution_mode = CASE WHEN harness = 'fake' THEN 'in_process' ELSE 'headless_cli' END;

ALTER TABLE jinxed.agent_definitions
  ALTER COLUMN auth_mode SET NOT NULL,
  ALTER COLUMN auth_mode SET DEFAULT 'api_key',
  ALTER COLUMN execution_mode SET NOT NULL,
  ALTER COLUMN execution_mode SET DEFAULT 'headless_cli',
  ADD CONSTRAINT agent_definitions_auth_mode_check
    CHECK (auth_mode IN ('fake', 'api_key', 'local_no_auth', 'operator_cli_session', 'mcp_bridge')),
  ADD CONSTRAINT agent_definitions_execution_mode_check
    CHECK (execution_mode IN ('in_process', 'proxy_api', 'headless_cli', 'interactive_bridge')),
  ADD CONSTRAINT agent_definitions_default_model_check
    CHECK (default_model IS NULL OR length(default_model) BETWEEN 1 AND 120),
  ADD CONSTRAINT agent_definitions_terms_ack_check
    CHECK (auth_mode <> 'operator_cli_session' OR operator_terms_ack = true),
  ADD CONSTRAINT agent_definitions_provider_fk
    FOREIGN KEY (organization_id, provider_connection_id)
    REFERENCES jinxed.provider_connections(organization_id, id);

GRANT SELECT, INSERT ON jinxed.agent_definitions TO jinxed_app;

RESET ROLE;
