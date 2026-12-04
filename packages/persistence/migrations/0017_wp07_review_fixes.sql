-- 0017 (WP-07 review round 1): orchestration fixes. 0001–0016 are not edited. Spec refs: §5.1, §5.3, §7.2, §14,
-- §18 WP-07; ADR-0021 (round-1 amendments).
--
-- MAJOR 2  A Co verdict binds only while the Co instance is ACTIVE on the plan's profile revision AND that revision is
--          still the project's current valid one; APPROVED / MATERIALIZED likewise require the current revision (so
--          an escalation approval or a materialisation after a profile change is refused by the DB).
-- MAJOR 3  Instance quota and DEDICATED exclusivity are enforced on INSERT by a trigger that serialises per agent
--          definition (advisory xact lock, fresh snapshot after the lock) plus an exclusion constraint (one project per
--          ACTIVE DEDICATED definition; a DEDICATED definition may still serve several roles of the SAME project, so
--          a plain unique index on the definition would be too strict). orchestration_instances_ensure locks the
--          definitions it binds (sorted, after the project lock — same order as agent_instance_allocate).
-- MINOR    Orchestration roles other than the Primary request are system-only; a Primary request's profile revision
--          must equal its instance's; the profile binding harness must equal the assigned definition's harness; a
--          RETIRED definition is never reused; agent definitions can be retired (definer, owner/admin, If-Match).
-- MINOR    Fair, starvation-free orchestration scheduling: per-request work state (failures, backoff, last
--          processed) and per-project tick rotation; waiting requests (ESCALATED, NEEDS_INPUT with open questions,
--          Co review still running) are not selected; obsolete plans/Co tasks are swept.

CREATE EXTENSION IF NOT EXISTS btree_gist SCHEMA public;

SET ROLE jinxed_owner;
SET search_path = jinxed;

-- ---------------------------------------------------------------------------------------------------------------
-- Current valid profile revision (NULL when the latest revision is invalid or absent). Invoker rights: callers see
-- only what their own RLS allows.
CREATE FUNCTION jinxed.orchestration_current_revision(p_org uuid, p_project uuid) RETURNS int
  LANGUAGE sql STABLE SET search_path = jinxed, pg_temp AS $$
  SELECT CASE WHEN op.valid THEN op.revision END FROM jinxed.orchestration_profiles op
    WHERE op.organization_id = p_org AND op.project_id = p_project ORDER BY op.revision DESC LIMIT 1
$$;

-- ---------------------------------------------------------------------------------------------------------------
-- Per-request work state and per-project rotation (system principal only).
CREATE TABLE jinxed.orchestration_work (
  request_task_id uuid PRIMARY KEY,
  organization_id uuid NOT NULL,
  project_id uuid NOT NULL,
  failures int NOT NULL DEFAULT 0 CHECK (failures BETWEEN 0 AND 1000),
  last_error text CHECK (last_error IS NULL OR last_error ~ '^[A-Za-z0-9_.:-]{1,64}$'),
  last_processed_at timestamptz,
  next_attempt_at timestamptz,
  updated_at timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (organization_id, project_id, request_task_id) REFERENCES jinxed.tasks(organization_id, project_id, id)
);
ALTER TABLE jinxed.orchestration_work ENABLE ROW LEVEL SECURITY;
ALTER TABLE jinxed.orchestration_work FORCE ROW LEVEL SECURITY;
CREATE POLICY orchestration_work_read ON jinxed.orchestration_work FOR SELECT TO jinxed_app
  USING (jinxed.project_in_scope(organization_id, project_id) AND jinxed.caller_is_system());
CREATE POLICY orchestration_work_insert ON jinxed.orchestration_work FOR INSERT TO jinxed_app
  WITH CHECK (jinxed.project_in_scope(organization_id, project_id) AND jinxed.caller_is_system());
CREATE POLICY orchestration_work_update ON jinxed.orchestration_work FOR UPDATE TO jinxed_app
  USING (jinxed.project_in_scope(organization_id, project_id) AND jinxed.caller_is_system())
  WITH CHECK (jinxed.project_in_scope(organization_id, project_id) AND jinxed.caller_is_system());

