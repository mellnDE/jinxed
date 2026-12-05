-- 0022 (WP-08): server-derived Independence Profile (spec §9.2). 0001–0021 are not edited.
--
-- Before: the evidence bundle carried a constant `independence` stub ({sawExecutionSolution: false, …}) written by the
-- TypeScript service — true by construction of the blind lock, but not derived from the server-side record and not
-- re-checked by the database.
-- Now:
--   * jinxed.verification_independence_internal(org, project, run) derives, from server-known identities and access
--     history only, one IndependenceProfile per deciding review (the LOCKED blind review and the SUBMITTED adversarial
--     review): sawExecutionSolution, sawExecutionPlan, independentSession, independentWorkspace, separateModelFamily,
--     independentSources, contaminationDetected — plus the number of reviews of the run invalidated as contaminated.
--     `unknown` is never reported as satisfied: human reviewers have no server-known workspace / family, reviewer
--     sources are not attested (independentSources is always 'unknown').
--   * the blind review's access history is evaluated up to its lock (reads after the lock are authorised), the
--     adversarial review's up to now;
--   * jinxed.verification_independent(profile) is THE rule of the `independent` gate: the blind reviewer saw neither
--     solution nor plan, ran in its own session and is uncontaminated; the adversarial reviewer saw no plan, ran in its
--     own session and is uncontaminated;
--   * a BEFORE trigger on verification_runs refuses a bundle whose `independence` differs from the derived one, or
--     whose `gates.independent` / `gates_passed` disagree with the rule (JX409) — the service cannot claim
--     independence the record does not show;
--   * jinxed.verification_independence(...) is the system-only entry point the service reads the profile with.

SET ROLE jinxed_owner;
SET search_path = jinxed;

-- Did one of p_principals read the subject tree's execution output (task result / tree artifact) before p_before?
CREATE FUNCTION jinxed.principals_read_subject_output_before(p_org uuid, p_project uuid, p_principals uuid[],
                                                             p_subject uuid, p_before timestamptz) RETURNS boolean
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = jinxed, pg_temp AS $$
    WITH tree AS (
      SELECT t.id FROM jinxed.tasks t JOIN jinxed.tasks s
        ON s.organization_id = t.organization_id AND s.project_id = t.project_id AND s.id = p_subject
      WHERE t.organization_id = p_org AND t.project_id = p_project AND t.root_task_id = s.root_task_id)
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
                  AND a.task_id IN (SELECT id FROM tree)))))
  $$;

