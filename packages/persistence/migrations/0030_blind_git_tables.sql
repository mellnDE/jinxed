-- WP-09 review round 2 (F1, MAJOR, G08/G10a) + minors m1/m2.
--
-- F1: the WP-10 git tables carry a task linkage but only project_in_scope read policies, so a pending blind reviewer
--   could read the candidate's pull request (title, body, head branch/SHA), task branch, pushes and issue links
--   before the blind lock. Add the RESTRICTIVE blind SELECT policies of 0021/0029: rows tied to a hidden task are
--   invisible to the blind principal; merge attempts and PR reviews follow the visibility of their pull request. System, the
--   merge gate, reconcile and webhooks run as the system principal, which is never a blind reviewer (empty hidden
--   set); definer functions read through their own jinxed_definer policies (unaffected).
--   orchestration_work stays exempt: it is readable by the system principal only (caller_is_system) and holds
--   scheduling metadata (failure counter, timestamps), no content.
-- m1: approval_decide refuses (as not found) an approval whose action request belongs to a task hidden from the
--   deciding principal by the blind lock (defence in depth; the approvals_blind read policy already hides it).
-- m2: the approval payload preview column accepts the whole governance payload (policy documents up to 64 KiB);
--   the broker refuses a larger governance payload instead of asking for approval on the hash alone.
SET ROLE jinxed_owner;
SET search_path = jinxed;

CREATE POLICY git_pull_requests_blind ON jinxed.git_pull_requests AS RESTRICTIVE FOR SELECT TO jinxed_app
  USING (task_id IS NULL OR NOT (task_id = ANY ((SELECT jinxed.blind_hidden_tasks())::uuid[])));
CREATE POLICY git_task_branches_blind ON jinxed.git_task_branches AS RESTRICTIVE FOR SELECT TO jinxed_app
  USING (task_id IS NULL OR NOT (task_id = ANY ((SELECT jinxed.blind_hidden_tasks())::uuid[])));
CREATE POLICY git_pushes_blind ON jinxed.git_pushes AS RESTRICTIVE FOR SELECT TO jinxed_app
  USING (task_id IS NULL OR NOT (task_id = ANY ((SELECT jinxed.blind_hidden_tasks())::uuid[])));
CREATE POLICY git_issue_task_links_blind ON jinxed.git_issue_task_links AS RESTRICTIVE FOR SELECT TO jinxed_app
  USING (task_id IS NULL OR NOT (task_id = ANY ((SELECT jinxed.blind_hidden_tasks())::uuid[])));
-- The subquery runs under the caller's RLS on git_pull_requests (including git_pull_requests_blind above).
CREATE POLICY git_merge_attempts_blind ON jinxed.git_merge_attempts AS RESTRICTIVE FOR SELECT TO jinxed_app
  USING (EXISTS (SELECT 1 FROM jinxed.git_pull_requests pr
                  WHERE pr.organization_id = git_merge_attempts.organization_id
                    AND pr.project_id = git_merge_attempts.project_id
                    AND pr.id = git_merge_attempts.pull_request_id));
CREATE POLICY git_pr_reviews_blind ON jinxed.git_pr_reviews AS RESTRICTIVE FOR SELECT TO jinxed_app
  USING (EXISTS (SELECT 1 FROM jinxed.git_pull_requests pr
                  WHERE pr.organization_id = git_pr_reviews.organization_id
                    AND pr.project_id = git_pr_reviews.project_id
                    AND pr.id = git_pr_reviews.pull_request_id));

-- m2
ALTER TABLE jinxed.approvals DROP CONSTRAINT approvals_payload_preview_check;
ALTER TABLE jinxed.approvals ADD CONSTRAINT approvals_payload_preview_check
  CHECK (payload_preview IS NULL OR (jsonb_typeof(payload_preview) = 'object'
         AND pg_column_size(payload_preview) <= 131072));

-- m1: approval_decide reads the request's task (scope-limited definer read).
CREATE POLICY action_requests_definer_read ON jinxed.action_requests FOR SELECT TO jinxed_definer
  USING (jinxed.project_in_scope(organization_id, project_id));
GRANT SELECT ON jinxed.action_requests TO jinxed_definer;

RESET ROLE;

-- Replaced as the migration user because the function is owned by jinxed_definer (owner and grants are kept).
CREATE OR REPLACE FUNCTION jinxed.approval_decide(p_org uuid, p_project uuid, p_id uuid, p_approve boolean,
                                                  p_expected_version int, p_note text)
  RETURNS int
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = jinxed, pg_temp AS $$
  DECLARE a record; roles text[];
  BEGIN
    IF NOT jinxed.project_in_scope(p_org, p_project) THEN
      RAISE EXCEPTION 'not found' USING ERRCODE = 'JX404';
    END IF;
    SELECT * INTO a FROM jinxed.approvals x
      WHERE x.organization_id = p_org AND x.project_id = p_project AND x.id = p_id FOR UPDATE;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'not found' USING ERRCODE = 'JX404';
    END IF;
    -- m1 (WP-09 review round 2): a pending blind reviewer of the subject tree cannot decide (or learn of) its
    -- approvals before the lock — indistinguishable from a missing approval.
    IF EXISTS (SELECT 1 FROM jinxed.action_requests r
                WHERE r.organization_id = p_org AND r.project_id = p_project AND r.id = a.action_request_id
                  AND r.task_id IS NOT NULL
                  AND r.task_id = ANY (jinxed.blind_hidden_tasks_for(p_org, jinxed.current_principal_id()))) THEN
      RAISE EXCEPTION 'not found' USING ERRCODE = 'JX404';
    END IF;
    IF NOT jinxed.caller_is_human() THEN
      RAISE EXCEPTION 'only human principals may decide approvals' USING ERRCODE = 'JX403';
    END IF;
    roles := jinxed.caller_project_roles(p_org, p_project);
    IF NOT roles && ARRAY['project_owner','project_admin','reviewer'] THEN
      RAISE EXCEPTION 'deciding approvals requires project_owner, project_admin or reviewer' USING ERRCODE = 'JX403';
    END IF;
    IF NOT roles && a.required_approver_roles THEN
      RAISE EXCEPTION 'external approval requires project_owner or project_admin' USING ERRCODE = 'JX403';
    END IF;
    IF a.requested_by = jinxed.current_principal_id() THEN
      RAISE EXCEPTION 'self-approval is not permitted' USING ERRCODE = 'JX403';
    END IF;
    IF a.version <> p_expected_version THEN
      RAISE EXCEPTION 'stale approval version' USING ERRCODE = 'JX409';
    END IF;
    IF a.status <> 'requested' THEN
      RAISE EXCEPTION 'approval is not pending' USING ERRCODE = 'JX409';
    END IF;
    IF a.expires_at <= now() THEN
      RAISE EXCEPTION 'approval expired' USING ERRCODE = 'JX409';
    END IF;
    UPDATE jinxed.approvals x
      SET status = CASE WHEN p_approve THEN 'approved' ELSE 'denied' END,
          decided_by = jinxed.current_principal_id(), decided_at = now(),
          decision_note = left(p_note, 500), version = x.version + 1
      WHERE x.organization_id = p_org AND x.project_id = p_project AND x.id = p_id;
    RETURN a.version + 1;
  END $$;