CREATE TABLE jinxed.orchestration_project_ticks (
  organization_id uuid NOT NULL,
  project_id uuid PRIMARY KEY,
  last_tick_at timestamptz NOT NULL,
  FOREIGN KEY (organization_id, project_id) REFERENCES jinxed.projects(organization_id, id)
);
ALTER TABLE jinxed.orchestration_project_ticks ENABLE ROW LEVEL SECURITY;
ALTER TABLE jinxed.orchestration_project_ticks FORCE ROW LEVEL SECURITY;
CREATE POLICY orchestration_project_ticks_read ON jinxed.orchestration_project_ticks FOR SELECT TO jinxed_app
  USING (jinxed.project_in_scope(organization_id, project_id) AND jinxed.caller_is_system());
CREATE POLICY orchestration_project_ticks_insert ON jinxed.orchestration_project_ticks FOR INSERT TO jinxed_app
  WITH CHECK (jinxed.project_in_scope(organization_id, project_id) AND jinxed.caller_is_system());
CREATE POLICY orchestration_project_ticks_update ON jinxed.orchestration_project_ticks FOR UPDATE TO jinxed_app
  USING (jinxed.project_in_scope(organization_id, project_id) AND jinxed.caller_is_system())
  WITH CHECK (jinxed.project_in_scope(organization_id, project_id) AND jinxed.caller_is_system());

-- A primary request waits for someone else (no orchestration work): its plan is ESCALATED (human decision), asks
-- questions that are still open, or is under a Co review that has not reported yet. Invoker rights.
CREATE FUNCTION jinxed.orchestration_request_waiting(p_org uuid, p_project uuid, p_task uuid) RETURNS boolean
  LANGUAGE sql STABLE SET search_path = jinxed, pg_temp AS $$
  SELECT EXISTS (
    SELECT 1 FROM jinxed.orchestration_plans p
    WHERE p.organization_id = p_org AND p.project_id = p_project AND p.request_task_id = p_task
      AND p.profile_revision IS NOT DISTINCT FROM jinxed.orchestration_current_revision(p_org, p_project)
      AND (p.status = 'ESCALATED'
           OR (p.status = 'NEEDS_INPUT' AND EXISTS (
                 SELECT 1 FROM jinxed.orchestration_questions q
                 WHERE q.organization_id = p_org AND q.project_id = p_project AND q.plan_id = p.id
                   AND q.status = 'OPEN'))
           OR (p.status = 'UNDER_REVIEW' AND EXISTS (
                 SELECT 1 FROM jinxed.tasks c
                 WHERE c.organization_id = p_org AND c.project_id = p_project AND c.id = p.co_task_id
                   AND c.state NOT IN ('VERIFYING', 'FAILED', 'TIMED_OUT', 'CANCELLED', 'COMPLETED')))))
$$;

-- ---------------------------------------------------------------------------------------------------------------
-- MAJOR 3: quota + DEDICATED exclusivity at the row level, serialised per definition.
ALTER TABLE jinxed.agent_instances ADD CONSTRAINT agent_instances_dedicated_one_project
  EXCLUDE USING gist (agent_definition_id WITH =, project_id WITH <>)
  WHERE (status = 'ACTIVE' AND assignment_mode = 'DEDICATED' AND agent_definition_id IS NOT NULL);

CREATE FUNCTION jinxed.agent_instances_guard() RETURNS trigger
  LANGUAGE plpgsql SET search_path = jinxed, pg_temp AS $$
  DECLARE d record; n int;
  BEGIN
    IF TG_OP = 'UPDATE' THEN
      IF OLD.status = 'RETIRED' AND NEW.status <> 'RETIRED' THEN
        RAISE EXCEPTION 'a retired agent instance cannot be reactivated' USING ERRCODE = 'JX409';
      END IF;
      RETURN NEW;
    END IF;
    IF NEW.status <> 'ACTIVE' OR NEW.agent_definition_id IS NULL THEN
      RETURN NEW;
    END IF;
    -- Serialise every instance creation of this definition; the queries below run after the lock with a fresh
    -- snapshot (READ COMMITTED, volatile function), so a concurrent creator's committed row is always counted.
    PERFORM pg_advisory_xact_lock(hashtextextended('agent-definition:' || NEW.agent_definition_id::text, 0));
    SELECT x.status, x.max_instances INTO d FROM jinxed.agent_definitions x
      WHERE x.organization_id = NEW.organization_id AND x.id = NEW.agent_definition_id;
    IF NOT FOUND OR d.status <> 'ACTIVE' THEN
      RAISE EXCEPTION 'agent definition unavailable' USING ERRCODE = 'JX409';
    END IF;
    SELECT count(*) INTO n FROM jinxed.agent_instances i
      WHERE i.agent_definition_id = NEW.agent_definition_id AND i.status = 'ACTIVE';
    IF n >= d.max_instances THEN
      RAISE EXCEPTION 'agent definition instance quota exhausted' USING ERRCODE = 'JX409';
    END IF;
    IF EXISTS (SELECT 1 FROM jinxed.agent_instances i
               WHERE i.agent_definition_id = NEW.agent_definition_id AND i.status = 'ACTIVE'
                 AND (i.organization_id, i.project_id) <> (NEW.organization_id, NEW.project_id)
                 AND (NEW.assignment_mode = 'DEDICATED' OR i.assignment_mode = 'DEDICATED')) THEN
      RAISE EXCEPTION 'dedicated agent definition is bound to another project' USING ERRCODE = 'JX409';
    END IF;
    RETURN NEW;
  END $$;
