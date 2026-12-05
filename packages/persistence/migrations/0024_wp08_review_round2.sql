-- 0024 (WP-08 review round 2). 0001–0023 are not edited (frozen); functions are replaced here.
--
-- MAJOR — the input of a zone C/D verification task (adversarial brief: candidate summary, artifact refs, locked blind
--   checks; the arbiter's bundle) and of a Co plan review (the plan) exposes execution output / plan. The task API now
--   returns it only to the holder of the task's ACTIVE attempt and audits that read (`task.input_read`, resource
--   `task:<id>`); here such reads count like result reads: as an output read of the subject tree
--   (principals_read_subject_output_before → sawExecutionSolution, lease / assignment / lock rule) and as a plan
--   exposure (principals_read_tree_plan_before → sawExecutionPlan). The reader's own task is excluded.
-- MINOR — the 7-argument worker_enrollment_token_create is revoked from the runtime role (only the 8-argument form is
--   callable), and the token INSERT trigger honours the Co role grant GUC only inside a definer body (current_user =
--   jinxed_definer), never from a direct caller that set the GUC itself.
-- Plausible — no Co-Orchestrator worker enrolled: jinxed.verification_co_available lets the service escalate the run
--   (CO_UNAVAILABLE) instead of letting the arbitration task wait for its deadline.

SET ROLE jinxed_owner;
SET search_path = jinxed;

-- Is an ACTIVE Co-Orchestrator worker enrolled in the project (system only)?
CREATE FUNCTION jinxed.verification_co_available(p_org uuid, p_project uuid) RETURNS boolean
  LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = jinxed, pg_temp AS $$
  BEGIN
    IF NOT jinxed.caller_is_system() OR NOT jinxed.project_in_scope(p_org, p_project) THEN
      RAISE EXCEPTION 'not found' USING ERRCODE = 'JX404';
    END IF;
    RETURN EXISTS (
      SELECT 1 FROM jinxed.workers w JOIN jinxed.worker_project_enrollments e
        ON e.organization_id = w.organization_id AND e.worker_id = w.id
      WHERE w.organization_id = p_org AND e.project_id = p_project AND e.revoked_at IS NULL
        AND w.status = 'ACTIVE' AND w.serves_role = 'co_orchestrator');
  END $$;

RESET ROLE;

-- The token trigger: the role grant GUC counts only when the INSERT runs inside a definer body (the 8-argument
-- issuance); a caller that sets the GUC and inserts / calls any other path gets no role.
CREATE OR REPLACE FUNCTION jinxed.worker_enrollment_tokens_role() RETURNS trigger
  LANGUAGE plpgsql SET search_path = jinxed, pg_temp AS $$
  BEGIN
    IF TG_OP = 'INSERT' THEN
      NEW.serves_role := CASE WHEN current_user = 'jinxed_definer'
                              THEN NULLIF(current_setting('jinxed.serves_role_grant', true), '') END;
    ELSIF NEW.serves_role IS DISTINCT FROM OLD.serves_role THEN
      RAISE EXCEPTION 'role grant is immutable' USING ERRCODE = 'JX409';
    END IF;
    RETURN NEW;
  END $$;

-- The 8-argument issuance: the grant GUC is set for exactly the inner call and always cleared afterwards.
CREATE OR REPLACE FUNCTION jinxed.worker_enrollment_token_create(p_org uuid, p_projects uuid[], p_tier text,
                                                                p_ttl_seconds int, p_token_hash text, p_harness text,
                                                                p_model_family text, p_serves_role text)
  RETURNS TABLE (o_id uuid, o_expires_at timestamptz)
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = jinxed, pg_temp AS $$
  BEGIN
    IF p_serves_role IS NOT NULL AND p_serves_role <> 'co_orchestrator' THEN
      RAISE EXCEPTION 'invalid role grant' USING ERRCODE = 'JX422';
    END IF;
    PERFORM set_config('jinxed.serves_role_grant', COALESCE(p_serves_role, ''), true);
    RETURN QUERY SELECT * FROM jinxed.worker_enrollment_token_create(p_org, p_projects, p_tier, p_ttl_seconds,
                                                                     p_token_hash, p_harness, p_model_family);
    PERFORM set_config('jinxed.serves_role_grant', '', true);
  END $$;

