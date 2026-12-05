-- 0023 (WP-08 review round 1): tree-wide zone exclusivity, Co-only arbitration, criterion-specific claims, audited
-- plan reads, defence-in-depth org checks. 0001–0022 are not edited (frozen); functions are replaced here.
--
-- BLOCKER 1 — zone conflicts covered the subject task only. Now, for zones B/C/D, any attempt of the principal on ANY
--   task of the subject's execution tree (same root_task_id: the request/Primary planning task, parents, children,
--   siblings) conflicts; a blind reviewer additionally conflicts with verification work on DESCENDANTS of the subject
--   (their frozen input is the subject's own plan/output). Plan / question reads (now audited, MAJOR 4) count as reads
--   of the tree. The 0022 Independence Profile functions are re-derived with the same tree rules.
-- MAJOR 2 — the arbiter (zone D) could be the adversarial reviewer and "Co" was any eligible worker. Now:
--   * the operator grants the Co-Orchestrator role on an enrollment token (`serves_role = 'co_orchestrator'`, copied to
--     the worker at enrollment, immutable); lease_acquire hands Co work (plan reviews, arbitration: tasks with
--     orchestration_role 'co_orchestrator') ONLY to such a worker and a Co worker takes nothing else;
--   * D conflicts with any C attempt / adversarial review of the subject, C conflicts with any D attempt of it;
--   * arbitration_decisions: a Co decision is refused unless the attempt holder is a Co worker with no zone conflict;
--   * the adversarial review's `independentSession` counts arbitration sessions of the subject.
-- MAJOR 3 — a software criterion was `verified` as soon as every check exited 0. claims_guard now requires, for
--   `verified` / `supported`, a `supported` finding for exactly that criterion in the run's submitted adversarial
--   review (and, for `verified`, a passing report of every baseline check on the candidate).
-- MAJOR 4 — plan and question reads are audited (API) with a tree-resolvable resource id (`task:<request id>`) and
--   counted by principal_read_subject_output / principals_read_subject_output_before / sawExecutionPlan.
-- Minor (c) — the blind *_for(org, principal) helpers refuse an org other than the caller's (JX404).

SET ROLE jinxed_owner;
SET search_path = jinxed;

-- ---------------------------------------------------------------------------------------------------------------
-- Co-Orchestrator role grant (token → worker), immutable.
ALTER TABLE jinxed.worker_enrollment_tokens ADD COLUMN serves_role text
  CHECK (serves_role IS NULL OR serves_role = 'co_orchestrator');
ALTER TABLE jinxed.workers ADD COLUMN serves_role text
  CHECK (serves_role IS NULL OR serves_role = 'co_orchestrator');

CREATE FUNCTION jinxed.worker_enrollment_tokens_role() RETURNS trigger
  LANGUAGE plpgsql SET search_path = jinxed, pg_temp AS $$
  BEGIN
    IF TG_OP = 'INSERT' THEN
      NEW.serves_role := NULLIF(current_setting('jinxed.serves_role_grant', true), '');
    ELSIF NEW.serves_role IS DISTINCT FROM OLD.serves_role THEN
      RAISE EXCEPTION 'role grant is immutable' USING ERRCODE = 'JX409';
    END IF;
    RETURN NEW;
  END $$;
CREATE TRIGGER worker_enrollment_tokens_role BEFORE INSERT OR UPDATE ON jinxed.worker_enrollment_tokens
  FOR EACH ROW EXECUTE FUNCTION jinxed.worker_enrollment_tokens_role();

CREATE FUNCTION jinxed.worker_role_from_token() RETURNS trigger
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = jinxed, pg_temp AS $$
  BEGIN
    IF NEW.used_by_worker IS NOT NULL AND OLD.used_by_worker IS NULL AND NEW.serves_role IS NOT NULL THEN
      PERFORM set_config('jinxed.serves_role_copy', 'on', true);
      UPDATE jinxed.workers SET serves_role = NEW.serves_role
        WHERE organization_id = NEW.organization_id AND id = NEW.used_by_worker;
      PERFORM set_config('jinxed.serves_role_copy', '', true);
    END IF;
    RETURN NULL;
  END $$;
CREATE TRIGGER worker_role_from_token AFTER UPDATE OF used_by_worker ON jinxed.worker_enrollment_tokens
  FOR EACH ROW EXECUTE FUNCTION jinxed.worker_role_from_token();

CREATE FUNCTION jinxed.workers_role_guard() RETURNS trigger
  LANGUAGE plpgsql SET search_path = jinxed, pg_temp AS $$
  BEGIN
    IF current_setting('jinxed.serves_role_copy', true) IS NOT DISTINCT FROM 'on' THEN
      RETURN NEW;
    END IF;
    IF TG_OP = 'INSERT' THEN
      NEW.serves_role := NULL; -- granted from the enrollment token only
    ELSIF NEW.serves_role IS DISTINCT FROM OLD.serves_role THEN
      RAISE EXCEPTION 'worker role grant is immutable' USING ERRCODE = 'JX409';
    END IF;
    RETURN NEW;
  END $$;
CREATE TRIGGER workers_role_guard BEFORE INSERT OR UPDATE ON jinxed.workers
  FOR EACH ROW EXECUTE FUNCTION jinxed.workers_role_guard();

-- 8-argument issuance: + the operator's Co role grant (NULL = an ordinary worker).
CREATE FUNCTION jinxed.worker_enrollment_token_create(p_org uuid, p_projects uuid[], p_tier text, p_ttl_seconds int,
                                                      p_token_hash text, p_harness text, p_model_family text,
                                                      p_serves_role text)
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

-- ---------------------------------------------------------------------------------------------------------------
-- Tree helpers (internal; definer-owned; not executable by the runtime role).

-- Tasks of the subject's execution tree (same root_task_id): the request / Primary task, parents, children, siblings.
CREATE FUNCTION jinxed.subject_tree(p_org uuid, p_project uuid, p_subject uuid) RETURNS uuid[]
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = jinxed, pg_temp AS $$
    SELECT COALESCE(array_agg(t.id), '{}'::uuid[]) FROM jinxed.tasks t JOIN jinxed.tasks s
      ON s.organization_id = t.organization_id AND s.project_id = t.project_id AND s.id = p_subject
      WHERE t.organization_id = p_org AND t.project_id = p_project AND t.root_task_id = s.root_task_id
  $$;

-- Strict descendants of the subject: their input (description, criteria) is the subject's own plan / decomposition.
CREATE FUNCTION jinxed.subject_descendants(p_org uuid, p_project uuid, p_subject uuid) RETURNS uuid[]
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = jinxed, pg_temp AS $$
    WITH RECURSIVE d AS (
      SELECT t.id FROM jinxed.tasks t
        WHERE t.organization_id = p_org AND t.project_id = p_project AND t.parent_task_id = p_subject
      UNION
      SELECT t.id FROM jinxed.tasks t JOIN d ON t.parent_task_id = d.id
        WHERE t.organization_id = p_org AND t.project_id = p_project)
    SELECT COALESCE(array_agg(id), '{}'::uuid[]) FROM d
  $$;

-- Audited exposures of the subject tree's PLAN up to p_before: plan / question reads of a request of the tree
-- (resource `task:<request id>`), a human plan decision or question answer for it, and result reads of the plan /
-- adversarial / arbitration work about the tree (Co plan reviews, zone C / D tasks) the reader did not do itself.
CREATE FUNCTION jinxed.principals_read_tree_plan_before(p_org uuid, p_project uuid, p_principals uuid[],
                                                        p_subject uuid, p_before timestamptz) RETURNS boolean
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
          OR (e.action = 'task.result_read' AND e.resource_id IN (
                SELECT 'task:' || t.id::text FROM jinxed.tasks t
                WHERE t.organization_id = p_org AND t.project_id = p_project
                  AND t.verification_subject_id IN (SELECT id FROM tree)
                  AND (t.zone <> 'B_BLIND' OR t.orchestration_role = 'co_orchestrator')
                  AND NOT EXISTS (SELECT 1 FROM jinxed.task_attempts a
                                  WHERE a.organization_id = t.organization_id AND a.project_id = t.project_id
                                    AND a.task_id = t.id AND a.holder_id = e.actor_id)))))
  $$;