CREATE TRIGGER agent_instances_guard BEFORE INSERT OR UPDATE ON jinxed.agent_instances
  FOR EACH ROW EXECUTE FUNCTION jinxed.agent_instances_guard();

RESET ROLE;

-- ---------------------------------------------------------------------------------------------------------------
-- MINOR: task guard — only the Primary request may be created outside the system path; its revision = instance's.
CREATE OR REPLACE FUNCTION jinxed.tasks_orchestration_guard() RETURNS trigger
  LANGUAGE plpgsql SET search_path = jinxed, pg_temp AS $$
  DECLARE inst record; subj record;
  BEGIN
    IF NEW.orchestration_role IS NULL AND NEW.plan_id IS NULL AND NEW.agent_instance_id IS NULL
       AND NEW.profile_revision IS NULL THEN
      RETURN NEW;
    END IF;
    IF NEW.orchestration_role IS NULL THEN
      RAISE EXCEPTION 'orchestration columns require an orchestration role' USING ERRCODE = 'JX409';
    END IF;
    -- Every orchestration task except the Primary planning request (co reviews, plan steps, routed roles) is
    -- created by the orchestration service (system principal) only.
    IF (NEW.orchestration_role <> 'primary_orchestrator' OR NEW.plan_id IS NOT NULL)
       AND NOT jinxed.caller_is_system() THEN
      RAISE EXCEPTION 'orchestration tasks are created by the orchestration service only' USING ERRCODE = '42501';
    END IF;
    SELECT i.role, i.status, i.profile_revision INTO inst FROM jinxed.agent_instances i
      WHERE i.organization_id = NEW.organization_id AND i.project_id = NEW.project_id
        AND i.id = NEW.agent_instance_id;
    IF NOT FOUND OR inst.status <> 'ACTIVE' OR inst.role IS DISTINCT FROM NEW.orchestration_role THEN
      RAISE EXCEPTION 'task role does not match an active agent instance of the project' USING ERRCODE = 'JX409';
    END IF;
    IF NEW.orchestration_role = 'primary_orchestrator' THEN
      IF NEW.parent_task_id IS NOT NULL OR NEW.zone <> 'A_EXECUTION' OR NEW.plan_id IS NOT NULL
         OR NEW.profile_revision IS DISTINCT FROM inst.profile_revision THEN
        RAISE EXCEPTION 'invalid primary orchestration request task' USING ERRCODE = 'JX409';
      END IF;
    ELSIF NEW.orchestration_role = 'co_orchestrator' THEN
      SELECT t.orchestration_role INTO subj FROM jinxed.tasks t
        WHERE t.organization_id = NEW.organization_id AND t.project_id = NEW.project_id
          AND t.id = NEW.verification_subject_id;
      IF NEW.parent_task_id IS NOT NULL OR NEW.zone <> 'B_BLIND' OR NOT FOUND
         OR subj.orchestration_role IS DISTINCT FROM 'primary_orchestrator'
         OR NEW.profile_revision IS DISTINCT FROM inst.profile_revision THEN
        RAISE EXCEPTION 'invalid co-orchestrator review task' USING ERRCODE = 'JX409';
      END IF;
    ELSIF NEW.plan_id IS NULL THEN
      RAISE EXCEPTION 'routed roles are created from an approved plan only' USING ERRCODE = 'JX409';
    END IF;
    RETURN NEW;
  END $$;