-- One review's profile (NULL when the review has no known principal). Internal: no caller check, not executable by
-- the runtime role.
CREATE FUNCTION jinxed.review_independence_internal(p_org uuid, p_project uuid, p_review uuid) RETURNS jsonb
  LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = jinxed, pg_temp AS $$
  DECLARE
    r record; v record; cutoff timestamptz; principals uuid[]; workers uuid[]; exec_workers uuid[];
    exec_holders uuid[]; rev_families text[]; exec_families text[]; human boolean;
    saw_solution boolean; saw_plan boolean; own_session boolean; own_workspace boolean; family text;
    contaminated boolean;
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
    SELECT COALESCE(array_agg(DISTINCT a.worker_id) FILTER (WHERE a.worker_id IS NOT NULL), '{}'),
           COALESCE(array_agg(DISTINCT a.holder_id) FILTER (WHERE a.holder_id IS NOT NULL), '{}')
      INTO exec_workers, exec_holders
      FROM jinxed.task_attempts a
      WHERE a.organization_id = p_org AND a.project_id = p_project AND a.task_id = v.subject_task_id
        AND a.zone = 'A_EXECUTION';
    IF r.kind = 'BLIND' THEN
      SELECT l.created_at INTO cutoff FROM jinxed.review_locks l
        WHERE l.organization_id = p_org AND l.project_id = p_project AND l.review_id = r.id;
    END IF;
    cutoff := COALESCE(cutoff, now());

    -- solution: zone C sees the candidate by design; zone B only through a (refused / audited) read before its lock
    saw_solution := r.kind = 'ADVERSARIAL'
      OR jinxed.principals_read_subject_output_before(p_org, p_project, principals, v.subject_task_id, cutoff);
    -- plan / execution context: an execution attempt on the subject, or a permission on a zone-A context of it
    saw_plan := principals && exec_holders
      OR EXISTS (SELECT 1 FROM jinxed.context_permissions cp JOIN jinxed.contexts c
                   ON c.organization_id = cp.organization_id AND c.project_id = cp.project_id AND c.id = cp.context_id
                 LEFT JOIN jinxed.tasks t ON t.organization_id = c.organization_id AND t.project_id = c.project_id
                   AND t.id = c.task_id
                 WHERE cp.organization_id = p_org AND cp.project_id = p_project AND cp.principal_id = ANY (principals)
                   AND cp.created_at <= cutoff AND c.zone = 'A_EXECUTION'
                   AND (c.task_id IS NULL OR COALESCE(t.verification_subject_id, t.id) = v.subject_task_id));
    -- own session: no principal of the review executed the subject or held a session of a zone that would have shown
    -- it more than its own zone allows (blind: any C/D session of the subject, any round; adversarial: a blind
    -- session). Arbitration sessions of an adversarial reviewer are not counted here (ADR-0023 › known gaps).
    own_session := NOT (principals && exec_holders) AND NOT EXISTS (
      SELECT 1 FROM jinxed.task_attempts a JOIN jinxed.tasks t
        ON t.organization_id = a.organization_id AND t.project_id = a.project_id AND t.id = a.task_id
      WHERE a.organization_id = p_org AND a.project_id = p_project AND a.holder_id = ANY (principals)
        AND t.verification_subject_id = v.subject_task_id AND t.id IS DISTINCT FROM r.task_id
        AND a.zone = ANY (CASE r.kind WHEN 'BLIND' THEN ARRAY['A_EXECUTION', 'C_ADVERSARIAL', 'D_ARBITRATION']
                                      ELSE ARRAY['A_EXECUTION', 'B_BLIND'] END));
    -- own workspace: a worker review ran on workers that never executed the subject (humans: not server-known)
    own_workspace := NOT human AND cardinality(workers) > 0 AND NOT (workers && exec_workers);
    -- model family: 'yes' only when every family on both sides is known and none is shared
    SELECT array_agg(w.model_family) INTO rev_families FROM jinxed.workers w
      WHERE w.organization_id = p_org AND w.id = ANY (workers);
    SELECT array_agg(w.model_family) INTO exec_families FROM jinxed.workers w
      WHERE w.organization_id = p_org AND w.id = ANY (exec_workers);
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

CREATE FUNCTION jinxed.verification_independence_internal(p_org uuid, p_project uuid, p_run uuid) RETURNS jsonb
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = jinxed, pg_temp AS $$
    SELECT jsonb_build_object(
      'blind', (SELECT jinxed.review_independence_internal(p_org, p_project, r.id) FROM jinxed.reviews r
                WHERE r.organization_id = p_org AND r.project_id = p_project AND r.run_id = p_run
                  AND r.kind = 'BLIND' AND r.status = 'LOCKED' ORDER BY r.created_at LIMIT 1),
      'adversarial', (SELECT jinxed.review_independence_internal(p_org, p_project, r.id) FROM jinxed.reviews r
                      WHERE r.organization_id = p_org AND r.project_id = p_project AND r.run_id = p_run
                        AND r.kind = 'ADVERSARIAL' AND r.status = 'SUBMITTED' ORDER BY r.created_at LIMIT 1),
      'contaminatedReviews', (SELECT count(*)::int FROM jinxed.reviews r
                              WHERE r.organization_id = p_org AND r.project_id = p_project AND r.run_id = p_run
                                AND 'REVIEWER_CONTAMINATED' = ANY (r.reason_codes)),
      'scoring', 'rules-v1: no score; unknown never counts as satisfied')
  $$;

