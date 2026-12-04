-- 0020 (WP-06 review round 1, MAJOR 3): the operator's harness GRANT is the single source of truth.
-- 0001–0019 are not edited.
--
-- Before: lease_acquire (0018) gated on the worker's SELF-DECLARED capabilities->>'harness', while result provenance
-- was stamped from the operator-granted workers.harness (CHECK = 'fake', 0015) — a worker declaring `pi` was gated as
-- unverified but its results said {harness: fake, fake: true}.
-- Now:
--   * the grant can name a real adapter: worker_enrollment_tokens.harness / workers.harness IN
--     ('fake', 'pi', 'codex', 'claude-code'); real adapters are capability status `unverified` (ADR-0022);
--   * a token's grant is chosen at issuance by a project_owner/project_admin (6-argument
--     worker_enrollment_token_create; the API audits the grant); the 5-argument WP-05 form stays (grants `fake`) but
--     is no longer executable by the runtime role;
--   * worker_enroll refuses a declaration that differs from the grant (generic JX403);
--   * lease_acquire gates on the grant and refuses a worker whose declaration differs from it (42501);
--   * provenance is already stamped from workers.harness by the gateway (fake = grant is 'fake').

ALTER TABLE jinxed.worker_enrollment_tokens DROP CONSTRAINT worker_enrollment_tokens_harness_check,
  ADD CONSTRAINT worker_enrollment_tokens_harness_check CHECK (harness IN ('fake', 'pi', 'codex', 'claude-code'));
ALTER TABLE jinxed.workers DROP CONSTRAINT workers_harness_check,
  ADD CONSTRAINT workers_harness_check CHECK (harness IN ('fake', 'pi', 'codex', 'claude-code'));

SET ROLE jinxed_owner;
SET search_path = jinxed;

CREATE FUNCTION jinxed.worker_enrollment_token_create(p_org uuid, p_projects uuid[], p_tier text, p_ttl_seconds int,
                                                      p_token_hash text, p_harness text)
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
    -- every token (fake or real harness grant) needs project_owner/project_admin of every project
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
    IF p_harness IS NULL OR p_harness NOT IN ('fake', 'pi', 'codex', 'claude-code') THEN
      RAISE EXCEPTION 'invalid harness grant' USING ERRCODE = 'JX422';
    END IF;
    IF p_ttl_seconds IS NULL OR p_ttl_seconds < 60 OR p_ttl_seconds > 86400 THEN
      RAISE EXCEPTION 'enrollment token ttl out of range' USING ERRCODE = 'JX422';
    END IF;
    IF p_token_hash IS NULL OR p_token_hash !~ '^[0-9a-f]{64}$' THEN
      RAISE EXCEPTION 'invalid token hash' USING ERRCODE = 'JX422';
    END IF;
    exp := now() + make_interval(secs => p_ttl_seconds);
    INSERT INTO jinxed.worker_enrollment_tokens (organization_id, token_hash, project_ids, sandbox_tier, harness,
                                                  created_by, expires_at)
    VALUES (p_org, p_token_hash, (SELECT array_agg(DISTINCT x) FROM unnest(p_projects) x), p_tier, p_harness,
            jinxed.current_principal_id(), exp)
    RETURNING id INTO tid;
    RETURN QUERY SELECT tid, exp;
  END $$;

RESET ROLE;