-- MAJOR 2: plan status machine — APPROVED/MATERIALIZED only on the current valid profile revision.
CREATE OR REPLACE FUNCTION jinxed.orchestration_plans_guard() RETURNS trigger
  LANGUAGE plpgsql SET search_path = jinxed, pg_temp AS $$
  DECLARE rv record;
  BEGIN
    IF NEW.version <> OLD.version + 1 THEN
      RAISE EXCEPTION 'plan version must increase by one' USING ERRCODE = 'JX409';
    END IF;
    IF NEW.id <> OLD.id OR NEW.organization_id <> OLD.organization_id OR NEW.project_id <> OLD.project_id
       OR NEW.request_task_id <> OLD.request_task_id OR NEW.round <> OLD.round
       OR NEW.source_attempt_id <> OLD.source_attempt_id OR NEW.primary_instance_id <> OLD.primary_instance_id
       OR NEW.primary_session_id <> OLD.primary_session_id OR NEW.profile_revision <> OLD.profile_revision
       OR NEW.kind <> OLD.kind OR NEW.plan IS DISTINCT FROM OLD.plan OR NEW.plan_hash IS DISTINCT FROM OLD.plan_hash
       OR NEW.proposal_digest <> OLD.proposal_digest OR NEW.co_task_id IS DISTINCT FROM OLD.co_task_id
       OR NEW.co_instance_id IS DISTINCT FROM OLD.co_instance_id
       OR NEW.co_session_id IS DISTINCT FROM OLD.co_session_id
       OR NEW.created_by <> OLD.created_by OR NEW.created_at <> OLD.created_at THEN
      RAISE EXCEPTION 'immutable plan column changed' USING ERRCODE = 'JX409';
    END IF;
    IF NEW.status = OLD.status THEN
      RAISE EXCEPTION 'plan status must change' USING ERRCODE = 'JX409';
    END IF;
    IF NOT ((OLD.status = 'NEEDS_INPUT' AND NEW.status IN ('ANSWERED', 'CANCELLED'))
         OR (OLD.status = 'UNDER_REVIEW' AND NEW.status IN ('APPROVED', 'VETOED', 'ESCALATED', 'CANCELLED'))
         OR (OLD.status = 'ESCALATED' AND NEW.status IN ('APPROVED', 'VETOED', 'CANCELLED'))
         OR (OLD.status = 'APPROVED' AND NEW.status IN ('MATERIALIZED', 'CANCELLED'))) THEN
      RAISE EXCEPTION 'plan transition % -> % is not allowed', OLD.status, NEW.status USING ERRCODE = 'JX409';
    END IF;
    IF NEW.status IN ('APPROVED', 'MATERIALIZED')
       AND jinxed.orchestration_current_revision(NEW.organization_id, NEW.project_id)
           IS DISTINCT FROM NEW.profile_revision THEN
      RAISE EXCEPTION 'the orchestration profile changed since the plan was proposed' USING ERRCODE = 'JX409';
    END IF;
    IF OLD.status = 'UNDER_REVIEW' AND NEW.status IN ('APPROVED', 'VETOED') THEN
      SELECT r.decision INTO rv FROM jinxed.plan_reviews r
        WHERE r.organization_id = NEW.organization_id AND r.project_id = NEW.project_id AND r.plan_id = NEW.id
          AND r.plan_hash = NEW.plan_hash AND r.co_task_id = NEW.co_task_id
          AND r.reviewer_instance_id = NEW.co_instance_id AND r.reviewer_session_id = NEW.co_session_id;
      IF NOT FOUND OR rv.decision <> (CASE NEW.status WHEN 'APPROVED' THEN 'APPROVE' ELSE 'VETO' END) THEN
        RAISE EXCEPTION 'plan review decision requires the bound co-orchestrator verdict' USING ERRCODE = 'JX409';
      END IF;
      IF NEW.decided_by IS NOT NULL THEN
        RAISE EXCEPTION 'a co-orchestrator decision carries no human decider' USING ERRCODE = 'JX409';
      END IF;
    ELSIF OLD.status = 'ESCALATED' AND NEW.status IN ('APPROVED', 'VETOED') THEN
      IF NEW.decided_by IS DISTINCT FROM jinxed.current_principal_id() OR NOT jinxed.caller_is_human()
         OR NOT (jinxed.caller_project_roles(NEW.organization_id, NEW.project_id)
                 && ARRAY['project_owner', 'project_admin']) OR NEW.decided_at IS NULL THEN
        RAISE EXCEPTION 'escalated plans are decided by a human project owner/admin' USING ERRCODE = '42501';
      END IF;
    ELSIF NEW.decided_by IS DISTINCT FROM OLD.decided_by OR NEW.decided_at IS DISTINCT FROM OLD.decided_at THEN
      RAISE EXCEPTION 'decision columns change only with a human escalation decision' USING ERRCODE = 'JX409';
    END IF;
    NEW.updated_at := now();
    RETURN NEW;
  END $$;

