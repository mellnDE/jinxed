-- WP-09 review round 3 (R3-1, MAJOR, G08/G10a) + minor m-c.
--
-- R3-1: git_issues rows filed by an agent during a task carry origin_task_id, and the API returns title, body and
--   originTaskId — a pending blind reviewer could read what the executor filed during the subject task. The
--   structural guard (tests/isolation/db-guards.test.ts) now matches link columns by pattern and requires the
--   RESTRICTIVE SELECT policy to reference a blind_* function; every table it newly flagged is handled here:
--   - git_issues: hidden when origin_task_id is hidden.
--   - delegations: hidden when the parent or the child task is hidden.
--   - git_releases: hidden while any referenced pull request is not visible to the caller (its task hidden).
--   - git_merge_attempts / git_pr_reviews / approvals / action_executions: the 0029/0030 EXISTS policies are
--     restated with the explicit blind check on the parent row's task (they already followed the parent's RLS).
--   - outbox / dead_letters (event envelopes carry task ids in their payloads, no task column): the runtime role
--     keeps SELECT because the relay (system principal) reads due rows and the DLQ runbook (OutboxRelay.requeueDead,
--     project_owner/project_admin) updates DEAD rows by id, which needs read visibility. Reads are narrowed to
--     exactly those callers (system, project owner/admin), and a RESTRICTIVE blind policy hides a project's rows from its pending blind
--     principals like project_events (0021).
--   - orchestration_work stays the single exemption (system-only reads, scheduling metadata, no content).
-- m-c: approval_revoke refuses (as not found) an approval whose action request belongs to a task hidden from the
--   caller, like approval_decide (0030).
SET ROLE jinxed_owner;
SET search_path = jinxed;

CREATE POLICY git_issues_blind ON jinxed.git_issues AS RESTRICTIVE FOR SELECT TO jinxed_app
  USING (origin_task_id IS NULL OR NOT (origin_task_id = ANY ((SELECT jinxed.blind_hidden_tasks())::uuid[])));

CREATE POLICY delegations_blind ON jinxed.delegations AS RESTRICTIVE FOR SELECT TO jinxed_app
  USING (NOT (parent_task_id = ANY ((SELECT jinxed.blind_hidden_tasks())::uuid[]))
         AND NOT (child_task_id = ANY ((SELECT jinxed.blind_hidden_tasks())::uuid[])));

-- The inner subquery runs under the caller's RLS on git_pull_requests; a referenced PR that is not visible (blind)
-- hides the release.
CREATE POLICY git_releases_blind ON jinxed.git_releases AS RESTRICTIVE FOR SELECT TO jinxed_app
  USING (NOT EXISTS (SELECT 1 FROM unnest(pull_request_ids) AS ref(id)
                      WHERE NOT EXISTS (
                        SELECT 1 FROM jinxed.git_pull_requests pr
                         WHERE pr.organization_id = git_releases.organization_id
                           AND pr.project_id = git_releases.project_id AND pr.id = ref.id
                           AND (pr.task_id IS NULL
                                OR NOT (pr.task_id = ANY ((SELECT jinxed.blind_hidden_tasks())::uuid[]))))));

DROP POLICY git_merge_attempts_blind ON jinxed.git_merge_attempts;
CREATE POLICY git_merge_attempts_blind ON jinxed.git_merge_attempts AS RESTRICTIVE FOR SELECT TO jinxed_app
  USING (EXISTS (SELECT 1 FROM jinxed.git_pull_requests pr
                  WHERE pr.organization_id = git_merge_attempts.organization_id
                    AND pr.project_id = git_merge_attempts.project_id
                    AND pr.id = git_merge_attempts.pull_request_id
                    AND (pr.task_id IS NULL
                         OR NOT (pr.task_id = ANY ((SELECT jinxed.blind_hidden_tasks())::uuid[])))));
DROP POLICY git_pr_reviews_blind ON jinxed.git_pr_reviews;
CREATE POLICY git_pr_reviews_blind ON jinxed.git_pr_reviews AS RESTRICTIVE FOR SELECT TO jinxed_app
  USING (EXISTS (SELECT 1 FROM jinxed.git_pull_requests pr
                  WHERE pr.organization_id = git_pr_reviews.organization_id
                    AND pr.project_id = git_pr_reviews.project_id
                    AND pr.id = git_pr_reviews.pull_request_id
                    AND (pr.task_id IS NULL
                         OR NOT (pr.task_id = ANY ((SELECT jinxed.blind_hidden_tasks())::uuid[])))));
