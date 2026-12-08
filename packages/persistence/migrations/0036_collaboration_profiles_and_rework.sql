-- 0036 (Track M2.5 Phase 5): Collaboration verification profiles (peer_review, council),
-- configurable review rounds, structured rework feedback, and multi-seat council isolation.
-- 0001-0035 are immutable and never edited.

SET ROLE jinxed_owner;
SET search_path = jinxed;

-- ---------------------------------------------------------------------------------------------------------------
-- 1. Extend jinxed.verification_runs for peer_review, council, max_review_rounds, rework_feedback.
DO $$
DECLARE c text;
BEGIN
  SELECT conname INTO c FROM pg_constraint
  WHERE conrelid = 'jinxed.verification_runs'::regclass AND contype = 'c'
    AND pg_get_constraintdef(oid) LIKE '%profile%';
  IF c IS NOT NULL THEN
    EXECUTE format('ALTER TABLE jinxed.verification_runs DROP CONSTRAINT %I', c);
  END IF;
END $$;

ALTER TABLE jinxed.verification_runs
  ADD CONSTRAINT verification_runs_profile_check
  CHECK (profile IN ('standard', 'critical', 'peer_review', 'council'));

ALTER TABLE jinxed.verification_runs
  ADD COLUMN council_size int NOT NULL DEFAULT 1 CHECK (council_size BETWEEN 1 AND 5),
  ADD COLUMN max_review_rounds int NOT NULL DEFAULT 3 CHECK (max_review_rounds BETWEEN 1 AND 10),
  ADD COLUMN rework_feedback jsonb
    CHECK (rework_feedback IS NULL OR (jsonb_typeof(rework_feedback) = 'object' AND pg_column_size(rework_feedback) <= 32768));

GRANT UPDATE (rework_feedback) ON jinxed.verification_runs TO jinxed_app;