-- MAJOR 2: a verdict binds only from the ACTIVE Co instance of the plan's (still current) profile revision.
CREATE OR REPLACE FUNCTION jinxed.plan_reviews_bind() RETURNS trigger
  LANGUAGE plpgsql SET search_path = jinxed, pg_temp AS $$
  DECLARE p record; a record; ci record;
  BEGIN
    IF NOT jinxed.caller_is_system() THEN
      RAISE EXCEPTION 'reviews are recorded by the orchestration service only' USING ERRCODE = '42501';
    END IF;
    SELECT pl.status, pl.plan_hash, pl.co_task_id, pl.co_instance_id, pl.co_session_id, pl.request_task_id,
           pl.profile_revision
      INTO p FROM jinxed.orchestration_plans pl
      WHERE pl.organization_id = NEW.organization_id AND pl.project_id = NEW.project_id AND pl.id = NEW.plan_id
      FOR UPDATE;
    IF NOT FOUND OR p.status <> 'UNDER_REVIEW' OR p.plan_hash <> NEW.plan_hash OR p.co_task_id <> NEW.co_task_id
       OR p.co_instance_id <> NEW.reviewer_instance_id OR p.co_session_id <> NEW.reviewer_session_id THEN
      RAISE EXCEPTION 'review is not bound to the plan under review' USING ERRCODE = 'JX409';
    END IF;
    SELECT i.status, i.profile_revision, i.role INTO ci FROM jinxed.agent_instances i
      WHERE i.organization_id = NEW.organization_id AND i.project_id = NEW.project_id
        AND i.id = NEW.reviewer_instance_id;
    IF NOT FOUND OR ci.status <> 'ACTIVE' OR ci.role <> 'co_orchestrator'
       OR ci.profile_revision <> p.profile_revision
       OR jinxed.orchestration_current_revision(NEW.organization_id, NEW.project_id)
          IS DISTINCT FROM p.profile_revision THEN
      RAISE EXCEPTION 'the co-orchestrator is not active on the plan''s current profile revision' USING ERRCODE = 'JX409';
    END IF;
    SELECT x.holder_id, x.status INTO a FROM jinxed.task_attempts x JOIN jinxed.tasks t
        ON t.organization_id = x.organization_id AND t.project_id = x.project_id AND t.id = x.task_id
      WHERE x.organization_id = NEW.organization_id AND x.project_id = NEW.project_id AND x.id = NEW.co_attempt_id
        AND x.task_id = NEW.co_task_id AND t.orchestration_role = 'co_orchestrator';
    IF NOT FOUND OR a.status <> 'SUCCEEDED' THEN
      RAISE EXCEPTION 'review must come from a succeeded co-review attempt' USING ERRCODE = 'JX409';
    END IF;
    IF EXISTS (SELECT 1 FROM jinxed.task_attempts y
               WHERE y.organization_id = NEW.organization_id AND y.project_id = NEW.project_id
                 AND y.task_id = p.request_task_id AND y.holder_id = a.holder_id) THEN
      RAISE EXCEPTION 'the co-orchestrator review ran on the planning principal' USING ERRCODE = 'JX409';
    END IF;
    RETURN NEW;
  END $$;