ALTER FUNCTION jinxed.worker_enrollment_token_create(uuid, uuid[], text, int, text, text) OWNER TO jinxed_definer;
REVOKE EXECUTE ON FUNCTION jinxed.worker_enrollment_token_create(uuid, uuid[], text, int, text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION jinxed.worker_enrollment_token_create(uuid, uuid[], text, int, text, text) TO jinxed_app;
REVOKE EXECUTE ON FUNCTION jinxed.worker_enrollment_token_create(uuid, uuid[], text, int, text) FROM jinxed_app;

-- Redemption (replaces 0015; replaced as the migration owner so the definer ownership is kept).
CREATE OR REPLACE FUNCTION jinxed.worker_enroll(p_token_hash text, p_name text, p_capabilities jsonb,
                                                p_session_hash text, p_session_ttl int)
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
    -- WP-06 round 1 (MAJOR 3): the worker's declared harness must equal the operator's grant on the token (the grant
    -- is the single source of truth for gating and provenance). Same generic refusal.
    IF COALESCE(p_capabilities ->> 'harness', '') IS DISTINCT FROM tok.harness THEN
      RAISE EXCEPTION 'enrollment refused' USING ERRCODE = 'JX403';
    END IF;
    -- Review round 1 (MAJOR 4): the issuer's authority is re-checked now, not only at issuance.
    IF NOT EXISTS (SELECT 1 FROM jinxed.org_memberships om
                   WHERE om.organization_id = tok.organization_id AND om.user_id = tok.created_by)
       OR EXISTS (SELECT 1 FROM unnest(tok.project_ids) x
                  WHERE NOT EXISTS (SELECT 1 FROM jinxed.project_memberships pm
                                    WHERE pm.organization_id = tok.organization_id AND pm.project_id = x
                                      AND pm.user_id = tok.created_by AND pm.revoked_at IS NULL
                                      AND pm.roles && ARRAY['project_owner', 'project_admin'])) THEN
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
    INSERT INTO jinxed.workers (id, organization_id, principal_id, name, sandbox_tier, harness, capabilities,
                                enrolled_by, last_heartbeat_at)
      VALUES (wid, tok.organization_id, pid, p_name, tok.sandbox_tier, tok.harness, p_capabilities, tok.created_by,
              now());
    INSERT INTO jinxed.worker_project_enrollments (organization_id, project_id, worker_id, created_by)
      SELECT tok.organization_id, x, wid, tok.created_by FROM unnest(projects) x;
    sexp := now() + make_interval(secs => p_session_ttl);
    INSERT INTO jinxed.worker_sessions (organization_id, worker_id, token_hash, expires_at, last_seen_at)
      VALUES (tok.organization_id, wid, p_session_hash, sexp, now()) RETURNING id INTO sid;
    UPDATE jinxed.worker_enrollment_tokens SET used_at = now(), used_by_worker = wid, version = version + 1
      WHERE id = tok.id;
    RETURN QUERY SELECT wid, pid, tok.organization_id, sid, sexp, projects, tok.sandbox_tier;
  END $$;

-- Lease claim (replaces 0018; replaced as the migration owner so the definer ownership is kept).
CREATE OR REPLACE FUNCTION jinxed.lease_acquire(p_org uuid, p_project uuid, p_task uuid, p_ttl_seconds int)
  RETURNS TABLE (o_task_id uuid, o_attempt_id uuid, o_attempt_no int, o_fencing_token bigint,
                 o_expires_at timestamptz, o_granted_actions text[])
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = jinxed, pg_temp AS $$
  DECLARE root record; n int; cand uuid; t record; a record; engaged boolean; wtier text; wid uuid; sys boolean;
          wfake boolean; wgrant text; wdecl text;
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
      -- WP-06 round 1 (MAJOR 3): gate on the operator GRANT (workers.harness, from the enrollment token), never on
      -- the worker's self-declaration alone; a declaration that differs from the grant is refused.
      SELECT x.sandbox_tier, x.harness, COALESCE(x.capabilities ->> 'harness', '') INTO wtier, wgrant, wdecl
        FROM jinxed.workers x WHERE x.id = wid;
      IF wdecl IS DISTINCT FROM wgrant THEN
        RAISE EXCEPTION 'worker harness declaration does not match its grant' USING ERRCODE = '42501';
      END IF;
      wfake := wgrant = 'fake';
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
        -- WP-06: an unverified (non-fake) harness never receives sensitive work
        AND (sys OR wfake IS TRUE
             OR jinxed.harness_unverified_task_ok(x.classification, x.risk_class, x.requested_capabilities, x.zone,
                                                  x.orchestration_role))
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