-- Output reads of the subject tree: task results / artifact versions of the tree (0022) + inputs of zone C/D
-- verification work about the tree read by someone other than its attempt holder.
CREATE OR REPLACE FUNCTION jinxed.principals_read_subject_output_before(p_org uuid, p_project uuid,
                                                                        p_principals uuid[], p_subject uuid,
                                                                        p_before timestamptz) RETURNS boolean
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = jinxed, pg_temp AS $$
    WITH tree AS (SELECT unnest(jinxed.subject_tree(p_org, p_project, p_subject)) AS id)
    SELECT EXISTS (
      SELECT 1 FROM jinxed.audit_events e
      WHERE e.organization_id = p_org AND e.project_id = p_project AND e.actor_id = ANY (p_principals)
        AND e.decision = 'SUCCEEDED' AND e.occurred_at <= p_before
        AND ((e.action = 'task.result_read' AND e.resource_id IN (SELECT 'task:' || id::text FROM tree))
          OR (e.action = 'artifact.read' AND e.resource_id IN (
                SELECT 'artifact_version:' || v.id::text FROM jinxed.artifact_versions v
                JOIN jinxed.artifact_grants g ON g.organization_id = v.organization_id
                  AND g.project_id = v.project_id AND g.artifact_id = v.artifact_id
                JOIN jinxed.task_attempts a ON a.organization_id = g.organization_id
                  AND a.project_id = g.project_id AND a.id = g.session_id
                WHERE v.organization_id = p_org AND v.project_id = p_project
                  AND a.task_id IN (SELECT id FROM tree)))
          OR (e.action = 'task.input_read' AND e.resource_id IN (
                SELECT 'task:' || t.id::text FROM jinxed.tasks t
                WHERE t.organization_id = p_org AND t.project_id = p_project
                  AND t.verification_subject_id IN (SELECT id FROM tree)
                  AND t.zone IN ('C_ADVERSARIAL', 'D_ARBITRATION')
                  AND NOT EXISTS (SELECT 1 FROM jinxed.task_attempts a
                                  WHERE a.organization_id = t.organization_id AND a.project_id = t.project_id
                                    AND a.task_id = t.id AND a.holder_id = e.actor_id)))))
  $$;

-- Plan exposures (0023) + input reads of plan / adversarial / arbitration work about the tree.
CREATE OR REPLACE FUNCTION jinxed.principals_read_tree_plan_before(p_org uuid, p_project uuid, p_principals uuid[],
                                                                   p_subject uuid, p_before timestamptz)
  RETURNS boolean
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = jinxed, pg_temp AS $$
    WITH tree AS (SELECT unnest(jinxed.subject_tree(p_org, p_project, p_subject)) AS id)
    SELECT EXISTS (
      SELECT 1 FROM jinxed.audit_events e
      WHERE e.organization_id = p_org AND e.project_id = p_project AND e.actor_id = ANY (p_principals)
        AND e.decision = 'SUCCEEDED' AND e.occurred_at <= p_before
        AND ((e.action IN ('orchestration.plan_read', 'orchestration.question_read')
              AND e.resource_id IN (SELECT 'task:' || id::text FROM tree))
          OR (e.action = 'orchestration.plan_decide' AND e.resource_id IN (
                SELECT 'orchestration_plan:' || p.id::text FROM jinxed.orchestration_plans p
                WHERE p.organization_id = p_org AND p.project_id = p_project
                  AND p.request_task_id IN (SELECT id FROM tree)))
          OR (e.action = 'orchestration.question_answer' AND e.resource_id IN (
                SELECT 'orchestration_question:' || q.id::text FROM jinxed.orchestration_questions q
                WHERE q.organization_id = p_org AND q.project_id = p_project
                  AND q.request_task_id IN (SELECT id FROM tree)))
          OR (e.action IN ('task.result_read', 'task.input_read') AND e.resource_id IN (
                SELECT 'task:' || t.id::text FROM jinxed.tasks t
                WHERE t.organization_id = p_org AND t.project_id = p_project
                  AND t.verification_subject_id IN (SELECT id FROM tree)
                  AND (t.zone <> 'B_BLIND' OR t.orchestration_role = 'co_orchestrator')
                  AND NOT EXISTS (SELECT 1 FROM jinxed.task_attempts a
                                  WHERE a.organization_id = t.organization_id AND a.project_id = t.project_id
                                    AND a.task_id = t.id AND a.holder_id = e.actor_id)))))
  $$;

ALTER FUNCTION jinxed.verification_co_available(uuid, uuid) OWNER TO jinxed_definer;
REVOKE EXECUTE ON FUNCTION jinxed.verification_co_available(uuid, uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION jinxed.verification_co_available(uuid, uuid) TO jinxed_app;
-- only the 8-argument issuance is callable by the runtime role (the 6-argument form was revoked in 0021)
REVOKE EXECUTE ON FUNCTION jinxed.worker_enrollment_token_create(uuid, uuid[], text, int, text, text, text)
  FROM jinxed_app;
