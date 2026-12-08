-- 0033 (Track M2.5, ADR-0026): Capability gating with attested/validated support, 15-arg token creation,
-- proxy connection resolution, updated worker_enroll, and smart capability/family/region/role lease routing.

SET ROLE jinxed_owner;
SET search_path = jinxed;

-- ---------------------------------------------------------------------------------------------------------------
-- 1. Task eligibility predicate extending WP-06 harness_unverified_task_ok without relaxing unverified isolation.
CREATE FUNCTION jinxed.harness_task_eligible(
  p_status text,
  p_allow_operator_attested boolean,
  p_classification text,
  p_risk text,
  p_caps text[],
  p_zone text,
  p_role text
) RETURNS boolean
  LANGUAGE sql IMMUTABLE SET search_path = jinxed, pg_temp AS $$
    SELECT CASE
      WHEN p_status IN ('fake', 'validated') THEN true
      WHEN p_status = 'operator_attested' AND COALESCE(p_allow_operator_attested, false) THEN true
      ELSE jinxed.harness_unverified_task_ok(p_classification, p_risk, p_caps, p_zone, p_role)
    END
  $$;

REVOKE ALL ON FUNCTION jinxed.harness_task_eligible(text, boolean, text, text, text[], text, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION jinxed.harness_task_eligible(text, boolean, text, text, text[], text, text) FROM jinxed_app;

RESET ROLE;
SET ROLE jinxed_definer;
SET search_path = jinxed;

-- ---------------------------------------------------------------------------------------------------------------
-- 2. Updated capability gates on agent_instances & tasks respecting projects.allow_operator_attested & validated.
CREATE OR REPLACE FUNCTION jinxed.agent_instances_capability_gate() RETURNS trigger
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = jinxed, pg_temp AS $$
  DECLARE st text; attested boolean;
  BEGIN
    IF NEW.status = 'ACTIVE' AND jinxed.harness_sensitive_role(NEW.role) THEN
      st := CASE WHEN NEW.agent_definition_id IS NULL THEN CASE WHEN jinxed.harness_label_is_fake(NEW.harness) THEN 'fake' END
                 ELSE jinxed.agent_definition_status_internal(NEW.organization_id, NEW.agent_definition_id) END;
      SELECT p.allow_operator_attested INTO attested FROM jinxed.projects p
        WHERE p.organization_id = NEW.organization_id AND p.id = NEW.project_id;
      IF COALESCE(st IN ('fake', 'validated') OR (st = 'operator_attested' AND COALESCE(attested, false)), false) IS NOT TRUE THEN
        RAISE EXCEPTION 'CAPABILITY_UNVERIFIED: role % requires an evidenced harness', NEW.role
          USING ERRCODE = 'JX409';
      END IF;
    END IF;
    RETURN NEW;
  END $$;

CREATE OR REPLACE FUNCTION jinxed.tasks_capability_gate() RETURNS trigger
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = jinxed, pg_temp AS $$
  DECLARE i record; st text; attested boolean;
  BEGIN
    IF NEW.agent_instance_id IS NULL THEN
      RETURN NEW;
    END IF;
    SELECT x.harness, x.agent_definition_id INTO i FROM jinxed.agent_instances x
      WHERE x.organization_id = NEW.organization_id AND x.project_id = NEW.project_id AND x.id = NEW.agent_instance_id;
    IF NOT FOUND THEN
      RETURN NEW;
    END IF;
    st := CASE WHEN i.agent_definition_id IS NULL THEN CASE WHEN jinxed.harness_label_is_fake(i.harness) THEN 'fake' END
               ELSE jinxed.agent_definition_status_internal(NEW.organization_id, i.agent_definition_id) END;
    SELECT p.allow_operator_attested INTO attested FROM jinxed.projects p
      WHERE p.organization_id = NEW.organization_id AND p.id = NEW.project_id;
    IF COALESCE(
         jinxed.harness_task_eligible(st, attested, NEW.classification, NEW.risk_class,
                                      NEW.requested_capabilities, NEW.zone, NEW.orchestration_role),
         false) IS NOT TRUE THEN
      RAISE EXCEPTION 'CAPABILITY_UNVERIFIED: sensitive task on an unverified harness' USING ERRCODE = 'JX409';
    END IF;
    RETURN NEW;
  END $$;

-- ---------------------------------------------------------------------------------------------------------------
-- 3. 15-argument worker_enrollment_token_create (replaces 8-arg on the runtime role).
CREATE FUNCTION jinxed.worker_enrollment_token_create(
  p_org uuid,
  p_projects uuid[],
  p_tier text,
  p_ttl_seconds integer,
  p_token_hash text,
  p_harness text,
  p_model_family text,
  p_serves_role text,
  p_auth_mode text,
  p_execution_mode text,
  p_capability_status text,
  p_region text,
  p_provider_connection_id uuid,
  p_operator_terms_ack boolean,
  p_supported_roles text[]
) RETURNS TABLE(o_id uuid, o_expires_at timestamptz)
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = jinxed, pg_temp AS $$
  DECLARE
    p uuid;
    tid uuid;
    exp timestamptz;
    roles_arr text[] := COALESCE(p_supported_roles, '{}'::text[]);
    conn record;
    eff_cap text;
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
    IF p_harness IS NULL OR p_harness NOT IN (
      'fake', 'anthropic-api', 'openai-api', 'gemini-api',
      'ollama', 'vllm', 'openai-compat',
      'pi', 'codex', 'claude-code', 'antigravity', 'gemini-cli', 'opencode', 'mcp-bridge'
    ) THEN
      RAISE EXCEPTION 'invalid harness grant' USING ERRCODE = 'JX422';
    END IF;
    IF p_model_family IS NOT NULL AND p_model_family !~ '^[a-z0-9][a-z0-9:._-]{0,62}$' THEN
      RAISE EXCEPTION 'invalid model family' USING ERRCODE = 'JX422';
    END IF;
    IF p_serves_role IS NOT NULL AND p_serves_role <> 'co_orchestrator' THEN
      RAISE EXCEPTION 'invalid role grant' USING ERRCODE = 'JX422';
    END IF;
    IF p_auth_mode IS NULL OR p_auth_mode NOT IN ('fake', 'api_key', 'local_no_auth', 'operator_cli_session', 'mcp_bridge') THEN
      RAISE EXCEPTION 'invalid auth mode' USING ERRCODE = 'JX422';
    END IF;
    IF (p_harness = 'fake') <> (p_auth_mode = 'fake') THEN
      RAISE EXCEPTION 'fake harness requires fake auth mode' USING ERRCODE = 'JX422';
    END IF;
    IF p_execution_mode IS NULL OR p_execution_mode NOT IN ('in_process', 'proxy_api', 'headless_cli', 'interactive_bridge') THEN
      RAISE EXCEPTION 'invalid execution mode' USING ERRCODE = 'JX422';
    END IF;
    eff_cap := COALESCE(NULLIF(p_capability_status, ''), CASE WHEN p_harness = 'fake' THEN 'fake' ELSE 'unverified' END);
    IF eff_cap NOT IN ('fake', 'unverified', 'operator_attested', 'validated') THEN
      RAISE EXCEPTION 'invalid capability status' USING ERRCODE = 'JX422';
    END IF;
    IF (p_harness = 'fake') <> (eff_cap = 'fake') THEN
      RAISE EXCEPTION 'fake harness requires fake capability status' USING ERRCODE = 'JX422';
    END IF;
    IF p_region IS NOT NULL AND p_region !~ '^[a-z0-9][a-z0-9._-]{0,62}$' THEN
      RAISE EXCEPTION 'invalid region' USING ERRCODE = 'JX422';
    END IF;
    IF cardinality(roles_arr) > 12 OR NOT (roles_arr <@ ARRAY['primary_orchestrator','co_orchestrator','executor',
      'blind_reviewer','adversarial_reviewer','reviewer','arbiter','researcher','qa',
      'security_analyst','release_agent']::text[]) THEN
      RAISE EXCEPTION 'invalid supported roles' USING ERRCODE = 'JX422';
    END IF;
    IF ('co_orchestrator' = ANY (roles_arr)) AND p_serves_role IS DISTINCT FROM 'co_orchestrator' THEN
      RAISE EXCEPTION 'co_orchestrator in supported_roles requires serves_role = co_orchestrator' USING ERRCODE = 'JX422';
    END IF;
    IF p_auth_mode = 'operator_cli_session' AND COALESCE(p_operator_terms_ack, false) IS NOT TRUE THEN
      RAISE EXCEPTION 'operator_cli_session requires operator_terms_ack' USING ERRCODE = 'JX422';
    END IF;
    IF eff_cap = 'operator_attested' AND p_provider_connection_id IS NULL AND COALESCE(p_operator_terms_ack, false) IS NOT TRUE THEN
      RAISE EXCEPTION 'operator_attested without provider connection requires operator_terms_ack' USING ERRCODE = 'JX422';
    END IF;
    IF p_provider_connection_id IS NOT NULL THEN
      SELECT pc.id, pc.harness, pc.auth_mode, pc.execution_mode, pc.capability_status, pc.enabled
        INTO conn FROM jinxed.provider_connections pc
        WHERE pc.organization_id = p_org AND pc.id = p_provider_connection_id;
      IF NOT FOUND OR conn.enabled IS NOT TRUE THEN
        RAISE EXCEPTION 'provider connection unavailable' USING ERRCODE = 'JX409';
      END IF;
      IF conn.harness IS DISTINCT FROM p_harness OR conn.auth_mode IS DISTINCT FROM p_auth_mode THEN
        RAISE EXCEPTION 'token harness/auth_mode must match provider connection' USING ERRCODE = 'JX422';
      END IF;
      IF conn.capability_status = 'unverified' AND eff_cap IN ('operator_attested', 'validated') THEN
        RAISE EXCEPTION 'cannot escalate unverified provider connection capability status' USING ERRCODE = 'JX422';
      END IF;
      IF conn.capability_status = 'operator_attested' AND eff_cap = 'validated' THEN
        RAISE EXCEPTION 'cannot escalate operator_attested connection to validated' USING ERRCODE = 'JX422';
      END IF;
      FOREACH p IN ARRAY p_projects LOOP
        IF NOT EXISTS (SELECT 1 FROM jinxed.project_provider_grants pg
                       WHERE pg.organization_id = p_org AND pg.project_id = p
                         AND pg.provider_connection_id = p_provider_connection_id AND pg.enabled = true) THEN
          RAISE EXCEPTION 'provider connection is not granted to every listed project' USING ERRCODE = 'JX403';
        END IF;
      END LOOP;
    END IF;

    exp := now() + make_interval(secs => p_ttl_seconds);
    PERFORM set_config('jinxed.model_family_grant', COALESCE(p_model_family, ''), true);
    PERFORM set_config('jinxed.serves_role_grant', COALESCE(p_serves_role, ''), true);
    INSERT INTO jinxed.worker_enrollment_tokens (
      organization_id, token_hash, project_ids, sandbox_tier, harness,
      auth_mode, execution_mode, capability_status, region, provider_connection_id,
      operator_terms_ack, supported_roles, created_by, expires_at
    ) VALUES (
      p_org, p_token_hash, (SELECT array_agg(DISTINCT x) FROM unnest(p_projects) x), p_tier, p_harness,
      p_auth_mode, p_execution_mode, eff_cap, p_region, p_provider_connection_id,
      COALESCE(p_operator_terms_ack, false), roles_arr, jinxed.current_principal_id(), exp
    ) RETURNING id INTO tid;
    PERFORM set_config('jinxed.model_family_grant', '', true);
    PERFORM set_config('jinxed.serves_role_grant', '', true);
    RETURN QUERY SELECT tid, exp;
  END $$;

-- Extended token list preserving WP-05 worker_enrollment_token_list signature untouched.
CREATE FUNCTION jinxed.worker_enrollment_token_list_ext(p_org uuid, p_project uuid)
  RETURNS TABLE(
    o_id uuid, o_project_ids uuid[], o_sandbox_tier text, o_harness text,
    o_model_family text, o_serves_role text, o_auth_mode text, o_execution_mode text,
    o_capability_status text, o_region text, o_provider_connection_id uuid,
    o_operator_terms_ack boolean, o_supported_roles text[],
    o_created_by uuid, o_created_at timestamptz, o_expires_at timestamptz,
    o_used_at timestamptz, o_used_by_worker uuid, o_revoked_at timestamptz,
    o_revoked_by uuid, o_version integer
  )
  LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = jinxed, pg_temp AS $$
  BEGIN
    IF NOT jinxed.project_in_scope(p_org, p_project) THEN
      RAISE EXCEPTION 'not found' USING ERRCODE = 'JX404';
    END IF;
    IF NOT (jinxed.caller_is_human()
            AND (jinxed.caller_project_roles(p_org, p_project) && ARRAY['project_owner', 'project_admin']
                 OR jinxed.caller_org_roles(p_org) && ARRAY['org_owner', 'org_admin'])) THEN
      RAISE EXCEPTION 'listing enrollment tokens requires project_owner or project_admin' USING ERRCODE = 'JX403';
    END IF;
    RETURN QUERY
      SELECT t.id, t.project_ids, t.sandbox_tier, t.harness,
             t.model_family, t.serves_role, t.auth_mode, t.execution_mode,
             t.capability_status, t.region, t.provider_connection_id,
             t.operator_terms_ack, t.supported_roles,
             t.created_by, t.created_at, t.expires_at, t.used_at,
             t.used_by_worker, t.revoked_at, t.revoked_by, t.version
      FROM jinxed.worker_enrollment_tokens t
      WHERE t.organization_id = p_org AND p_project = ANY (t.project_ids)
      ORDER BY t.created_at DESC, t.id
      LIMIT 200;
  END $$;

-- Control-plane helper for worker LLM proxy (caller must be worker gateway inside project scope).
CREATE FUNCTION jinxed.worker_provider_connection_get(p_org uuid, p_project uuid, p_connection uuid)
  RETURNS TABLE(
    o_id uuid, o_harness text, o_auth_mode text, o_execution_mode text,
    o_capability_status text, o_base_url text, o_secret_ref text,
    o_default_model text, o_conn_allowed_models text[], o_grant_allowed_models text[],
    o_max_tokens_per_task bigint, o_enabled boolean
  )
  LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = jinxed, pg_temp AS $$
  BEGIN
    IF NOT jinxed.caller_is_worker_gateway() THEN
      RAISE EXCEPTION 'worker gateway principal required' USING ERRCODE = '42501';
    END IF;
    IF NOT jinxed.project_in_scope(p_org, p_project) THEN
      RAISE EXCEPTION 'not found' USING ERRCODE = 'JX404';
    END IF;
    RETURN QUERY
      SELECT pc.id, pc.harness, pc.auth_mode, pc.execution_mode,
             pc.capability_status, pc.base_url, pc.secret_ref,
             pc.default_model, pc.allowed_models, pg.allowed_models,
             pg.max_tokens_per_task, (pc.enabled AND pg.enabled)
      FROM jinxed.provider_connections pc
      JOIN jinxed.project_provider_grants pg
        ON pg.organization_id = pc.organization_id AND pg.provider_connection_id = pc.id
      WHERE pc.organization_id = p_org AND pg.project_id = p_project AND pc.id = p_connection;
  END $$;

-- ---------------------------------------------------------------------------------------------------------------
-- 4. Updated worker_enroll preserving exact signature, copying M2.5 grant columns onto workers.
CREATE OR REPLACE FUNCTION jinxed.worker_enroll(
  p_token_hash text,
  p_name text,
  p_capabilities jsonb,
  p_session_hash text,
  p_session_ttl integer
) RETURNS TABLE(
  o_worker_id uuid, o_principal_id uuid, o_organization_id uuid,
  o_session_id uuid, o_session_expires_at timestamptz, o_project_ids uuid[], o_sandbox_tier text
)
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = jinxed, pg_temp AS $$
  DECLARE tok record; wid uuid := gen_random_uuid(); pid uuid := gen_random_uuid(); sid uuid; sexp timestamptz;
          projects uuid[]; conn_ok boolean;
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
    IF COALESCE(p_capabilities ->> 'harness', '') IS DISTINCT FROM tok.harness THEN
      RAISE EXCEPTION 'enrollment refused' USING ERRCODE = 'JX403';
    END IF;
    IF NOT EXISTS (SELECT 1 FROM jinxed.org_memberships om
                   WHERE om.organization_id = tok.organization_id AND om.user_id = tok.created_by)
       OR EXISTS (SELECT 1 FROM unnest(tok.project_ids) x
                  WHERE NOT EXISTS (SELECT 1 FROM jinxed.project_memberships pm
                                    WHERE pm.organization_id = tok.organization_id AND pm.project_id = x
                                      AND pm.user_id = tok.created_by AND pm.revoked_at IS NULL
                                      AND pm.roles && ARRAY['project_owner', 'project_admin'])) THEN
      RAISE EXCEPTION 'enrollment refused' USING ERRCODE = 'JX403';
    END IF;
    IF tok.provider_connection_id IS NOT NULL THEN
      SELECT pc.enabled INTO conn_ok FROM jinxed.provider_connections pc
        WHERE pc.organization_id = tok.organization_id AND pc.id = tok.provider_connection_id;
      IF NOT FOUND OR conn_ok IS NOT TRUE THEN
        RAISE EXCEPTION 'enrollment refused' USING ERRCODE = 'JX403';
      END IF;
    END IF;
    SELECT array_agg(p.id ORDER BY p.id) INTO projects FROM jinxed.projects p
      WHERE p.organization_id = tok.organization_id AND p.id = ANY (tok.project_ids)
        AND p.lifecycle NOT IN ('DELETING', 'DELETED');
    IF projects IS NULL THEN
      RAISE EXCEPTION 'enrollment refused' USING ERRCODE = 'JX403';
    END IF;
    INSERT INTO jinxed.users (id, external_subject, issuer, display_name, kind)
      VALUES (pid, 'worker:' || wid::text, 'jinxed:worker', 'worker ' || p_name, 'service');
    INSERT INTO jinxed.workers (
      id, organization_id, principal_id, name, sandbox_tier, harness,
      auth_mode, execution_mode, capability_status, region, provider_connection_id,
      operator_terms_ack, supported_roles, capabilities, enrolled_by, last_heartbeat_at
    ) VALUES (
      wid, tok.organization_id, pid, p_name, tok.sandbox_tier, tok.harness,
      tok.auth_mode, tok.execution_mode, tok.capability_status, tok.region, tok.provider_connection_id,
      tok.operator_terms_ack, tok.supported_roles, p_capabilities, tok.created_by, now()
    );
    INSERT INTO jinxed.worker_project_enrollments (organization_id, project_id, worker_id, created_by)
      SELECT tok.organization_id, x, wid, tok.created_by FROM unnest(projects) x;
    sexp := now() + make_interval(secs => p_session_ttl);
    INSERT INTO jinxed.worker_sessions (organization_id, worker_id, token_hash, expires_at, last_seen_at)
      VALUES (tok.organization_id, wid, p_session_hash, sexp, now()) RETURNING id INTO sid;
    UPDATE jinxed.worker_enrollment_tokens SET used_at = now(), used_by_worker = wid, version = version + 1
      WHERE id = tok.id;
    RETURN QUERY SELECT wid, pid, tok.organization_id, sid, sexp, projects, tok.sandbox_tier;
  END $$;

-- ---------------------------------------------------------------------------------------------------------------
-- 5. Smart capability/instance/family/region/role-aware lease_acquire.
CREATE OR REPLACE FUNCTION jinxed.lease_acquire(
  p_org uuid, p_project uuid, p_task uuid, p_ttl_seconds integer
) RETURNS TABLE(
  o_task_id uuid, o_attempt_id uuid, o_attempt_no integer,
  o_fencing_token bigint, o_expires_at timestamptz, o_granted_actions text[]
)
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = jinxed, pg_temp AS $$
  DECLARE root record; n int; cand uuid; t record; a record; engaged boolean; wtier text; wid uuid; sys boolean;
          wgrant text; wdecl text; wrole text; wfamily text; wcap text; wregion text; wroles text[];
          wconn uuid; attested boolean := false; conn_active boolean := true;
  BEGIN
    IF NOT jinxed.project_in_scope(p_org, p_project) THEN
      RAISE EXCEPTION 'not found' USING ERRCODE = 'JX404';
    END IF;
    sys := jinxed.caller_is_system();
    IF NOT sys THEN
      wid := jinxed.caller_worker_id(p_org, p_project, true);
      IF wid IS NULL THEN
        RAISE EXCEPTION 'lease acquisition requires an enrolled worker session or the system principal'
          USING ERRCODE = '42501';
      END IF;
      SELECT x.sandbox_tier, x.harness, COALESCE(x.capabilities ->> 'harness', ''), x.serves_role,
             x.model_family, x.capability_status, x.region, x.supported_roles, x.provider_connection_id
        INTO wtier, wgrant, wdecl, wrole, wfamily, wcap, wregion, wroles, wconn
        FROM jinxed.workers x WHERE x.id = wid;
      IF wdecl IS DISTINCT FROM wgrant THEN
        RAISE EXCEPTION 'worker harness declaration does not match its grant' USING ERRCODE = '42501';
      END IF;
      IF wconn IS NOT NULL THEN
        SELECT EXISTS (
          SELECT 1 FROM jinxed.provider_connections pc
          JOIN jinxed.project_provider_grants pg
            ON pg.organization_id = pc.organization_id AND pg.provider_connection_id = pc.id
          WHERE pc.organization_id = p_org AND pc.id = wconn AND pc.enabled = true
            AND pg.project_id = p_project AND pg.enabled = true
        ) INTO conn_active;
        IF NOT conn_active THEN
          RETURN;
        END IF;
      END IF;
    END IF;
    IF p_ttl_seconds IS NULL OR p_ttl_seconds < 1 OR p_ttl_seconds > 3600 THEN
      RAISE EXCEPTION 'lease ttl out of range' USING ERRCODE = '22023';
    END IF;
    PERFORM pg_advisory_xact_lock(hashtextextended('leases:' || p_project::text, 0));
    SELECT b.max_parallel INTO root FROM jinxed.budgets b
      WHERE b.organization_id = p_org AND b.project_id = p_project AND b.parent_budget_id IS NULL;
    IF NOT FOUND THEN RETURN; END IF;
    SELECT p.allow_operator_attested INTO attested FROM jinxed.projects p
      WHERE p.organization_id = p_org AND p.id = p_project AND p.lifecycle = 'ACTIVE';
    IF NOT FOUND THEN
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

    SELECT x.id INTO cand FROM jinxed.tasks x
      JOIN jinxed.budgets b
        ON b.organization_id = x.organization_id AND b.project_id = x.project_id AND b.id = x.budget_id
      LEFT JOIN jinxed.agent_instances ai
        ON ai.organization_id = x.organization_id AND ai.project_id = x.project_id AND ai.id = x.agent_instance_id
      LEFT JOIN jinxed.agent_definitions ad
        ON ad.organization_id = ai.organization_id AND ad.id = ai.agent_definition_id
      WHERE x.organization_id = p_org AND x.project_id = p_project AND x.state = 'QUEUED'
        AND x.next_eligible_at <= now() AND x.deadline_at > now() AND (p_task IS NULL OR x.id = p_task)
        AND x.attempt_count <= x.max_retries
        AND b.status = 'OPEN' AND b.limit_tokens - b.reserved_tokens - b.consumed_tokens > 0
        AND (b.limit_cost_micros = 0 OR b.limit_cost_micros - b.reserved_cost_micros - b.consumed_cost_micros > 0)
        AND NOT EXISTS (SELECT 1 FROM jinxed.task_attempts z
                        WHERE z.organization_id = x.organization_id AND z.project_id = x.project_id
                          AND z.task_id = x.id AND z.status = 'ACTIVE')
        AND (sys OR jinxed.sandbox_tier_rank(wtier) >= jinxed.sandbox_tier_rank(x.min_sandbox_tier))
        AND (sys OR jinxed.harness_task_eligible(wcap, attested, x.classification, x.risk_class,
                                                 x.requested_capabilities, x.zone, x.orchestration_role))
        AND NOT jinxed.principal_zone_conflict(p_org, p_project, jinxed.current_principal_id(),
                                               COALESCE(x.verification_subject_id, x.id), x.zone)
        AND (sys OR (COALESCE(x.orchestration_role, '') = 'co_orchestrator')
                    = (COALESCE(wrole, '') = 'co_orchestrator'))
        AND (sys OR cardinality(COALESCE(wroles, '{}')) = 0
                 OR COALESCE(x.orchestration_role, x.verification_role, 'executor') = ANY (wroles)
                 OR (x.verification_role IN ('blind_reviewer', 'adversarial_reviewer') AND 'reviewer' = ANY (wroles)))
        AND (sys OR ai.id IS NULL OR (
              CASE WHEN jinxed.harness_label_is_fake(ai.harness) THEN
                wgrant = 'fake'
                AND (wfamily IS NULL OR wfamily = 'fake:default' OR ai.model_family IS NULL OR wfamily = ai.model_family)
              ELSE
                ai.harness = wgrant
                AND (wfamily IS NULL OR ai.model_family IS NULL OR wfamily = ai.model_family)
                AND (ad.id IS NULL OR cardinality(COALESCE(ad.regions, '{}')) = 0
                     OR (wregion IS NOT NULL AND wregion = ANY (ad.regions)))
              END))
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

-- Explicit least-privilege EXECUTE grants for new functions; revoke old 8-arg token overload from jinxed_app.
REVOKE ALL ON FUNCTION jinxed.worker_enrollment_token_create(
  uuid, uuid[], text, integer, text, text, text, text, text, text, text, text, uuid, boolean, text[]
) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION jinxed.worker_enrollment_token_create(
  uuid, uuid[], text, integer, text, text, text, text, text, text, text, text, uuid, boolean, text[]
) TO jinxed_app;
REVOKE EXECUTE ON FUNCTION jinxed.worker_enrollment_token_create(
  uuid, uuid[], text, integer, text, text, text, text
) FROM jinxed_app;

REVOKE ALL ON FUNCTION jinxed.worker_enrollment_token_list_ext(uuid, uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION jinxed.worker_enrollment_token_list_ext(uuid, uuid) TO jinxed_app;

REVOKE ALL ON FUNCTION jinxed.worker_provider_connection_get(uuid, uuid, uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION jinxed.worker_provider_connection_get(uuid, uuid, uuid) TO jinxed_app;

RESET ROLE;