-- MAJOR 3 + MINOR (harness, retired definitions): instances for the current profile revision.
CREATE OR REPLACE FUNCTION jinxed.orchestration_instances_ensure(p_org uuid, p_project uuid)
  RETURNS TABLE (o_role text, o_instance_id uuid, o_principal_id uuid, o_profile_revision int)
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = jinxed, pg_temp AS $$
  DECLARE prof record; r text; b jsonb; asg record; def record; def_id uuid; asg_mode text; cur record; iid uuid;
          pid uuid; independent boolean; n int; lk record;
  BEGIN
    IF NOT jinxed.project_in_scope(p_org, p_project) THEN
      RAISE EXCEPTION 'not found' USING ERRCODE = 'JX404';
    END IF;
    IF NOT (jinxed.caller_is_system() OR (jinxed.caller_is_human() AND jinxed.caller_is_task_writer(p_org, p_project))) THEN
      RAISE EXCEPTION 'orchestration instances require the system principal or a task writer' USING ERRCODE = '42501';
    END IF;
    -- Lock order: project, then the bound definitions sorted by id (agent_instance_allocate / the instance trigger
    -- take only definition locks), so quota and DEDICATED checks across projects are serialised per definition.
    PERFORM pg_advisory_xact_lock(hashtextextended('orchestration-instances:' || p_project::text, 0));
    FOR lk IN SELECT DISTINCT d.id FROM jinxed.agent_assignments a JOIN jinxed.agent_definitions d
                ON d.organization_id = a.organization_id AND d.ref = a.agent_definition_ref
              WHERE a.organization_id = p_org AND a.project_id = p_project AND a.status = 'ACTIVE'
                AND a.role IN ('primary_orchestrator', 'co_orchestrator')
              ORDER BY d.id LOOP
      PERFORM pg_advisory_xact_lock(hashtextextended('agent-definition:' || lk.id::text, 0));
    END LOOP;
    IF NOT EXISTS (SELECT 1 FROM jinxed.projects p WHERE p.organization_id = p_org AND p.id = p_project
                     AND p.lifecycle = 'ACTIVE') THEN
      RAISE EXCEPTION 'project is not active' USING ERRCODE = 'JX409';
    END IF;
    SELECT op.revision, op.kind, op.config, op.valid INTO prof FROM jinxed.orchestration_profiles op
      WHERE op.organization_id = p_org AND op.project_id = p_project ORDER BY op.revision DESC LIMIT 1;
    IF NOT FOUND OR NOT prof.valid OR jsonb_typeof(prof.config -> 'primary') <> 'object'
       OR jsonb_typeof(prof.config -> 'coOrchestrator') <> 'object' THEN
      RAISE EXCEPTION 'a valid orchestration profile is required' USING ERRCODE = 'JX409';
    END IF;
    independent := prof.kind IN ('security', 'release')
                   OR COALESCE((prof.config -> 'allocation' ->> 'requireIndependentCoFamily')::boolean, false);
    IF independent AND prof.config -> 'primary' ->> 'modelFamily' = prof.config -> 'coOrchestrator' ->> 'modelFamily' THEN
      RAISE EXCEPTION 'co-orchestrator must use a different model family' USING ERRCODE = 'JX409';
    END IF;
    FOREACH r IN ARRAY ARRAY['primary_orchestrator', 'co_orchestrator'] LOOP
      b := prof.config -> CASE r WHEN 'primary_orchestrator' THEN 'primary' ELSE 'coOrchestrator' END;
      SELECT i.id, i.principal_id, i.profile_revision, i.agent_definition_id,
             (SELECT d.status FROM jinxed.agent_definitions d WHERE d.id = i.agent_definition_id) AS def_status
        INTO cur FROM jinxed.agent_instances i
        WHERE i.organization_id = p_org AND i.project_id = p_project AND i.role = r AND i.status = 'ACTIVE'
        FOR UPDATE OF i;
      IF FOUND AND cur.profile_revision = prof.revision
         AND (cur.agent_definition_id IS NULL OR cur.def_status = 'ACTIVE') THEN
        o_role := r; o_instance_id := cur.id; o_principal_id := cur.principal_id; o_profile_revision := prof.revision;
        RETURN NEXT;
        CONTINUE;
      END IF;
      IF FOUND THEN
        UPDATE jinxed.agent_instances SET status = 'RETIRED', retired_at = now(), version = version + 1
          WHERE id = cur.id;
      END IF;
      def_id := NULL;
      asg_mode := NULL;
      SELECT a.mode, a.agent_definition_ref INTO asg FROM jinxed.agent_assignments a
        WHERE a.organization_id = p_org AND a.project_id = p_project AND a.role = r AND a.status = 'ACTIVE'
        ORDER BY a.created_at DESC, a.id DESC LIMIT 1;
      IF FOUND THEN asg_mode := asg.mode; END IF;
      IF asg_mode IS NOT NULL AND asg.agent_definition_ref IS NOT NULL THEN
        SELECT d.id, d.harness, d.model_family, d.max_instances, d.status INTO def FROM jinxed.agent_definitions d
          WHERE d.organization_id = p_org AND d.ref = asg.agent_definition_ref;
        IF NOT FOUND OR def.status <> 'ACTIVE' THEN
          RAISE EXCEPTION 'assigned agent definition is unavailable' USING ERRCODE = 'JX409';
        END IF;
        IF def.model_family <> b ->> 'modelFamily' OR def.harness <> b ->> 'harness' THEN
          RAISE EXCEPTION 'profile binding does not match the assigned agent definition' USING ERRCODE = 'JX409';
        END IF;
        SELECT count(*) INTO n FROM jinxed.agent_instances i WHERE i.agent_definition_id = def.id AND i.status = 'ACTIVE';
        IF n >= def.max_instances THEN
          RAISE EXCEPTION 'agent definition instance quota exhausted' USING ERRCODE = 'JX409';
        END IF;
        IF EXISTS (
             SELECT 1 FROM jinxed.agent_instances i WHERE i.agent_definition_id = def.id AND i.status = 'ACTIVE'
               AND (i.organization_id, i.project_id) <> (p_org, p_project)
               AND (asg_mode = 'DEDICATED' OR i.assignment_mode = 'DEDICATED')) THEN
          RAISE EXCEPTION 'dedicated agent definition is bound to another project' USING ERRCODE = 'JX409';
        END IF;
        def_id := def.id;
      ELSIF asg_mode = 'DYNAMIC' THEN
        RAISE EXCEPTION 'orchestrator roles need a configured (dedicated or shared) binding' USING ERRCODE = 'JX409';
      END IF;
      iid := gen_random_uuid();
      pid := gen_random_uuid();
      INSERT INTO jinxed.users (id, external_subject, issuer, display_name, kind)
        VALUES (pid, 'instance:' || iid::text, 'jinxed:agent-instance', r || ' instance', 'agent');
      INSERT INTO jinxed.agent_instances (id, organization_id, project_id, role, assignment_mode, agent_definition_id,
                                          principal_id, harness, model_family, profile_revision)
        VALUES (iid, p_org, p_project, r, COALESCE(asg_mode, 'DEDICATED'), def_id, pid, b ->> 'harness',
                b ->> 'modelFamily', prof.revision);
      o_role := r; o_instance_id := iid; o_principal_id := pid; o_profile_revision := prof.revision;
      RETURN NEXT;
    END LOOP;
  END $$;

