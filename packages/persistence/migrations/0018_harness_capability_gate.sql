-- 0018 (WP-06): capability gating for real (non-fake) harnesses. 0001–0017 are not edited. Spec refs: §5.3
-- ("Capabilities stammen aus dokumentierter Schnittstelle und Contract-Tests, nicht aus Selbsteinschätzung"), §6.1,
-- §8.1 ("Capability `unverified` nie für sensible Aufgaben"), §18 WP-06 ("Adapter ohne sichere tool mediation für
-- sensible Tasks sperren"); ADR-0021 accepted gap (round 2) "Primary/Co bindings to unverified definitions are not
-- gated → revisit in WP-06"; ADR-0022.
--
-- A definition is EVIDENCED only when its capability_status is `fake` (the FakeHarness, covered by the repository's
-- contract tests). Every other status (today only `unverified`; there is no `tested`/`validated` status before live
-- G06 evidence exists — ADR-0022) is UNVERIFIED and may run only NON-SENSITIVE work:
--   classification public/internal, risk class low, no requested capabilities, execution zone A, and no
--   orchestration / reviewer role (Primary, Co, blind/adversarial reviewer, security analyst).
-- Enforced in three places, all fail closed:
--   1. agent_instances (BEFORE INSERT): no Primary/Co/reviewer instance on an unverified definition
--      (orchestration_instances_ensure and agent_instance_allocate both insert here, so the profile binding and the
--      dynamic allocation are gated in the database, not only in the allocator).
--   2. tasks (BEFORE INSERT): a task bound to an agent instance of an unverified definition must be non-sensitive
--      (the allocator's CAPABILITY_UNVERIFIED rule, now re-checked by the DB with the step's real attributes).
--   3. jinxed.lease_acquire (replaces 0014): a worker whose enrolled harness is not the fake harness (or that declared
--      none) leases only non-sensitive tasks. The enrolled harness is the worker's declaration at enrollment
--      (operator infrastructure, ADR-0020); the worker additionally refuses sensitive briefs itself (WorkerAgent gate).

SET ROLE jinxed_owner;
SET search_path = jinxed;

-- Roles that are sensitive by themselves (planning, plan review, independent verification).
CREATE FUNCTION jinxed.harness_sensitive_role(p_role text) RETURNS boolean
  LANGUAGE sql IMMUTABLE SET search_path = jinxed, pg_temp AS $$
    SELECT p_role IS NOT NULL AND p_role IN ('primary_orchestrator', 'co_orchestrator', 'blind_reviewer',
                                             'adversarial_reviewer', 'security_analyst')
  $$;

-- True when a task with these attributes may run on an UNVERIFIED harness.
CREATE FUNCTION jinxed.harness_unverified_task_ok(p_classification text, p_risk text, p_caps text[], p_zone text,
                                                  p_role text) RETURNS boolean
  LANGUAGE sql IMMUTABLE SET search_path = jinxed, pg_temp AS $$
    SELECT COALESCE(p_classification IN ('public', 'internal') AND p_risk = 'low'
                    AND cardinality(COALESCE(p_caps, '{}')) = 0 AND p_zone = 'A_EXECUTION'
                    AND NOT jinxed.harness_sensitive_role(p_role), false)
  $$;

-- Fake harness labels of profile bindings (instances without an assigned definition carry the binding's label).
CREATE FUNCTION jinxed.harness_label_is_fake(p_harness text) RETURNS boolean
  LANGUAGE sql IMMUTABLE SET search_path = jinxed, pg_temp AS $$
    SELECT COALESCE(p_harness IN ('fake', 'fake-harness', 'jinxed-fake-harness'), false)
  $$;

-- Capability status of a definition (definer read, own organization only; NULL when not visible → unverified).
CREATE FUNCTION jinxed.agent_definition_status_internal(p_org uuid, p_definition uuid) RETURNS text
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = jinxed, pg_temp AS $$
    SELECT d.capability_status FROM jinxed.agent_definitions d
      WHERE d.organization_id = p_org AND d.id = p_definition
  $$;

-- 1. No orchestration / reviewer instance on an unverified definition.
CREATE FUNCTION jinxed.agent_instances_capability_gate() RETURNS trigger
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = jinxed, pg_temp AS $$
  BEGIN
    IF NEW.status = 'ACTIVE' AND jinxed.harness_sensitive_role(NEW.role)
       AND COALESCE(CASE WHEN NEW.agent_definition_id IS NULL THEN jinxed.harness_label_is_fake(NEW.harness)
                         ELSE jinxed.agent_definition_status_internal(NEW.organization_id, NEW.agent_definition_id)
                              = 'fake' END, false) IS NOT TRUE THEN
      RAISE EXCEPTION 'CAPABILITY_UNVERIFIED: role % requires an evidenced harness', NEW.role
        USING ERRCODE = 'JX409';
    END IF;
    RETURN NEW;
  END $$;
CREATE TRIGGER agent_instances_capability_gate BEFORE INSERT ON jinxed.agent_instances
  FOR EACH ROW EXECUTE FUNCTION jinxed.agent_instances_capability_gate();

-- 2. Tasks bound to an instance of an unverified definition must be non-sensitive.
CREATE FUNCTION jinxed.tasks_capability_gate() RETURNS trigger
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = jinxed, pg_temp AS $$
  DECLARE i record; st text;
  BEGIN
    IF NEW.agent_instance_id IS NULL THEN
      RETURN NEW;
    END IF;
    SELECT x.harness, x.agent_definition_id INTO i FROM jinxed.agent_instances x
      WHERE x.organization_id = NEW.organization_id AND x.project_id = NEW.project_id AND x.id = NEW.agent_instance_id;
    IF NOT FOUND THEN
      RETURN NEW; -- the composite FK / orchestration task guard refuse unknown instances
    END IF;
    st := CASE WHEN i.agent_definition_id IS NULL THEN CASE WHEN jinxed.harness_label_is_fake(i.harness) THEN 'fake' END
               ELSE jinxed.agent_definition_status_internal(NEW.organization_id, i.agent_definition_id) END;
    IF st IS DISTINCT FROM 'fake'
       AND NOT jinxed.harness_unverified_task_ok(NEW.classification, NEW.risk_class, NEW.requested_capabilities,
                                                 NEW.zone, NEW.orchestration_role) THEN
      RAISE EXCEPTION 'CAPABILITY_UNVERIFIED: sensitive task on an unverified harness' USING ERRCODE = 'JX409';
    END IF;
    RETURN NEW;
  END $$;
CREATE TRIGGER tasks_capability_gate BEFORE INSERT ON jinxed.tasks
  FOR EACH ROW EXECUTE FUNCTION jinxed.tasks_capability_gate();

RESET ROLE;

-- ---------------------------------------------------------------------------------------------------------------
-- 3. Lease claim (replaces 0014): unchanged except the harness condition (marked WP-06).
CREATE OR REPLACE FUNCTION jinxed.lease_acquire(p_org uuid, p_project uuid, p_task uuid, p_ttl_seconds int)
  RETURNS TABLE (o_task_id uuid, o_attempt_id uuid, o_attempt_no int, o_fencing_token bigint,
                 o_expires_at timestamptz, o_granted_actions text[])
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = jinxed, pg_temp AS $$
  DECLARE root record; n int; cand uuid; t record; a record; engaged boolean; wtier text; wid uuid; sys boolean;
          wfake boolean;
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
      -- WP-06: only a worker that enrolled with the FAKE harness counts as evidenced; anything else (a real, still
      -- unverified adapter, or no declaration at all) is unverified (fail closed).
      SELECT x.sandbox_tier, COALESCE(x.capabilities ->> 'harness', '') = 'fake' INTO wtier, wfake
        FROM jinxed.workers x WHERE x.id = wid;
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

-- ---------------------------------------------------------------------------------------------------------------
-- Ownership and EXECUTE rights
ALTER FUNCTION jinxed.agent_definition_status_internal(uuid, uuid) OWNER TO jinxed_definer;
ALTER FUNCTION jinxed.agent_instances_capability_gate() OWNER TO jinxed_definer;
ALTER FUNCTION jinxed.tasks_capability_gate() OWNER TO jinxed_definer;

REVOKE EXECUTE ON FUNCTION jinxed.agent_definition_status_internal(uuid, uuid),
  jinxed.agent_instances_capability_gate(), jinxed.tasks_capability_gate() FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION jinxed.harness_sensitive_role(text), jinxed.harness_label_is_fake(text),
  jinxed.harness_unverified_task_ok(text, text, text[], text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION jinxed.harness_sensitive_role(text), jinxed.harness_label_is_fake(text),
  jinxed.harness_unverified_task_ok(text, text, text[], text, text) TO jinxed_app, jinxed_definer;
