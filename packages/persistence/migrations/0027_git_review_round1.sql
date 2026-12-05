-- 0027 (WP-10 review round 1). 0001–0026 are frozen; functions are replaced and policies re-created here.
--
-- B1  The verification candidate is the pushed TREE, not a label: every push records the server-computed digest of
--     the tree at its new head (read back from the provider by the executor), the run derives
--     candidate_tree_digest from it at freeze (never from the agent), the trusted runner materialises and re-hashes
--     that tree, and the merge intent requires the verified digest to be the digest recorded for the expected head.
--     Zone C/D reviewers read the pushed diff through zone_candidate_git (same zone/lock rules as candidate artifacts).
-- M1  Approvals count only from reviewers with write/maintain/admin permission as the provider reports it
--     (git_pr_reviews.reviewer_permission, mirrored by the system), never the installation's bot login
--     (git_installations.bot_login) or `[bot]` identities.
-- M2  Merge outcomes and provider mirrors (pull requests, issues, merge attempt status) are written by the SYSTEM
--     principal only: a merge requester, a contributor or a lease holder can no longer forge `merged`, a head SHA or
--     an author. Human/agent actions reach the mirrors only through provider-confirmed results written as system.
-- m1  Checks are mirrored per (name, source); the gate requires every source of a name to be green.
-- m2  An installation (provider, external_id) is active in at most ONE project.
-- m4  Webhook receipts are also deduplicated by the body digest (the delivery id is not covered by every
--     provider's signature).
-- m6  CHANGES_REQUESTED: the latest decisive review per reviewer blocks whatever SHA it was given for.

SET ROLE jinxed_owner;
SET search_path = jinxed;

-- ---------------------------------------------------------------------------------------------------------------
-- B1: tree digests
ALTER TABLE jinxed.git_pushes ADD COLUMN tree_digest text CHECK (tree_digest ~ '^[0-9a-f]{64}$');
ALTER TABLE jinxed.verification_runs
  ADD COLUMN candidate_tree_digest text CHECK (candidate_tree_digest ~ '^[0-9a-f]{64}$');

CREATE OR REPLACE FUNCTION jinxed.verification_runs_git_bind() RETURNS trigger
  LANGUAGE plpgsql SET search_path = jinxed, pg_temp AS $$
  DECLARE p record;
  BEGIN
    IF TG_OP = 'INSERT' THEN
      NEW.candidate_repository_id := NULL; NEW.candidate_branch := NULL; NEW.candidate_head_sha := NULL;
      NEW.candidate_tree_digest := NULL;
      RETURN NEW;
    END IF;
    IF OLD.candidate_digest IS NULL AND NEW.candidate_digest IS NOT NULL AND NEW.candidate_attempt_id IS NOT NULL THEN
      -- server fact: the LAST push of the candidate attempt (the attempt that produced the stored result)
      SELECT g.repository_id, g.branch, g.new_sha, g.tree_digest INTO p FROM jinxed.git_pushes g
        WHERE g.organization_id = NEW.organization_id AND g.project_id = NEW.project_id
          AND g.task_id = NEW.subject_task_id AND g.attempt_id = NEW.candidate_attempt_id
        ORDER BY g.created_at DESC, g.id DESC LIMIT 1;
      IF FOUND THEN
        NEW.candidate_repository_id := p.repository_id;
        NEW.candidate_branch := p.branch;
        NEW.candidate_head_sha := p.new_sha;
        NEW.candidate_tree_digest := p.tree_digest;
      ELSE
        NEW.candidate_repository_id := NULL; NEW.candidate_branch := NULL; NEW.candidate_head_sha := NULL;
        NEW.candidate_tree_digest := NULL;
      END IF;
    ELSE
      NEW.candidate_repository_id := OLD.candidate_repository_id;
      NEW.candidate_branch := OLD.candidate_branch;
      NEW.candidate_head_sha := OLD.candidate_head_sha;
      NEW.candidate_tree_digest := OLD.candidate_tree_digest;
    END IF;
    RETURN NEW;
  END $$;

-- ---------------------------------------------------------------------------------------------------------------
-- M1: reviewer permission + the installation's own provider identity
ALTER TABLE jinxed.git_pr_reviews ADD COLUMN reviewer_permission text
  CHECK (reviewer_permission IN ('admin', 'maintain', 'write', 'triage', 'read', 'none'));
GRANT UPDATE (reviewer_permission) ON jinxed.git_pr_reviews TO jinxed_app;
ALTER TABLE jinxed.git_installations ADD COLUMN bot_login text
  CHECK (bot_login ~ '^[A-Za-z0-9][A-Za-z0-9._-]{0,90}(\[bot\])?$');

-- ---------------------------------------------------------------------------------------------------------------
-- m1: one mirror row per (sha, name, source)
ALTER TABLE jinxed.git_checks ADD COLUMN source text NOT NULL DEFAULT 'run:unknown'
  CHECK (source ~ '^(status|run:[A-Za-z0-9._-]{1,60})$');
ALTER TABLE jinxed.git_checks DROP CONSTRAINT git_checks_repository_id_sha_name_key;
ALTER TABLE jinxed.git_checks ADD CONSTRAINT git_checks_repository_id_sha_name_source_key
  UNIQUE (repository_id, sha, name, source);

-- m2: an installation is active in one project only
DROP INDEX jinxed.git_installations_active;
CREATE UNIQUE INDEX git_installations_active ON jinxed.git_installations (provider, external_id)
  WHERE status = 'active';

-- m4: body digest dedup
ALTER TABLE jinxed.git_webhook_receipts ADD COLUMN body_sha256 text CHECK (body_sha256 ~ '^[0-9a-f]{64}$');
CREATE UNIQUE INDEX git_webhook_receipts_body ON jinxed.git_webhook_receipts (provider, repository_id, body_sha256)
  WHERE body_sha256 IS NOT NULL;

-- ---------------------------------------------------------------------------------------------------------------
-- M2: mirrors and merge outcomes are system-written
DROP POLICY git_merge_attempts_update ON jinxed.git_merge_attempts;
CREATE POLICY git_merge_attempts_update ON jinxed.git_merge_attempts FOR UPDATE TO jinxed_app
  USING (jinxed.project_in_scope(organization_id, project_id) AND jinxed.caller_is_system())
  WITH CHECK (jinxed.project_in_scope(organization_id, project_id) AND jinxed.caller_is_system());

DROP POLICY git_pull_requests_insert ON jinxed.git_pull_requests;
DROP POLICY git_pull_requests_update ON jinxed.git_pull_requests;
CREATE POLICY git_pull_requests_insert ON jinxed.git_pull_requests FOR INSERT TO jinxed_app
  WITH CHECK (jinxed.project_in_scope(organization_id, project_id) AND jinxed.caller_is_system());
CREATE POLICY git_pull_requests_update ON jinxed.git_pull_requests FOR UPDATE TO jinxed_app
  USING (jinxed.project_in_scope(organization_id, project_id) AND jinxed.caller_is_system())
  WITH CHECK (jinxed.project_in_scope(organization_id, project_id) AND jinxed.caller_is_system());

DROP POLICY git_issues_insert ON jinxed.git_issues;
DROP POLICY git_issues_update ON jinxed.git_issues;
CREATE POLICY git_issues_insert ON jinxed.git_issues FOR INSERT TO jinxed_app
  WITH CHECK (jinxed.project_in_scope(organization_id, project_id) AND jinxed.caller_is_system());
CREATE POLICY git_issues_update ON jinxed.git_issues FOR UPDATE TO jinxed_app
  USING (jinxed.project_in_scope(organization_id, project_id) AND jinxed.caller_is_system())
  WITH CHECK (jinxed.project_in_scope(organization_id, project_id) AND jinxed.caller_is_system());

-- ---------------------------------------------------------------------------------------------------------------
-- Merge intent guard: + tree binding (B1), approver permission and bot login (M1), changes requested at any SHA (m6)
CREATE OR REPLACE FUNCTION jinxed.git_merge_attempts_guard() RETURNS trigger
  LANGUAGE plpgsql SET search_path = jinxed, pg_temp AS $$
  DECLARE pr record; repo record; v record; bot text; missing int; bad int; approvals int; changes int;
  BEGIN
    IF TG_OP = 'UPDATE' THEN
      IF NEW.pull_request_id <> OLD.pull_request_id OR NEW.expected_head_sha <> OLD.expected_head_sha
         OR NEW.verification_run_id <> OLD.verification_run_id OR NEW.requested_by <> OLD.requested_by
         OR NEW.idempotency_key <> OLD.idempotency_key OR NEW.gate_report <> OLD.gate_report THEN
        RAISE EXCEPTION 'immutable merge attempt column' USING ERRCODE = 'JX409';
      END IF;
      IF NEW.status IS DISTINCT FROM OLD.status AND NOT (
           (OLD.status = 'requested' AND NEW.status IN ('uncertain', 'merged', 'failed'))
           OR (OLD.status = 'uncertain' AND NEW.status IN ('merged', 'failed'))) THEN
        RAISE EXCEPTION 'invalid merge attempt transition % -> %', OLD.status, NEW.status USING ERRCODE = 'JX409';
      END IF;
      IF NEW.status = 'merged' AND NEW.merge_sha IS NULL THEN
        RAISE EXCEPTION 'a merged attempt carries the provider merge sha' USING ERRCODE = 'JX409';
      END IF;
      NEW.version := OLD.version + 1;
      NEW.updated_at := now();
      RETURN NEW;
    END IF;
    IF NEW.status <> 'requested' OR NEW.merge_sha IS NOT NULL OR NEW.requested_by <> jinxed.current_principal_id() THEN
      RAISE EXCEPTION 'a merge attempt starts as requested by the caller' USING ERRCODE = 'JX409';
    END IF;
    -- one merge intent at a time per PR (the requester cannot row-lock the system-written mirror: M2)
    PERFORM pg_advisory_xact_lock(hashtextextended('jinxed.git_merge:' || NEW.pull_request_id::text, 0));
    SELECT * INTO pr FROM jinxed.git_pull_requests
      WHERE organization_id = NEW.organization_id AND project_id = NEW.project_id AND id = NEW.pull_request_id;
    IF NOT FOUND THEN RAISE EXCEPTION 'pull request not found' USING ERRCODE = 'JX404'; END IF;
    IF EXISTS (SELECT 1 FROM jinxed.git_merge_attempts a WHERE a.organization_id = NEW.organization_id
               AND a.project_id = NEW.project_id AND a.pull_request_id = NEW.pull_request_id
               AND a.status IN ('requested', 'uncertain', 'merged')) THEN
      RAISE EXCEPTION 'MERGE_GATE: MERGE_IN_PROGRESS' USING ERRCODE = 'JX409';
    END IF;
    SELECT * INTO repo FROM jinxed.git_repositories
      WHERE organization_id = pr.organization_id AND project_id = pr.project_id AND id = pr.repository_id;
    IF repo.status <> 'active' THEN RAISE EXCEPTION 'MERGE_GATE: REPOSITORY_NOT_ACTIVE' USING ERRCODE = 'JX409'; END IF;
    SELECT i.bot_login INTO bot FROM jinxed.git_installations i
      WHERE i.organization_id = repo.organization_id AND i.project_id = repo.project_id AND i.id = repo.installation_id;
    IF pr.state <> 'open' THEN RAISE EXCEPTION 'MERGE_GATE: PR_NOT_OPEN' USING ERRCODE = 'JX409'; END IF;
    IF pr.draft OR pr.from_fork THEN RAISE EXCEPTION 'MERGE_GATE: PR_DRAFT_OR_FORK' USING ERRCODE = 'JX409'; END IF;
    IF pr.merge_state NOT IN ('none', 'failed') THEN
      RAISE EXCEPTION 'MERGE_GATE: MERGE_IN_PROGRESS' USING ERRCODE = 'JX409';
    END IF;
    IF pr.head_sha <> NEW.expected_head_sha THEN
      RAISE EXCEPTION 'MERGE_GATE: STALE_HEAD_SHA' USING ERRCODE = 'JX409';
    END IF;
    IF NOT (pr.base_branch = ANY (repo.allowed_target_branches)) THEN
      RAISE EXCEPTION 'MERGE_GATE: TARGET_BRANCH_NOT_ALLOWED' USING ERRCODE = 'JX409';
    END IF;
    IF pr.task_id IS NULL OR pr.head_branch <> 'jinxed/task-' || pr.task_id::text THEN
      RAISE EXCEPTION 'MERGE_GATE: PR_NOT_TASK_BRANCH' USING ERRCODE = 'JX409';
    END IF;
    -- verification: the named run is the DECIDED/ACCEPTED run of the PR's task bound to exactly this head
    SELECT * INTO v FROM jinxed.verification_runs
      WHERE organization_id = NEW.organization_id AND project_id = NEW.project_id AND id = NEW.verification_run_id;
    IF NOT FOUND OR v.subject_task_id <> pr.task_id OR v.status <> 'DECIDED' OR v.outcome IS DISTINCT FROM 'ACCEPTED' THEN
      RAISE EXCEPTION 'MERGE_GATE: VERIFICATION_NOT_ACCEPTED' USING ERRCODE = 'JX409';
    END IF;
    IF v.candidate_head_sha IS DISTINCT FROM NEW.expected_head_sha
       OR v.candidate_repository_id IS DISTINCT FROM pr.repository_id THEN
      RAISE EXCEPTION 'MERGE_GATE: VERIFICATION_NOT_AT_HEAD' USING ERRCODE = 'JX409';
    END IF;
    -- B1: the verified tree is the tree recorded for this head by the push (server digest)
    IF v.candidate_tree_digest IS NULL OR NOT EXISTS (
         SELECT 1 FROM jinxed.git_pushes g
          WHERE g.organization_id = pr.organization_id AND g.project_id = pr.project_id
            AND g.repository_id = pr.repository_id AND g.task_id = pr.task_id
            AND g.new_sha = NEW.expected_head_sha AND g.tree_digest = v.candidate_tree_digest) THEN
      RAISE EXCEPTION 'MERGE_GATE: VERIFICATION_TREE_MISMATCH' USING ERRCODE = 'JX409';
    END IF;
    IF EXISTS (SELECT 1 FROM jinxed.verification_runs x WHERE x.subject_task_id = pr.task_id
               AND x.created_at > v.created_at) THEN
      RAISE EXCEPTION 'MERGE_GATE: VERIFICATION_SUPERSEDED' USING ERRCODE = 'JX409';
    END IF;
    -- CI at the head SHA: every required check present; every mirrored source of every name green, nothing pending
    SELECT count(*) INTO missing FROM unnest(repo.required_checks) rc(name)
      WHERE NOT EXISTS (SELECT 1 FROM jinxed.git_checks c WHERE c.repository_id = pr.repository_id
                        AND c.sha = NEW.expected_head_sha AND c.name = rc.name);
    SELECT count(*) INTO bad FROM jinxed.git_checks c WHERE c.repository_id = pr.repository_id
      AND c.sha = NEW.expected_head_sha
      AND (c.status <> 'completed' OR c.conclusion IS NULL OR c.conclusion NOT IN ('success', 'neutral', 'skipped'));
    IF missing > 0 OR bad > 0 OR NOT EXISTS (SELECT 1 FROM jinxed.git_checks c
        WHERE c.repository_id = pr.repository_id AND c.sha = NEW.expected_head_sha) THEN
      RAISE EXCEPTION 'MERGE_GATE: CI_NOT_GREEN' USING ERRCODE = 'JX409';
    END IF;
    -- reviews: latest decisive review per reviewer (any SHA); never the author, the installation's bot login or a
    -- `[bot]` identity. Changes requested block whatever SHA they were given for; an approval counts only AT the
    -- expected head and only from a reviewer with write/maintain/admin permission (provider fact, system-mirrored).
    WITH latest AS (
      SELECT DISTINCT ON (r.reviewer) r.reviewer, r.state, r.commit_sha, r.reviewer_permission
        FROM jinxed.git_pr_reviews r
        WHERE r.pull_request_id = pr.id AND r.state <> 'COMMENTED'
        ORDER BY r.reviewer, r.submitted_at DESC, r.provider_review_id DESC)
    SELECT count(*) FILTER (WHERE state = 'APPROVED' AND commit_sha = NEW.expected_head_sha
                              AND reviewer_permission IN ('admin', 'maintain', 'write')),
           count(*) FILTER (WHERE state = 'CHANGES_REQUESTED')
      INTO approvals, changes FROM latest
      WHERE reviewer <> pr.author AND reviewer NOT LIKE '%[bot]' AND reviewer IS DISTINCT FROM bot;
    IF changes > 0 THEN RAISE EXCEPTION 'MERGE_GATE: CHANGES_REQUESTED' USING ERRCODE = 'JX409'; END IF;
    IF approvals < repo.required_approvals THEN
      RAISE EXCEPTION 'MERGE_GATE: APPROVALS_MISSING' USING ERRCODE = 'JX409';
    END IF;
    RETURN NEW;
  END $$;

-- ---------------------------------------------------------------------------------------------------------------
-- B1: the Git candidate of the caller's zone C/D attempt, after the blind lock (same rules as candidate artifacts:
-- zone_candidate_artifact). Ids and digests only; the content is read from the provider by the system and re-hashed.
CREATE FUNCTION jinxed.zone_candidate_git(p_org uuid, p_project uuid, p_attempt uuid)
  RETURNS TABLE (o_run_id uuid, o_repository_id uuid, o_branch text, o_head_sha text, o_tree_digest text,
                 o_base_sha text)
  LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = jinxed, pg_temp AS $$
  BEGIN
    IF NOT jinxed.project_in_scope(p_org, p_project) THEN
      RETURN;
    END IF;
    RETURN QUERY
      SELECT v.id, v.candidate_repository_id, v.candidate_branch, v.candidate_head_sha, v.candidate_tree_digest,
             v.candidate -> 'git' ->> 'baseSha'
        FROM jinxed.task_attempts x
        JOIN jinxed.tasks t ON t.organization_id = x.organization_id AND t.project_id = x.project_id AND t.id = x.task_id
        JOIN jinxed.verification_runs v ON v.organization_id = t.organization_id AND v.project_id = t.project_id
          AND v.id = t.verification_run_id
        JOIN jinxed.review_locks l ON l.run_id = v.id
        WHERE x.organization_id = p_org AND x.project_id = p_project AND x.id = p_attempt
          AND x.holder_id = jinxed.current_principal_id() AND x.status = 'ACTIVE'
          AND x.zone IN ('C_ADVERSARIAL', 'D_ARBITRATION') AND t.zone = x.zone
          AND v.status IN ('OPEN', 'ESCALATED')
          AND v.candidate_head_sha IS NOT NULL AND v.candidate_tree_digest IS NOT NULL;
  END $$;

RESET ROLE;

ALTER FUNCTION jinxed.zone_candidate_git(uuid, uuid, uuid) OWNER TO jinxed_definer;
REVOKE EXECUTE ON FUNCTION jinxed.zone_candidate_git(uuid, uuid, uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION jinxed.zone_candidate_git(uuid, uuid, uuid) TO jinxed_app;