-- MINOR: retire an agent definition (org owner/admin, optimistic version). Existing instances keep running; the
-- instance trigger and the definers never create or reuse instances of a RETIRED definition.
SET ROLE jinxed_owner;
CREATE FUNCTION jinxed.agent_definition_retire(p_org uuid, p_definition uuid, p_expected_version int) RETURNS int
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = jinxed, pg_temp AS $$
  DECLARE d record; v int;
  BEGIN
    IF jinxed.current_org_id() IS DISTINCT FROM p_org OR NOT jinxed.caller_is_human()
       OR NOT (COALESCE(jinxed.caller_org_roles(p_org), '{}') && ARRAY['org_owner', 'org_admin']) THEN
      RAISE EXCEPTION 'agent definitions are retired by an org owner/admin' USING ERRCODE = '42501';
    END IF;
    PERFORM pg_advisory_xact_lock(hashtextextended('agent-definition:' || p_definition::text, 0));
    SELECT x.status, x.version INTO d FROM jinxed.agent_definitions x
      WHERE x.organization_id = p_org AND x.id = p_definition FOR UPDATE;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'not found' USING ERRCODE = 'JX404';
    END IF;
    IF d.version <> p_expected_version THEN
      RAISE EXCEPTION 'stale agent definition version' USING ERRCODE = 'JX409';
    END IF;
    IF d.status <> 'ACTIVE' THEN
      RAISE EXCEPTION 'agent definition is already retired' USING ERRCODE = 'JX409';
    END IF;
    UPDATE jinxed.agent_definitions SET status = 'RETIRED', version = version + 1
      WHERE organization_id = p_org AND id = p_definition RETURNING version INTO v;
    RETURN v;
  END $$;