RESET ROLE;

-- Lease / assignment rule: output reads (0021) OR plan exposures (above), whenever they happened.
CREATE OR REPLACE FUNCTION jinxed.principal_read_subject_output(p_org uuid, p_project uuid, p_principal uuid,
                                                                p_subject uuid) RETURNS boolean
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = jinxed, pg_temp AS $$
    SELECT jinxed.principals_read_subject_output_before(p_org, p_project, ARRAY[p_principal], p_subject, 'infinity')
        OR jinxed.principals_read_tree_plan_before(p_org, p_project, ARRAY[p_principal], p_subject, 'infinity')
  $$;

-- BLOCKER 1 + MAJOR 2: zone exclusivity over the subject's execution TREE.
--   A (execute) : unchanged (0021): never after a B attempt / B context permission on the subject.
--   B (blind)   : never after any attempt on a task of the tree (executor of a parent / child / sibling, the Primary
--                 that planned the request), any non-B verification attempt about a task of the tree (except the
--                 Co-Orchestrator's own plan-review / arbitration work, which never executes or reviews), any
--                 verification work about a DESCENDANT of the subject (its input is the subject's plan), a zone-A
--                 context permission of the tree, an output read / plan exposure of the tree, or a family conflict.
--   C (advers.) : never after any attempt on a task of the tree, a blind review (worker or human) or ARBITRATION of
--                 the subject, verification work about a descendant (saw the plan), or a family conflict.
--   D (arbiter) : never after any attempt on a task of the tree, a blind or ADVERSARIAL review of the subject, or a
--                 family conflict; and only on a Co-Orchestrator worker (lease_acquire, arbitration_decisions_guard).
CREATE OR REPLACE FUNCTION jinxed.principal_zone_conflict(p_org uuid, p_project uuid, p_principal uuid, p_subject uuid,
                                                          p_zone text) RETURNS boolean
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = jinxed, pg_temp AS $$
    WITH tree AS (SELECT unnest(jinxed.subject_tree(p_org, p_project, p_subject)) AS id),
         dsc AS (SELECT unnest(jinxed.subject_descendants(p_org, p_project, p_subject)) AS id),
         mine AS (SELECT a.zone, a.task_id, t.verification_subject_id AS subj,
                         COALESCE(t.orchestration_role, '') = 'co_orchestrator' AS co
                  FROM jinxed.task_attempts a JOIN jinxed.tasks t
                    ON t.organization_id = a.organization_id AND t.project_id = a.project_id AND t.id = a.task_id
                  WHERE a.organization_id = p_org AND a.project_id = p_project AND a.holder_id = p_principal)
    SELECT CASE
      WHEN p_zone = 'A_EXECUTION' THEN
        EXISTS (SELECT 1 FROM mine m WHERE COALESCE(m.subj, m.task_id) = p_subject AND m.zone = 'B_BLIND')
        OR EXISTS (SELECT 1 FROM jinxed.context_permissions p JOIN jinxed.contexts c
                     ON c.organization_id = p.organization_id AND c.project_id = p.project_id AND c.id = p.context_id
                   LEFT JOIN jinxed.tasks t ON t.organization_id = c.organization_id AND t.project_id = c.project_id
                     AND t.id = c.task_id
                   WHERE p.organization_id = p_org AND p.project_id = p_project AND p.principal_id = p_principal
                     AND p.revoked_at IS NULL AND (p.expires_at IS NULL OR p.expires_at > now())
                     AND c.zone = 'B_BLIND'
                     AND (c.task_id IS NULL OR COALESCE(t.verification_subject_id, t.id) = p_subject))
      WHEN p_zone = 'B_BLIND' THEN
        EXISTS (SELECT 1 FROM mine m WHERE m.task_id IN (SELECT id FROM tree))
        OR EXISTS (SELECT 1 FROM mine m WHERE m.subj = p_subject AND m.zone <> 'B_BLIND')
        OR EXISTS (SELECT 1 FROM mine m WHERE m.subj IN (SELECT id FROM tree) AND m.zone <> 'B_BLIND' AND NOT m.co)
        OR EXISTS (SELECT 1 FROM mine m WHERE m.subj IN (SELECT id FROM dsc) AND NOT m.co)
        OR EXISTS (SELECT 1 FROM jinxed.reviews r JOIN jinxed.verification_runs v
                     ON v.organization_id = r.organization_id AND v.project_id = r.project_id AND v.id = r.run_id
                   WHERE r.organization_id = p_org AND r.project_id = p_project AND r.reviewer_principal_id = p_principal
                     AND v.subject_task_id IN (SELECT id FROM dsc))
        OR EXISTS (SELECT 1 FROM jinxed.context_permissions p JOIN jinxed.contexts c
                     ON c.organization_id = p.organization_id AND c.project_id = p.project_id AND c.id = p.context_id
                   LEFT JOIN jinxed.tasks t ON t.organization_id = c.organization_id AND t.project_id = c.project_id
                     AND t.id = c.task_id
                   WHERE p.organization_id = p_org AND p.project_id = p_project AND p.principal_id = p_principal
                     AND p.revoked_at IS NULL AND (p.expires_at IS NULL OR p.expires_at > now())
                     AND c.zone = 'A_EXECUTION'
                     AND (c.task_id IS NULL OR COALESCE(t.verification_subject_id, t.id) IN (SELECT id FROM tree)))
        OR jinxed.principal_read_subject_output(p_org, p_project, p_principal, p_subject)
        OR jinxed.principal_family_conflict(p_org, p_project, p_principal, p_subject)
      WHEN p_zone = 'C_ADVERSARIAL' THEN
        EXISTS (SELECT 1 FROM mine m WHERE m.task_id IN (SELECT id FROM tree))
        OR EXISTS (SELECT 1 FROM mine m WHERE m.subj = p_subject AND m.zone IN ('B_BLIND', 'D_ARBITRATION'))
        OR EXISTS (SELECT 1 FROM mine m WHERE m.subj IN (SELECT id FROM dsc))
        OR EXISTS (SELECT 1 FROM jinxed.reviews r JOIN jinxed.verification_runs v
                     ON v.organization_id = r.organization_id AND v.project_id = r.project_id AND v.id = r.run_id
                   WHERE r.organization_id = p_org AND r.project_id = p_project AND r.reviewer_principal_id = p_principal
                     AND (v.subject_task_id = p_subject OR v.subject_task_id IN (SELECT id FROM dsc)))
        OR jinxed.principal_family_conflict(p_org, p_project, p_principal, p_subject)
      WHEN p_zone = 'D_ARBITRATION' THEN
        EXISTS (SELECT 1 FROM mine m WHERE m.task_id IN (SELECT id FROM tree))
        OR EXISTS (SELECT 1 FROM mine m WHERE m.subj = p_subject AND m.zone IN ('B_BLIND', 'C_ADVERSARIAL'))
        OR EXISTS (SELECT 1 FROM jinxed.reviews r JOIN jinxed.verification_runs v
                     ON v.organization_id = r.organization_id AND v.project_id = r.project_id AND v.id = r.run_id
                   WHERE r.organization_id = p_org AND r.project_id = p_project AND r.reviewer_principal_id = p_principal
                     AND v.subject_task_id = p_subject)
        OR jinxed.principal_family_conflict(p_org, p_project, p_principal, p_subject)
      ELSE true END
  $$;

-- One review's Independence Profile, re-derived with the tree rules (BLOCKER 1, MAJOR 2, MAJOR 4). Same contract as
-- 0022: NULL when the review has no known principal; internal, not executable by the runtime role.
CREATE OR REPLACE FUNCTION jinxed.review_independence_internal(p_org uuid, p_project uuid, p_review uuid) RETURNS jsonb
  LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = jinxed, pg_temp AS $$
  DECLARE
    r record; v record; cutoff timestamptz; principals uuid[]; workers uuid[]; exec_workers uuid[];
    rev_families text[]; exec_families text[]; human boolean; tree uuid[]; dsc uuid[];
    in_tree boolean; saw_solution boolean; saw_plan boolean; own_session boolean; own_workspace boolean;
    family text; contaminated boolean;
  BEGIN
    SELECT x.* INTO r FROM jinxed.reviews x
      WHERE x.organization_id = p_org AND x.project_id = p_project AND x.id = p_review;
    IF NOT FOUND THEN RETURN NULL; END IF;
    SELECT x.* INTO v FROM jinxed.verification_runs x
      WHERE x.organization_id = p_org AND x.project_id = p_project AND x.id = r.run_id;
    human := r.reviewer_principal_id IS NOT NULL;
    SELECT COALESCE(array_agg(DISTINCT p) FILTER (WHERE p IS NOT NULL), '{}') INTO principals FROM (
      SELECT r.reviewer_principal_id AS p
      UNION SELECT a.holder_id FROM jinxed.task_attempts a
            WHERE a.organization_id = p_org AND a.project_id = p_project AND a.task_id = r.task_id) x;
    IF cardinality(principals) = 0 THEN RETURN NULL; END IF;
    SELECT COALESCE(array_agg(DISTINCT a.worker_id) FILTER (WHERE a.worker_id IS NOT NULL), '{}') INTO workers
      FROM jinxed.task_attempts a
      WHERE a.organization_id = p_org AND a.project_id = p_project AND a.task_id = r.task_id;
    tree := jinxed.subject_tree(p_org, p_project, v.subject_task_id);
    dsc := jinxed.subject_descendants(p_org, p_project, v.subject_task_id);
    IF r.kind = 'BLIND' THEN
      SELECT l.created_at INTO cutoff FROM jinxed.review_locks l
        WHERE l.organization_id = p_org AND l.project_id = p_project AND l.review_id = r.id;
    END IF;
    cutoff := COALESCE(cutoff, now());
    -- workers that executed anything of the tree (workspace separation)
    SELECT COALESCE(array_agg(DISTINCT a.worker_id) FILTER (WHERE a.worker_id IS NOT NULL), '{}') INTO exec_workers
      FROM jinxed.task_attempts a
      WHERE a.organization_id = p_org AND a.project_id = p_project AND a.task_id = ANY (tree)
        AND a.zone = 'A_EXECUTION';
    -- any attempt of a review principal on a task of the tree (executor / Primary of the request) before the cutoff
    in_tree := EXISTS (SELECT 1 FROM jinxed.task_attempts a
                       WHERE a.organization_id = p_org AND a.project_id = p_project AND a.holder_id = ANY (principals)
                         AND a.task_id = ANY (tree) AND a.created_at <= cutoff);

    -- solution: zone C sees the candidate by design; zone B only through a (refused / audited) read before its lock
    saw_solution := r.kind = 'ADVERSARIAL'
      OR jinxed.principals_read_subject_output_before(p_org, p_project, principals, v.subject_task_id, cutoff);
    -- plan: work in the tree, a zone-A context permission of the tree, an audited plan / question exposure of the
    -- tree, or verification work about a descendant of the subject (its input is the subject's plan) — before cutoff
    saw_plan := in_tree
      OR EXISTS (SELECT 1 FROM jinxed.context_permissions cp JOIN jinxed.contexts c
                   ON c.organization_id = cp.organization_id AND c.project_id = cp.project_id AND c.id = cp.context_id
                 LEFT JOIN jinxed.tasks t ON t.organization_id = c.organization_id AND t.project_id = c.project_id
                   AND t.id = c.task_id
                 WHERE cp.organization_id = p_org AND cp.project_id = p_project AND cp.principal_id = ANY (principals)
                   AND cp.created_at <= cutoff AND c.zone = 'A_EXECUTION'
                   AND (c.task_id IS NULL OR COALESCE(t.verification_subject_id, t.id) = ANY (tree)))
      OR jinxed.principals_read_tree_plan_before(p_org, p_project, principals, v.subject_task_id, cutoff)
      OR EXISTS (SELECT 1 FROM jinxed.task_attempts a JOIN jinxed.tasks t
                   ON t.organization_id = a.organization_id AND t.project_id = a.project_id AND t.id = a.task_id
                 WHERE a.organization_id = p_org AND a.project_id = p_project AND a.holder_id = ANY (principals)
                   AND a.created_at <= cutoff AND t.verification_subject_id = ANY (dsc))
      OR EXISTS (SELECT 1 FROM jinxed.reviews x JOIN jinxed.verification_runs y
                   ON y.organization_id = x.organization_id AND y.project_id = x.project_id AND y.id = x.run_id
                 WHERE x.organization_id = p_org AND x.project_id = p_project
                   AND x.reviewer_principal_id = ANY (principals) AND x.created_at <= cutoff
                   AND y.subject_task_id = ANY (dsc));
    -- own session: no principal of the review worked in the tree, nor held a session about the subject in a zone that
    -- shows more than its own (blind: any A/C/D; adversarial: any A/B/D — arbitration counts since review round 1)
    own_session := NOT in_tree AND NOT EXISTS (
      SELECT 1 FROM jinxed.task_attempts a JOIN jinxed.tasks t
        ON t.organization_id = a.organization_id AND t.project_id = a.project_id AND t.id = a.task_id
      WHERE a.organization_id = p_org AND a.project_id = p_project AND a.holder_id = ANY (principals)
        AND t.verification_subject_id = v.subject_task_id AND t.id IS DISTINCT FROM r.task_id
        AND a.zone = ANY (CASE r.kind WHEN 'BLIND' THEN ARRAY['A_EXECUTION', 'C_ADVERSARIAL', 'D_ARBITRATION']
                                      ELSE ARRAY['A_EXECUTION', 'B_BLIND', 'D_ARBITRATION'] END));
    -- own workspace: a worker review ran on workers that never executed anything of the tree
    own_workspace := NOT human AND cardinality(workers) > 0 AND NOT (workers && exec_workers);
    -- model family (unchanged): against the executors of the subject; 'yes' only when every family is known
    SELECT array_agg(w.model_family) INTO rev_families FROM jinxed.workers w
      WHERE w.organization_id = p_org AND w.id = ANY (workers);
    SELECT array_agg(w.model_family) INTO exec_families FROM jinxed.workers w
      WHERE w.organization_id = p_org AND w.id IN (
        SELECT a.worker_id FROM jinxed.task_attempts a
        WHERE a.organization_id = p_org AND a.project_id = p_project AND a.task_id = v.subject_task_id
          AND a.zone = 'A_EXECUTION' AND a.worker_id IS NOT NULL);
    IF human OR rev_families IS NULL OR exec_families IS NULL
       OR array_position(rev_families, NULL) IS NOT NULL OR array_position(exec_families, NULL) IS NOT NULL
       OR EXISTS (SELECT 1 FROM jinxed.task_attempts a
                  WHERE a.organization_id = p_org AND a.project_id = p_project AND a.task_id = v.subject_task_id
                    AND a.zone = 'A_EXECUTION' AND a.worker_id IS NULL) THEN
      family := CASE WHEN rev_families && exec_families THEN 'no' ELSE 'unknown' END;
    ELSIF rev_families && exec_families THEN
      family := 'no';
    ELSE
      family := 'yes';
    END IF;
    contaminated := 'REVIEWER_CONTAMINATED' = ANY (r.reason_codes)
      OR (r.kind = 'BLIND' AND (saw_solution OR saw_plan))
      OR NOT own_session;
    RETURN jsonb_build_object(
      'sawExecutionSolution', saw_solution,
      'sawExecutionPlan', saw_plan,
      'independentSession', own_session,
      'independentWorkspace', own_workspace,
      'separateModelFamily', family,
      'independentSources', 'unknown',
      'contaminationDetected', contaminated);
  END $$;

-- MAJOR 2: Co-Orchestrator work only for (and only) a Co worker. Body of 0020 + the role predicate.
CREATE OR REPLACE FUNCTION jinxed.lease_acquire(p_org uuid, p_project uuid, p_task uuid, p_ttl_seconds int)
  RETURNS TABLE (o_task_id uuid, o_attempt_id uuid, o_attempt_no int, o_fencing_token bigint,
                 o_expires_at timestamptz, o_granted_actions text[])
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = jinxed, pg_temp AS $$
  DECLARE root record; n int; cand uuid; t record; a record; engaged boolean; wtier text; wid uuid; sys boolean;
          wfake boolean; wgrant text; wdecl text; wrole text;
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
      SELECT x.sandbox_tier, x.harness, COALESCE(x.capabilities ->> 'harness', ''), x.serves_role
        INTO wtier, wgrant, wdecl, wrole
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
        -- WP-08 review round 1 (MAJOR 2): Co-Orchestrator work (plan reviews, zone-D arbitration) only for a worker
        -- the operator granted the Co role; a Co worker takes nothing else (it never executes or reviews)
        AND (sys OR (COALESCE(x.orchestration_role, '') = 'co_orchestrator')
                    = (COALESCE(wrole, '') = 'co_orchestrator'))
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
-- MAJOR 3: a `verified` / `supported` claim needs criterion-specific support — a `supported` finding for exactly this
-- criterion in the run's submitted adversarial review of this candidate; `verified` additionally a passing report of
-- every baseline check on the candidate. Exit-0 checks alone never verify a criterion.
CREATE OR REPLACE FUNCTION jinxed.claims_guard() RETURNS trigger
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = jinxed, pg_temp AS $$
  DECLARE v record; n int; runner int; checks int; passed int;
  BEGIN
    IF TG_OP <> 'INSERT' THEN
      RAISE EXCEPTION 'claims are append-only' USING ERRCODE = 'JX409';
    END IF;
    SELECT x.* INTO v FROM jinxed.verification_runs x
      WHERE x.organization_id = NEW.organization_id AND x.project_id = NEW.project_id AND x.id = NEW.run_id;
    IF NOT FOUND OR v.status <> 'OPEN' OR NEW.candidate_digest IS DISTINCT FROM v.candidate_digest THEN
      RAISE EXCEPTION 'claim is not bound to the run candidate' USING ERRCODE = 'JX409';
    END IF;
    SELECT count(*), count(*) FILTER (WHERE e.runner_report_id IS NOT NULL) INTO n, runner FROM jinxed.evidence e
      WHERE e.run_id = NEW.run_id AND e.id = ANY (NEW.evidence_ids);
    IF n <> cardinality(NEW.evidence_ids) THEN
      RAISE EXCEPTION 'claim evidence must belong to the run' USING ERRCODE = 'JX409';
    END IF;
    IF (NEW.status = 'verified' AND runner = 0) OR (NEW.status = 'supported' AND n = 0) THEN
      RAISE EXCEPTION 'claim status requires evidence' USING ERRCODE = 'JX409';
    END IF;
    IF NEW.status IN ('verified', 'supported') AND NOT EXISTS (
         SELECT 1 FROM jinxed.reviews r
         WHERE r.organization_id = NEW.organization_id AND r.project_id = NEW.project_id AND r.run_id = NEW.run_id
           AND r.kind = 'ADVERSARIAL' AND r.status = 'SUBMITTED' AND r.candidate_digest = v.candidate_digest
           AND jsonb_typeof(r.report -> 'findings') = 'array'
           AND (r.report -> 'findings') @> jsonb_build_array(
                 jsonb_build_object('criterion', NEW.criterion, 'verdict', 'supported'))) THEN
      RAISE EXCEPTION 'claim status requires a supported adversarial finding for the criterion'
        USING ERRCODE = 'JX409';
    END IF;
    IF NEW.status = 'verified' THEN
      SELECT jsonb_array_length(b.checks) INTO checks FROM jinxed.test_baselines b
        WHERE b.organization_id = v.organization_id AND b.project_id = v.project_id AND b.id = v.test_baseline_id;
      SELECT count(DISTINCT rr.check_name) INTO passed FROM jinxed.runner_reports rr
        WHERE rr.organization_id = v.organization_id AND rr.project_id = v.project_id AND rr.run_id = v.id
          AND rr.candidate_digest = v.candidate_digest AND rr.baseline_hash = v.test_baseline_hash
          AND rr.exit_code = 0;
      IF checks IS NULL OR passed IS DISTINCT FROM checks THEN
        RAISE EXCEPTION 'verified claims require every baseline check to pass on the candidate'
          USING ERRCODE = 'JX409';
      END IF;
    END IF;
    NEW.created_at := now();
    RETURN NEW;
  END $$;

-- MAJOR 2: a Co decision comes from the run's arbiter task, held by a Co-Orchestrator worker with no zone conflict
-- (never an executor of the tree, never the blind or adversarial reviewer of the subject).
CREATE OR REPLACE FUNCTION jinxed.arbitration_decisions_guard() RETURNS trigger
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = jinxed, pg_temp AS $$
  DECLARE v record; t record; att record;
  BEGIN
    IF TG_OP <> 'INSERT' THEN
      RAISE EXCEPTION 'decisions are append-only' USING ERRCODE = 'JX409';
    END IF;
    SELECT x.* INTO v FROM jinxed.verification_runs x
      WHERE x.organization_id = NEW.organization_id AND x.project_id = NEW.project_id AND x.id = NEW.run_id;
    IF NOT FOUND OR v.bundle_hash IS NULL OR NEW.bundle_hash <> v.bundle_hash
       OR NEW.candidate_digest <> v.candidate_digest OR NEW.input_hash <> v.input_hash
       OR NEW.criteria_hash <> v.criteria_hash OR NEW.policy_revision <> v.policy_revision THEN
      RAISE EXCEPTION 'decision is not bound to the current run bundle' USING ERRCODE = 'JX409';
    END IF;
    IF NEW.source = 'human' THEN
      IF v.status <> 'ESCALATED' OR NEW.decision = 'ESCALATE' THEN
        RAISE EXCEPTION 'human decisions are for escalated runs' USING ERRCODE = 'JX409';
      END IF;
    ELSE
      IF v.status <> 'OPEN' OR NOT jinxed.caller_is_system() THEN
        RAISE EXCEPTION 'decision refused' USING ERRCODE = 'JX409';
      END IF;
      IF NEW.source = 'co' THEN
        SELECT x.verification_run_id, x.verification_role INTO t FROM jinxed.tasks x
          WHERE x.organization_id = NEW.organization_id AND x.project_id = NEW.project_id AND x.id = NEW.task_id;
        SELECT a.holder_id, a.worker_id INTO att FROM jinxed.task_attempts a
          WHERE a.organization_id = NEW.organization_id AND a.project_id = NEW.project_id
            AND a.task_id = NEW.task_id AND a.id = NEW.attempt_id;
        IF t.verification_run_id IS DISTINCT FROM NEW.run_id OR t.verification_role IS DISTINCT FROM 'arbiter'
           OR att.holder_id IS NULL THEN
          RAISE EXCEPTION 'co decision must come from the run arbiter task' USING ERRCODE = 'JX409';
        END IF;
        IF NOT EXISTS (SELECT 1 FROM jinxed.workers w
                       WHERE w.organization_id = NEW.organization_id AND w.id = att.worker_id
                         AND w.serves_role = 'co_orchestrator')
           OR jinxed.principal_zone_conflict(NEW.organization_id, NEW.project_id, att.holder_id, v.subject_task_id,
                                             'D_ARBITRATION') THEN
          RAISE EXCEPTION 'ARBITER_NOT_INDEPENDENT' USING ERRCODE = 'JX409';
        END IF;
      END IF;
    END IF;
    NEW.created_at := now();
    RETURN NEW;
  END $$;

-- Minor (c): the blind helpers refuse an organization other than the caller's (defence in depth; same bodies).
CREATE OR REPLACE FUNCTION jinxed.blind_roots_for(p_org uuid, p_principal uuid) RETURNS uuid[]
  LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = jinxed, pg_temp AS $$
  BEGIN
    IF p_org IS DISTINCT FROM jinxed.current_org_id() THEN
      RAISE EXCEPTION 'not found' USING ERRCODE = 'JX404';
    END IF;
    RETURN (SELECT COALESCE(array_agg(DISTINCT v.subject_root_id), '{}'::uuid[])
      FROM jinxed.reviews r JOIN jinxed.verification_runs v
        ON v.organization_id = r.organization_id AND v.project_id = r.project_id AND v.id = r.run_id
      WHERE r.organization_id = p_org AND r.kind = 'BLIND' AND r.status IN ('PENDING', 'SUBMITTED')
        AND v.status IN ('OPEN', 'ESCALATED')
        AND (r.reviewer_principal_id = p_principal
             OR EXISTS (SELECT 1 FROM jinxed.task_attempts a
                        WHERE a.organization_id = r.organization_id AND a.project_id = r.project_id
                          AND a.task_id = r.task_id AND a.holder_id = p_principal)));
  END $$;

CREATE OR REPLACE FUNCTION jinxed.blind_hidden_tasks_for(p_org uuid, p_principal uuid) RETURNS uuid[]
  LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = jinxed, pg_temp AS $$
  DECLARE roots uuid[];
  BEGIN
    roots := jinxed.blind_roots_for(p_org, p_principal); -- checks the organization
    IF cardinality(roots) = 0 THEN RETURN '{}'::uuid[]; END IF;
    RETURN (SELECT COALESCE(array_agg(DISTINCT t.id), '{}'::uuid[]) FROM jinxed.tasks t
      WHERE t.organization_id = p_org AND (
        t.root_task_id = ANY (roots)
        OR (t.verification_subject_id IS NOT NULL
            AND EXISTS (SELECT 1 FROM jinxed.tasks s
                        WHERE s.organization_id = t.organization_id AND s.project_id = t.project_id
                          AND s.id = t.verification_subject_id AND s.root_task_id = ANY (roots))
            AND NOT EXISTS (SELECT 1 FROM jinxed.task_attempts a
                            WHERE a.organization_id = t.organization_id AND a.project_id = t.project_id
                              AND a.task_id = t.id AND a.holder_id = p_principal))));
  END $$;

CREATE OR REPLACE FUNCTION jinxed.blind_hidden_attempts_for(p_org uuid, p_principal uuid) RETURNS uuid[]
  LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = jinxed, pg_temp AS $$
  DECLARE tk uuid[];
  BEGIN
    tk := jinxed.blind_hidden_tasks_for(p_org, p_principal); -- checks the organization
    IF cardinality(tk) = 0 THEN RETURN '{}'::uuid[]; END IF;
    RETURN (SELECT COALESCE(array_agg(a.id), '{}'::uuid[]) FROM jinxed.task_attempts a
      WHERE a.organization_id = p_org AND a.task_id = ANY (tk));
  END $$;

CREATE OR REPLACE FUNCTION jinxed.blind_hidden_artifacts_for(p_org uuid, p_principal uuid) RETURNS uuid[]
  LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = jinxed, pg_temp AS $$
  DECLARE att uuid[];
  BEGIN
    att := jinxed.blind_hidden_attempts_for(p_org, p_principal); -- checks the organization
    IF cardinality(att) = 0 THEN RETURN '{}'::uuid[]; END IF;
    RETURN (SELECT COALESCE(array_agg(DISTINCT g.artifact_id), '{}'::uuid[]) FROM jinxed.artifact_grants g
      WHERE g.organization_id = p_org AND g.session_id = ANY (att));
  END $$;

CREATE OR REPLACE FUNCTION jinxed.blind_hidden_contexts_for(p_org uuid, p_principal uuid) RETURNS uuid[]
  LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = jinxed, pg_temp AS $$
  DECLARE roots uuid[]; tk uuid[]; att uuid[];
  BEGIN
    roots := jinxed.blind_roots_for(p_org, p_principal); -- checks the organization
    IF cardinality(roots) = 0 THEN RETURN '{}'::uuid[]; END IF;
    tk := jinxed.blind_hidden_tasks_for(p_org, p_principal);
    att := jinxed.blind_hidden_attempts_for(p_org, p_principal);
    RETURN (SELECT COALESCE(array_agg(DISTINCT c.id), '{}'::uuid[]) FROM jinxed.contexts c
      WHERE c.organization_id = p_org AND (
        c.task_id = ANY (tk) OR c.attempt_id = ANY (att) OR c.session_id = ANY (att)
        OR c.session_id IN (SELECT s.id FROM jinxed.agent_sessions s WHERE s.organization_id = p_org
                              AND s.task_id = ANY (tk))
        OR (c.task_id IS NULL AND c.zone <> 'B_BLIND' AND c.project_id IN (
              SELECT DISTINCT v.project_id FROM jinxed.verification_runs v
              WHERE v.organization_id = p_org AND v.subject_root_id = ANY (roots)))));
  END $$;

-- MAJOR 2 follow-up: a Co-Orchestrator worker never takes blind / adversarial work, so it never makes a separated
-- reviewer family "available" for them (the run must still BLOCK REVIEWER_FAMILY_UNAVAILABLE).
CREATE OR REPLACE FUNCTION jinxed.verification_family_available(p_org uuid, p_project uuid, p_family text)
  RETURNS boolean
  LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = jinxed, pg_temp AS $$
  BEGIN
    IF NOT jinxed.caller_is_system() OR NOT jinxed.project_in_scope(p_org, p_project) THEN
      RAISE EXCEPTION 'not found' USING ERRCODE = 'JX404';
    END IF;
    RETURN p_family IS NOT NULL AND EXISTS (
      SELECT 1 FROM jinxed.workers w JOIN jinxed.worker_project_enrollments e
        ON e.organization_id = w.organization_id AND e.worker_id = w.id
      WHERE w.organization_id = p_org AND e.project_id = p_project AND e.revoked_at IS NULL
        AND w.status = 'ACTIVE' AND w.model_family IS NOT NULL AND w.model_family <> p_family
        AND w.serves_role IS NULL);
  END $$;

-- ---------------------------------------------------------------------------------------------------------------
-- Ownership and privileges.
ALTER FUNCTION jinxed.worker_role_from_token() OWNER TO jinxed_definer;
ALTER FUNCTION jinxed.worker_enrollment_token_create(uuid, uuid[], text, int, text, text, text, text)
  OWNER TO jinxed_definer;
ALTER FUNCTION jinxed.subject_tree(uuid, uuid, uuid) OWNER TO jinxed_definer;
ALTER FUNCTION jinxed.subject_descendants(uuid, uuid, uuid) OWNER TO jinxed_definer;
ALTER FUNCTION jinxed.principals_read_tree_plan_before(uuid, uuid, uuid[], uuid, timestamptz) OWNER TO jinxed_definer;

REVOKE EXECUTE ON FUNCTION jinxed.worker_enrollment_tokens_role(), jinxed.worker_role_from_token(),
  jinxed.workers_role_guard(), jinxed.worker_enrollment_token_create(uuid, uuid[], text, int, text, text, text, text),
  jinxed.subject_tree(uuid, uuid, uuid), jinxed.subject_descendants(uuid, uuid, uuid),
  jinxed.principals_read_tree_plan_before(uuid, uuid, uuid[], uuid, timestamptz) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION jinxed.subject_tree(uuid, uuid, uuid), jinxed.subject_descendants(uuid, uuid, uuid),
  jinxed.principals_read_tree_plan_before(uuid, uuid, uuid[], uuid, timestamptz) TO jinxed_definer;
GRANT EXECUTE ON FUNCTION jinxed.worker_enrollment_token_create(uuid, uuid[], text, int, text, text, text, text)
  TO jinxed_app;
GRANT UPDATE (serves_role) ON jinxed.workers TO jinxed_definer;