DROP POLICY approvals_blind ON jinxed.approvals;
CREATE POLICY approvals_blind ON jinxed.approvals AS RESTRICTIVE FOR SELECT TO jinxed_app
  USING (EXISTS (SELECT 1 FROM jinxed.action_requests r
                  WHERE r.organization_id = approvals.organization_id AND r.project_id = approvals.project_id
                    AND r.id = approvals.action_request_id
                    AND (r.task_id IS NULL
                         OR NOT (r.task_id = ANY ((SELECT jinxed.blind_hidden_tasks())::uuid[])))));
DROP POLICY action_executions_blind ON jinxed.action_executions;
CREATE POLICY action_executions_blind ON jinxed.action_executions AS RESTRICTIVE FOR SELECT TO jinxed_app
  USING (EXISTS (SELECT 1 FROM jinxed.action_requests r
                  WHERE r.organization_id = action_executions.organization_id
                    AND r.project_id = action_executions.project_id
                    AND r.id = action_executions.action_request_id
                    AND (r.task_id IS NULL
                         OR NOT (r.task_id = ANY ((SELECT jinxed.blind_hidden_tasks())::uuid[])))));

-- (the requeued row turns PENDING inside the owner's UPDATE and must stay readable to them, so the narrowing is by
-- caller, not by status; owners/admins see the same payloads on the project feed anyway)
DROP POLICY outbox_read ON jinxed.outbox;
CREATE POLICY outbox_read ON jinxed.outbox FOR SELECT TO jinxed_app
  USING (jinxed.project_in_scope(organization_id, project_id)
         AND (jinxed.caller_is_system()
              OR jinxed.caller_project_roles(organization_id, project_id)
                 && ARRAY['project_owner', 'project_admin']));
CREATE POLICY outbox_blind ON jinxed.outbox AS RESTRICTIVE FOR SELECT TO jinxed_app
  USING (NOT (project_id = ANY ((SELECT jinxed.blind_projects())::uuid[])));
CREATE POLICY dead_letters_blind ON jinxed.dead_letters AS RESTRICTIVE FOR SELECT TO jinxed_app
  USING (NOT (project_id = ANY ((SELECT jinxed.blind_projects())::uuid[])));

RESET ROLE;

-- Replaced as the migration user because the function is owned by jinxed_definer (owner and grants are kept).
CREATE OR REPLACE FUNCTION jinxed.approval_revoke(p_org uuid, p_project uuid, p_id uuid, p_expected_version int)
  RETURNS int
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = jinxed, pg_temp AS $$
  DECLARE a record;
  BEGIN
    IF NOT jinxed.project_in_scope(p_org, p_project) THEN
      RAISE EXCEPTION 'not found' USING ERRCODE = 'JX404';
    END IF;
    SELECT * INTO a FROM jinxed.approvals x
      WHERE x.organization_id = p_org AND x.project_id = p_project AND x.id = p_id FOR UPDATE;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'not found' USING ERRCODE = 'JX404';
    END IF;
    -- m-c (WP-09 review round 3): like approval_decide, a principal from whom the request's task is hidden by the
    -- blind lock cannot revoke (or learn of) the approval — indistinguishable from a missing approval.
    IF EXISTS (SELECT 1 FROM jinxed.action_requests r
                WHERE r.organization_id = p_org AND r.project_id = p_project AND r.id = a.action_request_id
                  AND r.task_id IS NOT NULL
                  AND r.task_id = ANY (jinxed.blind_hidden_tasks_for(p_org, jinxed.current_principal_id()))) THEN
      RAISE EXCEPTION 'not found' USING ERRCODE = 'JX404';
    END IF;
    IF a.requested_by <> jinxed.current_principal_id()
       AND NOT jinxed.caller_project_roles(p_org, p_project) && ARRAY['project_owner','project_admin'] THEN
      RAISE EXCEPTION 'revoking requires the requester or project_owner/project_admin' USING ERRCODE = 'JX403';
    END IF;
    IF a.version <> p_expected_version THEN
      RAISE EXCEPTION 'stale approval version' USING ERRCODE = 'JX409';
    END IF;
    IF a.status NOT IN ('requested', 'approved') THEN
      RAISE EXCEPTION 'approval cannot be revoked in its current state' USING ERRCODE = 'JX409';
    END IF;
    UPDATE jinxed.approvals x
      SET status = 'revoked', revoked_by = jinxed.current_principal_id(), revoked_at = now(), version = x.version + 1
      WHERE x.organization_id = p_org AND x.project_id = p_project AND x.id = p_id;
    RETURN a.version + 1;
  END $$;