-- ---------------------------------------------------------------------------------------------------------------
-- 2. Update verification_runs_guard() preserving ALL 0021 checks plus council/max_review_rounds/rework_feedback
--    immutability and peer_review system decision acceptance when requires_human = false and gates pass.
CREATE OR REPLACE FUNCTION jinxed.verification_runs_guard() RETURNS trigger
  LANGUAGE plpgsql SET search_path = jinxed, pg_temp AS $$
  DECLARE t record;
  BEGIN
    IF TG_OP = 'INSERT' THEN
      SELECT x.input_hash, x.acceptance_criteria, x.root_task_id, x.zone, x.verification_role INTO t
        FROM jinxed.tasks x
        WHERE x.organization_id = NEW.organization_id AND x.project_id = NEW.project_id AND x.id = NEW.subject_task_id;
      IF NOT FOUND OR t.zone <> 'A_EXECUTION' OR NEW.input_hash <> t.input_hash
         OR NEW.criteria_hash <> jinxed.jsonb_digest(t.acceptance_criteria)
         OR NEW.subject_root_id <> t.root_task_id THEN
        RAISE EXCEPTION 'verification run does not match its subject' USING ERRCODE = 'JX409';
      END IF;
      IF NEW.test_baseline_id IS NOT NULL AND NEW.test_baseline_hash IS DISTINCT FROM
         (SELECT b.baseline_hash FROM jinxed.test_baselines b
          WHERE b.organization_id = NEW.organization_id AND b.project_id = NEW.project_id
            AND b.id = NEW.test_baseline_id) THEN
        RAISE EXCEPTION 'baseline hash mismatch' USING ERRCODE = 'JX409';
      END IF;
      IF NEW.status NOT IN ('OPEN', 'BLOCKED') OR NEW.candidate_digest IS NOT NULL OR NEW.bundle IS NOT NULL
         OR NEW.rework_feedback IS NOT NULL
         OR NEW.version <> 1 OR NEW.reviewer_replacements <> 0
         OR (NEW.status = 'OPEN' AND NEW.outcome IS NOT NULL)
         OR (NEW.status = 'BLOCKED' AND NEW.outcome IS DISTINCT FROM 'BLOCKED') THEN
        RAISE EXCEPTION 'invalid new verification run' USING ERRCODE = 'JX409';
      END IF;
      NEW.snapshot_hash := jinxed.jsonb_digest(NEW.snapshot);
      NEW.created_at := now();
      NEW.updated_at := now();
      RETURN NEW;
    END IF;
    IF TG_OP = 'DELETE' THEN
      RAISE EXCEPTION 'verification runs are never deleted' USING ERRCODE = 'JX409';
    END IF;
    IF NEW.version <> OLD.version + 1 THEN
      RAISE EXCEPTION 'run version must increase by one' USING ERRCODE = 'JX409';
    END IF;
    IF NEW.id <> OLD.id OR NEW.organization_id <> OLD.organization_id OR NEW.project_id <> OLD.project_id
       OR NEW.subject_task_id <> OLD.subject_task_id OR NEW.subject_root_id <> OLD.subject_root_id
       OR NEW.round <> OLD.round OR NEW.profile <> OLD.profile OR NEW.input_hash <> OLD.input_hash
       OR NEW.criteria_hash <> OLD.criteria_hash OR NEW.snapshot <> OLD.snapshot
       OR NEW.snapshot_hash <> OLD.snapshot_hash OR NEW.policy_revision <> OLD.policy_revision
       OR NEW.requires_runner <> OLD.requires_runner
       OR NEW.requires_family_separation <> OLD.requires_family_separation
       OR NEW.requires_human <> OLD.requires_human
       OR NEW.council_size <> OLD.council_size
       OR NEW.max_review_rounds <> OLD.max_review_rounds
       OR NEW.test_baseline_id IS DISTINCT FROM OLD.test_baseline_id
       OR NEW.test_baseline_hash IS DISTINCT FROM OLD.test_baseline_hash
       OR NEW.created_by <> OLD.created_by OR NEW.created_at <> OLD.created_at
       OR NEW.reviewer_replacements < OLD.reviewer_replacements THEN
      RAISE EXCEPTION 'immutable verification run column changed' USING ERRCODE = 'JX409';
    END IF;
    IF OLD.status IN ('DECIDED', 'INVALIDATED', 'BLOCKED') THEN
      RAISE EXCEPTION 'verification run is final' USING ERRCODE = 'JX409';
    END IF;
    IF OLD.rework_feedback IS NOT NULL AND NEW.rework_feedback IS DISTINCT FROM OLD.rework_feedback THEN
      RAISE EXCEPTION 'rework feedback is immutable' USING ERRCODE = 'JX409';
    END IF;
    IF NEW.rework_feedback IS NOT NULL
       AND (NEW.status IS DISTINCT FROM 'DECIDED' OR NEW.outcome IS DISTINCT FROM 'CHANGES_REQUESTED') THEN
      RAISE EXCEPTION 'rework feedback requires DECIDED CHANGES_REQUESTED run' USING ERRCODE = 'JX409';
    END IF;
    -- candidate: set once (with its digest = digest of the subject's CURRENT stored result)
    IF OLD.candidate_digest IS NOT NULL AND (NEW.candidate_digest IS DISTINCT FROM OLD.candidate_digest
       OR NEW.candidate IS DISTINCT FROM OLD.candidate OR NEW.candidate_attempt_id IS DISTINCT FROM OLD.candidate_attempt_id
       OR NEW.candidate_family IS DISTINCT FROM OLD.candidate_family) THEN
      RAISE EXCEPTION 'candidate is immutable' USING ERRCODE = 'JX409';
    END IF;
    IF OLD.candidate_digest IS NULL AND NEW.candidate_digest IS NOT NULL THEN
      SELECT x.state, x.result INTO t FROM jinxed.tasks x
        WHERE x.organization_id = NEW.organization_id AND x.project_id = NEW.project_id AND x.id = NEW.subject_task_id;
      IF t.state <> 'VERIFYING' OR t.result IS NULL OR jinxed.jsonb_digest(t.result) <> NEW.candidate_digest
         OR NEW.candidate IS NULL THEN
        RAISE EXCEPTION 'candidate digest does not match the subject result' USING ERRCODE = 'JX409';
      END IF;
    END IF;
    -- bundle: set once, after the candidate; its hash is the digest of the stored bundle
    IF OLD.bundle IS NOT NULL AND (NEW.bundle IS DISTINCT FROM OLD.bundle OR NEW.gates IS DISTINCT FROM OLD.gates
                                   OR NEW.gates_passed IS DISTINCT FROM OLD.gates_passed) THEN
      RAISE EXCEPTION 'evidence bundle is immutable' USING ERRCODE = 'JX409';
    END IF;
    IF NEW.bundle IS NOT NULL THEN
      IF NEW.candidate_digest IS NULL THEN
        RAISE EXCEPTION 'bundle requires a candidate' USING ERRCODE = 'JX409';
      END IF;
      NEW.bundle_hash := jinxed.jsonb_digest(NEW.bundle);
    END IF;
    IF NEW.status <> OLD.status THEN
      IF NOT ((OLD.status = 'OPEN' AND NEW.status IN ('ESCALATED', 'DECIDED', 'INVALIDATED', 'BLOCKED'))
              OR (OLD.status = 'ESCALATED' AND NEW.status IN ('DECIDED', 'INVALIDATED', 'BLOCKED'))) THEN
        RAISE EXCEPTION 'invalid verification run transition % -> %', OLD.status, NEW.status USING ERRCODE = 'JX409';
      END IF;
    END IF;
    IF NEW.status = 'OPEN' AND NEW.outcome IS NOT NULL THEN
      RAISE EXCEPTION 'open runs have no outcome' USING ERRCODE = 'JX409';
    END IF;
    IF NEW.status = 'ESCALATED' AND (NEW.outcome IS DISTINCT FROM 'HUMAN_ESCALATION' OR NEW.bundle IS NULL) THEN
      RAISE EXCEPTION 'escalation requires the bundle' USING ERRCODE = 'JX409';
    END IF;
    IF NEW.status = 'BLOCKED' AND NEW.outcome IS DISTINCT FROM 'BLOCKED' THEN
      RAISE EXCEPTION 'blocked runs have outcome BLOCKED' USING ERRCODE = 'JX409';
    END IF;
    IF NEW.status = 'INVALIDATED' AND NEW.outcome IS NOT NULL THEN
      RAISE EXCEPTION 'invalidated runs have no outcome' USING ERRCODE = 'JX409';
    END IF;
    IF NEW.status = 'DECIDED' THEN
      IF NEW.bundle IS NULL OR NEW.outcome NOT IN ('ACCEPTED', 'CHANGES_REQUESTED', 'REJECTED') THEN
        RAISE EXCEPTION 'decided runs need the bundle and an outcome' USING ERRCODE = 'JX409';
      END IF;
      IF NEW.outcome = 'ACCEPTED' THEN
        -- no override of a failed gate or of a missing / mismatched decision; critical runs need a human co-sign
        IF NEW.gates_passed IS NOT TRUE
           OR NOT (
             EXISTS (SELECT 1 FROM jinxed.arbitration_decisions d
                     WHERE d.run_id = NEW.id AND d.source = 'co' AND d.decision = 'ACCEPT'
                       AND d.bundle_hash = NEW.bundle_hash AND d.candidate_digest = NEW.candidate_digest)
             OR EXISTS (SELECT 1 FROM jinxed.arbitration_decisions d
                        WHERE d.run_id = NEW.id AND d.source = 'human' AND d.decision = 'ACCEPT'
                          AND d.bundle_hash = NEW.bundle_hash AND d.candidate_digest = NEW.candidate_digest)
             OR (NEW.profile = 'peer_review' AND NOT NEW.requires_human
                 AND EXISTS (SELECT 1 FROM jinxed.arbitration_decisions d
                             WHERE d.run_id = NEW.id AND d.source = 'system' AND d.decision = 'ACCEPT'
                               AND d.bundle_hash = NEW.bundle_hash AND d.candidate_digest = NEW.candidate_digest))
           )
           OR EXISTS (SELECT 1 FROM jinxed.arbitration_decisions d
                      WHERE d.run_id = NEW.id AND d.decision IN ('CHANGES_REQUESTED', 'REJECT'))
           OR (NEW.requires_human AND NOT EXISTS (
                 SELECT 1 FROM jinxed.arbitration_decisions d
                 WHERE d.run_id = NEW.id AND d.source = 'human' AND d.decision = 'ACCEPT'
                   AND d.bundle_hash = NEW.bundle_hash)) THEN
          RAISE EXCEPTION 'acceptance requires passed gates and a bound ACCEPT decision' USING ERRCODE = 'JX409';
        END IF;
      ELSIF NOT EXISTS (SELECT 1 FROM jinxed.arbitration_decisions d
                        WHERE d.run_id = NEW.id AND d.bundle_hash = NEW.bundle_hash) THEN
        RAISE EXCEPTION 'a decided run needs a bound decision' USING ERRCODE = 'JX409';
      END IF;
    END IF;
    NEW.updated_at := now();
    RETURN NEW;
  END $$;

-- ---------------------------------------------------------------------------------------------------------------
-- 3. Update zone_candidate_artifact to support peer_review (which has no blind review lock).
RESET ROLE;
CREATE OR REPLACE FUNCTION jinxed.zone_candidate_artifact(p_org uuid, p_project uuid, p_attempt uuid, p_version uuid)
  RETURNS TABLE (o_version_id uuid, o_name text, o_sha256 text, o_object_key text, o_mime_type text)
  LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = jinxed, pg_temp AS $$
  BEGIN
    IF NOT jinxed.project_in_scope(p_org, p_project) THEN
      RETURN;
    END IF;
    RETURN QUERY
      SELECT av.id, a.name, av.sha256, av.object_key, av.mime_type
        FROM jinxed.task_attempts x
        JOIN jinxed.tasks t ON t.organization_id = x.organization_id AND t.project_id = x.project_id AND t.id = x.task_id
        JOIN jinxed.verification_runs v ON v.organization_id = t.organization_id AND v.project_id = t.project_id
          AND v.id = t.verification_run_id
        LEFT JOIN jinxed.review_locks l ON l.run_id = v.id
        JOIN jinxed.artifact_versions av ON av.organization_id = v.organization_id AND av.project_id = v.project_id
          AND av.id = p_version
        JOIN jinxed.artifacts a ON a.organization_id = av.organization_id AND a.project_id = av.project_id
          AND a.id = av.artifact_id
        WHERE x.organization_id = p_org AND x.project_id = p_project AND x.id = p_attempt
          AND x.holder_id = jinxed.current_principal_id() AND x.status = 'ACTIVE'
          AND x.zone IN ('C_ADVERSARIAL', 'D_ARBITRATION') AND t.zone = x.zone
          AND v.status IN ('OPEN', 'ESCALATED') AND av.state = 'released'
          AND (l.id IS NOT NULL OR v.profile = 'peer_review')
          AND EXISTS (SELECT 1 FROM jsonb_array_elements(COALESCE(v.candidate -> 'artifacts', '[]')) c
                      WHERE c ->> 'versionId' = av.id::text AND c ->> 'sha256' = av.sha256);
  END $$;

-- ---------------------------------------------------------------------------------------------------------------
-- 4. Update verification_independence_internal, verification_independent, and guard for peer_review & council.
--    standard/critical MUST keep the exact 4-key JSON structure { blind, adversarial, contaminatedReviews, scoring }.
CREATE OR REPLACE FUNCTION jinxed.verification_independence_internal(p_org uuid, p_project uuid, p_run uuid) RETURNS jsonb
  LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = jinxed, pg_temp AS $$
  DECLARE prof text; csize int; cnt int; all_adv_ok boolean;
  BEGIN
    SELECT profile, council_size INTO prof, csize FROM jinxed.verification_runs
      WHERE organization_id = p_org AND project_id = p_project AND id = p_run;
    IF prof = 'peer_review' THEN
      RETURN jsonb_build_object(
        'profile', 'peer_review',
        'blind', NULL,
        'adversarial', (SELECT jinxed.review_independence_internal(p_org, p_project, r.id) FROM jinxed.reviews r
                        WHERE r.organization_id = p_org AND r.project_id = p_project AND r.run_id = p_run
                          AND r.kind = 'ADVERSARIAL' AND r.status = 'SUBMITTED' ORDER BY r.created_at LIMIT 1),
        'contaminatedReviews', (SELECT count(*)::int FROM jinxed.reviews r
                                WHERE r.organization_id = p_org AND r.project_id = p_project AND r.run_id = p_run
                                  AND 'REVIEWER_CONTAMINATED' = ANY (r.reason_codes)),
        'scoring', 'rules-v1: no score; unknown never counts as satisfied');
    END IF;
    IF prof = 'council' THEN
      SELECT count(*)::int INTO cnt FROM jinxed.reviews r
        WHERE r.organization_id = p_org AND r.project_id = p_project
          AND r.run_id = p_run AND r.kind = 'ADVERSARIAL' AND r.status = 'SUBMITTED';
      SELECT COALESCE(bool_and(
        jsonb_typeof(ri) = 'object'
        AND (ri ->> 'sawExecutionPlan') = 'false'
        AND (ri ->> 'independentSession') = 'true'
        AND (ri ->> 'contaminationDetected') = 'false'
      ), false) INTO all_adv_ok
      FROM (
        SELECT jinxed.review_independence_internal(p_org, p_project, r.id) AS ri
        FROM jinxed.reviews r
        WHERE r.organization_id = p_org AND r.project_id = p_project
          AND r.run_id = p_run AND r.kind = 'ADVERSARIAL' AND r.status = 'SUBMITTED'
      ) sub;
      RETURN jsonb_build_object(
        'profile', 'council',
        'blind', (SELECT jinxed.review_independence_internal(p_org, p_project, r.id) FROM jinxed.reviews r
                  WHERE r.organization_id = p_org AND r.project_id = p_project AND r.run_id = p_run
                    AND r.kind = 'BLIND' AND r.status = 'LOCKED' ORDER BY r.created_at LIMIT 1),
        'adversarial', (SELECT jinxed.review_independence_internal(p_org, p_project, r.id) FROM jinxed.reviews r
                        WHERE r.organization_id = p_org AND r.project_id = p_project AND r.run_id = p_run
                          AND r.kind = 'ADVERSARIAL' AND r.status = 'SUBMITTED' ORDER BY r.created_at LIMIT 1),
        'contaminatedReviews', (SELECT count(*)::int FROM jinxed.reviews r
                                WHERE r.organization_id = p_org AND r.project_id = p_project AND r.run_id = p_run
                                  AND 'REVIEWER_CONTAMINATED' = ANY (r.reason_codes)),
        'scoring', 'rules-v1: no score; unknown never counts as satisfied',
        'councilSize', csize,
        'councilReviews', cnt,
        'councilAllIndependent', all_adv_ok);
    END IF;
    RETURN jsonb_build_object(
      'blind', (SELECT jinxed.review_independence_internal(p_org, p_project, r.id) FROM jinxed.reviews r
                WHERE r.organization_id = p_org AND r.project_id = p_project AND r.run_id = p_run
                  AND r.kind = 'BLIND' AND r.status = 'LOCKED' ORDER BY r.created_at LIMIT 1),
      'adversarial', (SELECT jinxed.review_independence_internal(p_org, p_project, r.id) FROM jinxed.reviews r
                      WHERE r.organization_id = p_org AND r.project_id = p_project AND r.run_id = p_run
                        AND r.kind = 'ADVERSARIAL' AND r.status = 'SUBMITTED' ORDER BY r.created_at LIMIT 1),
      'contaminatedReviews', (SELECT count(*)::int FROM jinxed.reviews r
                              WHERE r.organization_id = p_org AND r.project_id = p_project AND r.run_id = p_run
                                AND 'REVIEWER_CONTAMINATED' = ANY (r.reason_codes)),
      'scoring', 'rules-v1: no score; unknown never counts as satisfied');
  END $$;

CREATE OR REPLACE FUNCTION jinxed.verification_independent(p jsonb) RETURNS boolean
  LANGUAGE sql IMMUTABLE AS $$
    SELECT CASE
      WHEN (p ->> 'profile') = 'peer_review' THEN COALESCE(
        jsonb_typeof(p -> 'adversarial') = 'object'
        AND (p #>> '{adversarial,sawExecutionPlan}') = 'false'
        AND (p #>> '{adversarial,independentSession}') = 'true'
        AND (p #>> '{adversarial,contaminationDetected}') = 'false', false)
      WHEN (p ->> 'profile') = 'council' THEN COALESCE(
        jsonb_typeof(p -> 'blind') = 'object' AND jsonb_typeof(p -> 'adversarial') = 'object'
        AND (p #>> '{blind,sawExecutionSolution}') = 'false' AND (p #>> '{blind,sawExecutionPlan}') = 'false'
        AND (p #>> '{blind,independentSession}') = 'true' AND (p #>> '{blind,contaminationDetected}') = 'false'
        AND (p #>> '{adversarial,sawExecutionPlan}') = 'false'
        AND (p #>> '{adversarial,independentSession}') = 'true'
        AND (p #>> '{adversarial,contaminationDetected}') = 'false'
        AND (p ->> 'councilReviews')::int >= (p ->> 'councilSize')::int
        AND (p ->> 'councilAllIndependent') = 'true', false)
      ELSE COALESCE(
        jsonb_typeof(p -> 'blind') = 'object' AND jsonb_typeof(p -> 'adversarial') = 'object'
        AND (p #>> '{blind,sawExecutionSolution}') = 'false' AND (p #>> '{blind,sawExecutionPlan}') = 'false'
        AND (p #>> '{blind,independentSession}') = 'true' AND (p #>> '{blind,contaminationDetected}') = 'false'
        AND (p #>> '{adversarial,sawExecutionPlan}') = 'false'
        AND (p #>> '{adversarial,independentSession}') = 'true'
        AND (p #>> '{adversarial,contaminationDetected}') = 'false', false)
    END
  $$;

CREATE OR REPLACE FUNCTION jinxed.verification_runs_independence_guard() RETURNS trigger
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

-- ---------------------------------------------------------------------------------------------------------------
-- 5. Preserve 0023 tree-wide exclusivity in principal_zone_conflict AND refuse taking >1 seat on the same
--    open verification run's C_ADVERSARIAL council.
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
        OR EXISTS (
          SELECT 1 FROM jinxed.task_attempts a
          JOIN jinxed.tasks t ON t.organization_id = a.organization_id AND t.project_id = a.project_id AND t.id = a.task_id
          JOIN jinxed.verification_runs v ON v.organization_id = t.organization_id AND v.project_id = t.project_id AND v.id = t.verification_run_id
          WHERE a.organization_id = p_org AND a.project_id = p_project AND a.holder_id = p_principal
            AND v.subject_task_id = p_subject AND v.status IN ('OPEN', 'ESCALATED')
            AND a.zone = 'C_ADVERSARIAL' AND a.status IN ('ACTIVE', 'SUCCEEDED'))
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

-- ---------------------------------------------------------------------------------------------------------------
-- 6. Scoped helper to fetch the latest rework_feedback for an execution task after CHANGES_REQUESTED.
CREATE FUNCTION jinxed.task_rework_feedback(p_org uuid, p_project uuid, p_task uuid) RETURNS jsonb
  LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = jinxed, pg_temp AS $$
  DECLARE fb jsonb;
  BEGIN
    IF NOT jinxed.project_in_scope(p_org, p_project) THEN
      RETURN NULL;
    END IF;
    IF p_task = ANY (jinxed.blind_hidden_tasks()) THEN
      RETURN NULL;
    END IF;
    IF NOT EXISTS (
      SELECT 1 FROM jinxed.tasks t
      WHERE t.organization_id = p_org AND t.project_id = p_project AND t.id = p_task AND t.zone = 'A_EXECUTION'
    ) THEN
      RETURN NULL;
    END IF;
    SELECT v.rework_feedback INTO fb
      FROM jinxed.verification_runs v
      WHERE v.organization_id = p_org AND v.project_id = p_project
        AND v.subject_task_id = p_task
        AND v.status = 'DECIDED' AND v.outcome = 'CHANGES_REQUESTED'
        AND v.rework_feedback IS NOT NULL
      ORDER BY v.round DESC
      LIMIT 1;
    RETURN fb;
  END $$;

-- ---------------------------------------------------------------------------------------------------------------
-- Ownership and privileges
ALTER FUNCTION jinxed.verification_independent(jsonb) OWNER TO jinxed_owner;
ALTER FUNCTION jinxed.zone_candidate_artifact(uuid, uuid, uuid, uuid) OWNER TO jinxed_definer;
ALTER FUNCTION jinxed.verification_independence_internal(uuid, uuid, uuid) OWNER TO jinxed_definer;
ALTER FUNCTION jinxed.verification_runs_independence_guard() OWNER TO jinxed_definer;
ALTER FUNCTION jinxed.principal_zone_conflict(uuid, uuid, uuid, uuid, text) OWNER TO jinxed_definer;
ALTER FUNCTION jinxed.task_rework_feedback(uuid, uuid, uuid) OWNER TO jinxed_definer;

REVOKE EXECUTE ON FUNCTION jinxed.verification_runs_guard(), jinxed.zone_candidate_artifact(uuid, uuid, uuid, uuid),
  jinxed.verification_independence_internal(uuid, uuid, uuid), jinxed.verification_independent(jsonb),
  jinxed.verification_runs_independence_guard(), jinxed.principal_zone_conflict(uuid, uuid, uuid, uuid, text),
  jinxed.task_rework_feedback(uuid, uuid, uuid) FROM PUBLIC;

GRANT EXECUTE ON FUNCTION jinxed.zone_candidate_artifact(uuid, uuid, uuid, uuid),
  jinxed.verification_independent(jsonb), jinxed.task_rework_feedback(uuid, uuid, uuid) TO jinxed_app;
GRANT EXECUTE ON FUNCTION jinxed.verification_independence_internal(uuid, uuid, uuid),
  jinxed.verification_independent(jsonb), jinxed.principal_zone_conflict(uuid, uuid, uuid, uuid, text) TO jinxed_definer;