-- MINOR (starvation): projects with orchestration work, least recently ticked first (round robin). Work = an
-- actionable Primary request (VERIFYING, not waiting, not in backoff), an open plan of a request that left
-- VERIFYING or of an outdated profile revision, or an open Co-review task whose plan is no longer under review.
RESET ROLE;
CREATE OR REPLACE FUNCTION jinxed.orchestration_due_projects(p_limit int)
  RETURNS TABLE (o_organization_id uuid, o_project_id uuid)
  LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = jinxed, pg_temp AS $$
  BEGIN
    IF NOT jinxed.caller_is_system() THEN
      RAISE EXCEPTION 'system principal required' USING ERRCODE = 'JX403';
    END IF;
    RETURN QUERY
      WITH work AS (
        SELECT t.organization_id AS org, t.project_id AS prj FROM jinxed.tasks t
          LEFT JOIN jinxed.orchestration_work w ON w.request_task_id = t.id
          WHERE t.orchestration_role = 'primary_orchestrator' AND t.state = 'VERIFYING'
            AND (w.next_attempt_at IS NULL OR w.next_attempt_at <= now())
            AND NOT jinxed.orchestration_request_waiting(t.organization_id, t.project_id, t.id)
        UNION
        SELECT p.organization_id, p.project_id FROM jinxed.orchestration_plans p JOIN jinxed.tasks t
            ON t.organization_id = p.organization_id AND t.project_id = p.project_id AND t.id = p.request_task_id
          WHERE p.status IN ('UNDER_REVIEW', 'ESCALATED', 'APPROVED', 'NEEDS_INPUT')
            AND (t.state <> 'VERIFYING'
                 OR p.profile_revision IS DISTINCT FROM jinxed.orchestration_current_revision(p.organization_id, p.project_id))
        UNION
        SELECT c.organization_id, c.project_id FROM jinxed.tasks c JOIN jinxed.orchestration_plans p
            ON p.organization_id = c.organization_id AND p.project_id = c.project_id AND p.co_task_id = c.id
          WHERE c.orchestration_role = 'co_orchestrator' AND p.status <> 'UNDER_REVIEW'
            AND c.state NOT IN ('COMPLETED', 'CANCELLED', 'FAILED', 'TIMED_OUT')
      )
      SELECT w.org, w.prj FROM work w
        JOIN jinxed.projects pr ON pr.organization_id = w.org AND pr.id = w.prj
        LEFT JOIN jinxed.orchestration_project_ticks k ON k.project_id = w.prj
        WHERE pr.lifecycle = 'ACTIVE'
          AND NOT COALESCE(jinxed.kill_switch_engaged_internal(w.org, w.prj), true)
        ORDER BY k.last_tick_at ASC NULLS FIRST, w.org, w.prj
        LIMIT GREATEST(1, LEAST(p_limit, 1000));
  END $$;

-- ---------------------------------------------------------------------------------------------------------------
-- Rights
GRANT SELECT ON jinxed.orchestration_work, jinxed.orchestration_project_ticks, jinxed.orchestration_questions
  TO jinxed_definer;
GRANT UPDATE (status, version) ON jinxed.agent_definitions TO jinxed_definer;
CREATE POLICY orchestration_work_definer ON jinxed.orchestration_work FOR SELECT TO jinxed_definer
  USING (jinxed.caller_is_system());
CREATE POLICY orchestration_project_ticks_definer ON jinxed.orchestration_project_ticks FOR SELECT TO jinxed_definer
  USING (jinxed.caller_is_system());
CREATE POLICY orchestration_questions_definer ON jinxed.orchestration_questions FOR SELECT TO jinxed_definer
  USING (jinxed.caller_is_system() OR jinxed.project_in_scope(organization_id, project_id));
CREATE POLICY orchestration_profiles_definer_system ON jinxed.orchestration_profiles FOR SELECT TO jinxed_definer
  USING (jinxed.caller_is_system());
CREATE POLICY agent_definitions_definer_retire ON jinxed.agent_definitions FOR UPDATE TO jinxed_definer
  USING (organization_id = jinxed.current_org_id()) WITH CHECK (organization_id = jinxed.current_org_id());

ALTER FUNCTION jinxed.agent_definition_retire(uuid, uuid, int) OWNER TO jinxed_definer;

REVOKE EXECUTE ON FUNCTION jinxed.orchestration_current_revision(uuid, uuid),
  jinxed.orchestration_request_waiting(uuid, uuid, uuid), jinxed.agent_instances_guard(),
  jinxed.agent_definition_retire(uuid, uuid, int) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION jinxed.orchestration_current_revision(uuid, uuid),
  jinxed.orchestration_request_waiting(uuid, uuid, uuid) TO jinxed_app, jinxed_definer;
GRANT EXECUTE ON FUNCTION jinxed.agent_definition_retire(uuid, uuid, int) TO jinxed_app;

GRANT SELECT, INSERT ON jinxed.orchestration_work, jinxed.orchestration_project_ticks TO jinxed_app;
GRANT UPDATE (failures, last_error, last_processed_at, next_attempt_at, updated_at) ON jinxed.orchestration_work
  TO jinxed_app;
GRANT UPDATE (last_tick_at) ON jinxed.orchestration_project_ticks TO jinxed_app;