-- The `independent` gate rule over a derived profile (pure; the TypeScript gate mirrors it).
CREATE FUNCTION jinxed.verification_independent(p jsonb) RETURNS boolean
  LANGUAGE sql IMMUTABLE AS $$
    SELECT COALESCE(
      jsonb_typeof(p -> 'blind') = 'object' AND jsonb_typeof(p -> 'adversarial') = 'object'
      AND (p #>> '{blind,sawExecutionSolution}') = 'false' AND (p #>> '{blind,sawExecutionPlan}') = 'false'
      AND (p #>> '{blind,independentSession}') = 'true' AND (p #>> '{blind,contaminationDetected}') = 'false'
      AND (p #>> '{adversarial,sawExecutionPlan}') = 'false'
      AND (p #>> '{adversarial,independentSession}') = 'true'
      AND (p #>> '{adversarial,contaminationDetected}') = 'false', false)
  $$;

-- System-only entry point for the verification service.
CREATE FUNCTION jinxed.verification_independence(p_org uuid, p_project uuid, p_run uuid) RETURNS jsonb
  LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = jinxed, pg_temp AS $$
  BEGIN
    IF NOT jinxed.caller_is_system() OR NOT jinxed.project_in_scope(p_org, p_project) THEN
      RAISE EXCEPTION 'not found' USING ERRCODE = 'JX404';
    END IF;
    RETURN jinxed.verification_independence_internal(p_org, p_project, p_run);
  END $$;

-- The bundle's independence block and `independent` gate must be exactly the derived ones.
CREATE FUNCTION jinxed.verification_runs_independence_guard() RETURNS trigger
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = jinxed, pg_temp AS $$
  DECLARE d jsonb; ok boolean;
  BEGIN
    IF NEW.bundle IS NOT NULL AND OLD.bundle IS NULL THEN
      d := jinxed.verification_independence_internal(NEW.organization_id, NEW.project_id, NEW.id);
      ok := jinxed.verification_independent(d);
      IF (NEW.bundle -> 'independence') IS DISTINCT FROM d
         OR (NEW.gates -> 'independent') IS DISTINCT FROM to_jsonb(ok)
         OR (NEW.bundle #> '{gates,independent}') IS DISTINCT FROM to_jsonb(ok)
         OR (NOT ok AND NEW.gates_passed IS NOT FALSE) THEN
        RAISE EXCEPTION 'independence profile does not match the server record' USING ERRCODE = 'JX409';
      END IF;
    END IF;
    RETURN NEW;
  END $$;
CREATE TRIGGER verification_runs_independence_guard BEFORE UPDATE OF bundle ON jinxed.verification_runs
  FOR EACH ROW EXECUTE FUNCTION jinxed.verification_runs_independence_guard();

RESET ROLE;
ALTER FUNCTION jinxed.principals_read_subject_output_before(uuid, uuid, uuid[], uuid, timestamptz)
  OWNER TO jinxed_definer;
ALTER FUNCTION jinxed.review_independence_internal(uuid, uuid, uuid) OWNER TO jinxed_definer;
ALTER FUNCTION jinxed.verification_independence_internal(uuid, uuid, uuid) OWNER TO jinxed_definer;
ALTER FUNCTION jinxed.verification_independence(uuid, uuid, uuid) OWNER TO jinxed_definer;
ALTER FUNCTION jinxed.verification_runs_independence_guard() OWNER TO jinxed_definer;

REVOKE EXECUTE ON FUNCTION jinxed.principals_read_subject_output_before(uuid, uuid, uuid[], uuid, timestamptz),
  jinxed.review_independence_internal(uuid, uuid, uuid), jinxed.verification_independence_internal(uuid, uuid, uuid),
  jinxed.verification_independent(jsonb), jinxed.verification_independence(uuid, uuid, uuid),
  jinxed.verification_runs_independence_guard() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION jinxed.principals_read_subject_output_before(uuid, uuid, uuid[], uuid, timestamptz),
  jinxed.review_independence_internal(uuid, uuid, uuid), jinxed.verification_independence_internal(uuid, uuid, uuid),
  jinxed.verification_independent(jsonb) TO jinxed_definer;
GRANT EXECUTE ON FUNCTION jinxed.verification_independent(jsonb), jinxed.verification_independence(uuid, uuid, uuid)
  TO jinxed_app;
