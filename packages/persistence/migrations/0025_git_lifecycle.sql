-- 0025 (WP-10): Git provider registry, issues, pull requests, SHA-bound merge gate, webhooks, releases.
-- 0001–0024 are not edited.
--
-- * git_installations / git_repositories: the per-project repository registry (human project owner/admin only).
--   Installation key + webhook secret are secret_refs NAMES (material only through the secret broker). A provider
--   repository is active in at most ONE project (webhooks route to exactly one project).
-- * git_task_branches / git_pushes: one branch per task; a push is recorded only by the CURRENT lease holder of the
--   attempt (caller_attempt_valid); pushes are append-only.
-- * git_issues / git_issue_task_links / git_pull_requests / git_pr_reviews / git_checks: provider mirrors written by
--   the system (webhook/poll reconciliation) and by the broker executors of the acting principal.
-- * git_merge_attempts: the merge intent. INSERT is refused by the database unless the PR head equals the expected
--   head, a DECIDED/ACCEPTED verification run of the PR's task is bound to exactly that head SHA, every required
--   check is green AT that SHA and enough human approvals exist AT that SHA (T-014/T-017). The PR's merge_state is
--   tied to the attempts (requested/uncertain/merged/failed).
-- * verification_runs.candidate_head_sha: derived by the DATABASE at candidate freeze from the pushes of the
--   candidate attempt (never from agent output) — the verification candidate is bound to a Git commit (ADR-0024).
-- * git_webhook_receipts: verified deliveries only, UNIQUE (provider, delivery_id) → replay/dedup.
-- * Events issue.synced / pr.created / pr.merged come from definer triggers; the runtime role cannot forge them.

SET ROLE jinxed_owner;
SET search_path = jinxed;

CREATE FUNCTION jinxed.git_caller_may_write(p_org uuid, p_project uuid, p_task uuid) RETURNS boolean
  LANGUAGE sql STABLE SET search_path = jinxed, pg_temp AS $$
    SELECT jinxed.project_in_scope(p_org, p_project) AND (
      jinxed.caller_is_system()
      OR (jinxed.caller_is_human()
          AND jinxed.caller_project_roles(p_org, p_project)
              && ARRAY['project_owner', 'project_admin', 'operator', 'contributor'])
      OR (p_task IS NOT NULL AND jinxed.caller_holds_lease(p_org, p_project, p_task)))
  $$;

CREATE FUNCTION jinxed.git_caller_is_manager(p_org uuid, p_project uuid) RETURNS boolean
  LANGUAGE sql STABLE SET search_path = jinxed, pg_temp AS $$
    SELECT jinxed.project_in_scope(p_org, p_project) AND jinxed.caller_is_human()
      AND jinxed.caller_project_roles(p_org, p_project) && ARRAY['project_owner', 'project_admin']
  $$;

-- ---------------------------------------------------------------------------------------------------------------
-- Registry
CREATE TABLE jinxed.git_installations (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL,
  project_id uuid NOT NULL,
  provider text NOT NULL CHECK (provider IN ('fake', 'github')),
  external_id text NOT NULL CHECK (external_id ~ '^[A-Za-z0-9._-]{1,64}$'),
  key_secret_name text NOT NULL CHECK (key_secret_name ~ '^[a-z0-9][a-z0-9-]{1,62}$'),
  webhook_secret_name text NOT NULL CHECK (webhook_secret_name ~ '^[a-z0-9][a-z0-9-]{1,62}$'),
  permissions text[] NOT NULL CHECK (permissions <@ ARRAY['read', 'write', 'merge'] AND cardinality(permissions) >= 1),
  status text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'revoked')),
  version int NOT NULL DEFAULT 1,
  created_by uuid NOT NULL REFERENCES jinxed.users(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (organization_id, project_id, id),
  FOREIGN KEY (organization_id, project_id) REFERENCES jinxed.projects(organization_id, id),
  FOREIGN KEY (organization_id, project_id, key_secret_name) REFERENCES jinxed.secret_refs(organization_id, project_id, name),
  FOREIGN KEY (organization_id, project_id, webhook_secret_name)
    REFERENCES jinxed.secret_refs(organization_id, project_id, name)
);
CREATE UNIQUE INDEX git_installations_active ON jinxed.git_installations (project_id, provider, external_id)
  WHERE status = 'active';

CREATE TABLE jinxed.git_repositories (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL,
  project_id uuid NOT NULL,
  installation_id uuid NOT NULL,
  provider text NOT NULL CHECK (provider IN ('fake', 'github')),
  provider_repo_id text NOT NULL CHECK (provider_repo_id ~ '^[0-9]{1,20}$'),
  full_name text NOT NULL CHECK (full_name ~ '^[A-Za-z0-9._-]{1,100}/[A-Za-z0-9._-]{1,100}$'),
  default_branch text NOT NULL CHECK (length(default_branch) BETWEEN 1 AND 200),
  visibility text NOT NULL CHECK (visibility IN ('public', 'private', 'internal')),
  allowed_target_branches text[] NOT NULL CHECK (cardinality(allowed_target_branches) BETWEEN 1 AND 20),
  protected_paths text[] NOT NULL DEFAULT '{}' CHECK (cardinality(protected_paths) <= 100),
  required_checks text[] NOT NULL DEFAULT '{}' CHECK (cardinality(required_checks) <= 50),
  required_approvals int NOT NULL DEFAULT 1 CHECK (required_approvals BETWEEN 1 AND 10),
  issue_task_labels text[] NOT NULL DEFAULT '{}' CHECK (cardinality(issue_task_labels) <= 20),
  merge_method text NOT NULL DEFAULT 'merge' CHECK (merge_method IN ('merge', 'squash', 'rebase')),
  status text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'revoked')),
  last_reconciled_at timestamptz,
  version int NOT NULL DEFAULT 1,
  created_by uuid NOT NULL REFERENCES jinxed.users(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (organization_id, project_id, id),
  FOREIGN KEY (organization_id, project_id, installation_id)
    REFERENCES jinxed.git_installations(organization_id, project_id, id)
);
-- A provider repository is active in exactly one project (webhook routing, no cross-project confusion).
CREATE UNIQUE INDEX git_repositories_active ON jinxed.git_repositories (provider, provider_repo_id)
  WHERE status = 'active';
CREATE INDEX git_repositories_project_idx ON jinxed.git_repositories (organization_id, project_id);

-- ---------------------------------------------------------------------------------------------------------------
-- Branches and pushes
CREATE TABLE jinxed.git_task_branches (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL,
  project_id uuid NOT NULL,
  repository_id uuid NOT NULL,
  task_id uuid NOT NULL,
  branch text NOT NULL CHECK (branch ~ '^jinxed/task-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'),
  base_branch text NOT NULL,
  base_sha text NOT NULL CHECK (base_sha ~ '^[0-9a-f]{40}$'),
  head_sha text NOT NULL CHECK (head_sha ~ '^[0-9a-f]{40}$'),
  created_by uuid NOT NULL REFERENCES jinxed.users(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (organization_id, project_id, id),
  UNIQUE (repository_id, task_id),
  UNIQUE (repository_id, branch),
  FOREIGN KEY (organization_id, project_id, repository_id)
    REFERENCES jinxed.git_repositories(organization_id, project_id, id),
  FOREIGN KEY (organization_id, project_id, task_id) REFERENCES jinxed.tasks(organization_id, project_id, id),
  CHECK (branch = 'jinxed/task-' || task_id::text)
);

CREATE TABLE jinxed.git_pushes (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL,
  project_id uuid NOT NULL,
  repository_id uuid NOT NULL,
  task_id uuid NOT NULL,
  attempt_id uuid NOT NULL,
  branch text NOT NULL,
  parent_sha text NOT NULL CHECK (parent_sha ~ '^[0-9a-f]{40}$'),
  new_sha text NOT NULL CHECK (new_sha ~ '^[0-9a-f]{40}$'),
  base_sha text NOT NULL CHECK (base_sha ~ '^[0-9a-f]{40}$'),
  changed_paths text[] NOT NULL CHECK (cardinality(changed_paths) <= 2000),
  pushed_by uuid NOT NULL REFERENCES jinxed.users(id),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  UNIQUE (organization_id, project_id, id),
  FOREIGN KEY (organization_id, project_id, repository_id)
    REFERENCES jinxed.git_repositories(organization_id, project_id, id),
  FOREIGN KEY (organization_id, project_id, task_id) REFERENCES jinxed.tasks(organization_id, project_id, id),
  FOREIGN KEY (repository_id, task_id) REFERENCES jinxed.git_task_branches(repository_id, task_id),
  CHECK (branch = 'jinxed/task-' || task_id::text)
);
CREATE INDEX git_pushes_attempt_idx ON jinxed.git_pushes (attempt_id, created_at DESC);

-- ---------------------------------------------------------------------------------------------------------------
-- Issues
CREATE TABLE jinxed.git_issues (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL,
  project_id uuid NOT NULL,
  repository_id uuid NOT NULL,
  number int NOT NULL CHECK (number > 0),
  provider_issue_id text NOT NULL CHECK (provider_issue_id ~ '^[A-Za-z0-9_=-]{1,64}$'),
  -- untrusted provider text: bounded, stored as data, never interpreted
  title text NOT NULL CHECK (length(title) <= 300),
  body text NOT NULL CHECK (length(body) <= 16000),
  state text NOT NULL CHECK (state IN ('open', 'closed')),
  labels text[] NOT NULL DEFAULT '{}' CHECK (cardinality(labels) <= 50),
  author text NOT NULL CHECK (length(author) <= 100),
  triage_category text NOT NULL CHECK (triage_category IN ('security', 'bug', 'feature', 'maintenance', 'unknown')),
  triage_priority text NOT NULL CHECK (triage_priority IN ('p0', 'p1', 'p2', 'p3')),
  confidential boolean NOT NULL,
  dedup_key text NOT NULL CHECK (dedup_key ~ '^dk1:[0-9a-f]{40}$'),
  origin_task_id uuid,
  provider_updated_at timestamptz,
  synced_at timestamptz NOT NULL DEFAULT now(),
  version int NOT NULL DEFAULT 1,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (organization_id, project_id, id),
  UNIQUE (repository_id, number),
  FOREIGN KEY (organization_id, project_id, repository_id)
    REFERENCES jinxed.git_repositories(organization_id, project_id, id),
  FOREIGN KEY (organization_id, project_id, origin_task_id) REFERENCES jinxed.tasks(organization_id, project_id, id)
);
CREATE INDEX git_issues_dedup_idx ON jinxed.git_issues (repository_id, dedup_key);

CREATE TABLE jinxed.git_issue_task_links (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL,
  project_id uuid NOT NULL,
  issue_id uuid NOT NULL UNIQUE,
  task_id uuid NOT NULL UNIQUE,
  source text NOT NULL CHECK (source IN ('label', 'manual')),
  created_by uuid NOT NULL REFERENCES jinxed.users(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (organization_id, project_id, id),
  FOREIGN KEY (organization_id, project_id, issue_id) REFERENCES jinxed.git_issues(organization_id, project_id, id),
  FOREIGN KEY (organization_id, project_id, task_id) REFERENCES jinxed.tasks(organization_id, project_id, id)
);

-- ---------------------------------------------------------------------------------------------------------------
-- Pull requests, reviews, checks
CREATE TABLE jinxed.git_pull_requests (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL,
  project_id uuid NOT NULL,
  repository_id uuid NOT NULL,
  number int NOT NULL CHECK (number > 0),
  provider_pr_id text NOT NULL CHECK (provider_pr_id ~ '^[A-Za-z0-9_=-]{1,64}$'),
  task_id uuid,
  title text NOT NULL CHECK (length(title) <= 300),
  body text NOT NULL CHECK (length(body) <= 20000),
  state text NOT NULL CHECK (state IN ('open', 'closed', 'merged')),
  head_branch text NOT NULL CHECK (length(head_branch) BETWEEN 1 AND 255),
  head_sha text NOT NULL CHECK (head_sha ~ '^[0-9a-f]{40}$'),
  base_branch text NOT NULL CHECK (length(base_branch) BETWEEN 1 AND 255),
  base_sha text NOT NULL CHECK (base_sha ~ '^[0-9a-f]{40}$'),
  draft boolean NOT NULL DEFAULT false,
  from_fork boolean NOT NULL DEFAULT false,
  author text NOT NULL CHECK (length(author) <= 100),
  mergeable boolean,
  merge_state text NOT NULL DEFAULT 'none' CHECK (merge_state IN ('none', 'requested', 'uncertain', 'merged', 'failed')),
  merge_sha text CHECK (merge_sha ~ '^[0-9a-f]{40}$'),
  provider_updated_at timestamptz,
  synced_at timestamptz NOT NULL DEFAULT now(),
  version int NOT NULL DEFAULT 1,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (organization_id, project_id, id),
  UNIQUE (repository_id, number),
  FOREIGN KEY (organization_id, project_id, repository_id)
    REFERENCES jinxed.git_repositories(organization_id, project_id, id),
  FOREIGN KEY (organization_id, project_id, task_id) REFERENCES jinxed.tasks(organization_id, project_id, id),
  CHECK (merge_state <> 'merged' OR merge_sha IS NOT NULL)
);
CREATE INDEX git_pull_requests_task_idx ON jinxed.git_pull_requests (task_id) WHERE task_id IS NOT NULL;
CREATE INDEX git_pull_requests_merge_idx ON jinxed.git_pull_requests (organization_id, project_id)
  WHERE merge_state IN ('requested', 'uncertain');

CREATE TABLE jinxed.git_pr_reviews (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL,
  project_id uuid NOT NULL,
  pull_request_id uuid NOT NULL,
  provider_review_id text NOT NULL CHECK (provider_review_id ~ '^[A-Za-z0-9_=-]{1,64}$'),
  reviewer text NOT NULL CHECK (length(reviewer) BETWEEN 1 AND 100),
  state text NOT NULL CHECK (state IN ('APPROVED', 'CHANGES_REQUESTED', 'COMMENTED', 'DISMISSED')),
  commit_sha text NOT NULL CHECK (commit_sha ~ '^[0-9a-f]{40}$'),
  submitted_at timestamptz NOT NULL,
  synced_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (organization_id, project_id, id),
  UNIQUE (pull_request_id, provider_review_id),
  FOREIGN KEY (organization_id, project_id, pull_request_id)
    REFERENCES jinxed.git_pull_requests(organization_id, project_id, id)
);

CREATE TABLE jinxed.git_checks (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL,
  project_id uuid NOT NULL,
  repository_id uuid NOT NULL,
  sha text NOT NULL CHECK (sha ~ '^[0-9a-f]{40}$'),
  name text NOT NULL CHECK (length(name) BETWEEN 1 AND 200),
  provider_check_id text NOT NULL CHECK (length(provider_check_id) BETWEEN 1 AND 64),
  status text NOT NULL CHECK (status IN ('queued', 'in_progress', 'completed')),
  conclusion text CHECK (conclusion IN ('success', 'failure', 'neutral', 'cancelled', 'skipped', 'timed_out',
                                        'action_required', 'stale')),
  completed_at timestamptz,
  synced_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (organization_id, project_id, id),
  UNIQUE (repository_id, sha, name),
  FOREIGN KEY (organization_id, project_id, repository_id)
    REFERENCES jinxed.git_repositories(organization_id, project_id, id)
);

-- ---------------------------------------------------------------------------------------------------------------
-- Merge attempts (intent → provider call → outcome; uncertain outcomes are reconciled, never retried blindly)
CREATE TABLE jinxed.git_merge_attempts (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL,
  project_id uuid NOT NULL,
  pull_request_id uuid NOT NULL,
  expected_head_sha text NOT NULL CHECK (expected_head_sha ~ '^[0-9a-f]{40}$'),
  verification_run_id uuid NOT NULL,
  method text NOT NULL CHECK (method IN ('merge', 'squash', 'rebase')),
  status text NOT NULL DEFAULT 'requested' CHECK (status IN ('requested', 'uncertain', 'merged', 'failed')),
  reason text CHECK (reason ~ '^[A-Z][A-Z0-9_]{1,63}$'),
  merge_sha text CHECK (merge_sha ~ '^[0-9a-f]{40}$'),
  gate_report jsonb NOT NULL CHECK (jsonb_typeof(gate_report) = 'object' AND pg_column_size(gate_report) <= 16384),
  idempotency_key text NOT NULL,
  requested_by uuid NOT NULL REFERENCES jinxed.users(id),
  version int NOT NULL DEFAULT 1,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (organization_id, project_id, id),
  UNIQUE (organization_id, project_id, idempotency_key),
  FOREIGN KEY (organization_id, project_id, pull_request_id)
    REFERENCES jinxed.git_pull_requests(organization_id, project_id, id),
  FOREIGN KEY (organization_id, project_id, verification_run_id)
    REFERENCES jinxed.verification_runs(organization_id, project_id, id),
  CHECK (status <> 'merged' OR merge_sha IS NOT NULL),
  CHECK (status NOT IN ('failed') OR reason IS NOT NULL)
);
CREATE UNIQUE INDEX git_merge_attempts_one_open ON jinxed.git_merge_attempts (pull_request_id)
  WHERE status IN ('requested', 'uncertain');

-- ---------------------------------------------------------------------------------------------------------------
-- Webhook receipts (verified deliveries only; dedup is global per provider)
CREATE TABLE jinxed.git_webhook_receipts (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL,
  project_id uuid NOT NULL,
  repository_id uuid,
  provider text NOT NULL CHECK (provider IN ('fake', 'github')),
  delivery_id text NOT NULL CHECK (delivery_id ~ '^[A-Za-z0-9._-]{1,100}$'),
  event text NOT NULL CHECK (event ~ '^[a-z_]{1,50}$'),
  action text NOT NULL CHECK (action ~ '^[a-z_]{0,50}$'),
  outcome text NOT NULL CHECK (outcome IN ('reconciled', 'ignored', 'failed')),
  reason text CHECK (reason ~ '^[A-Z][A-Z0-9_]{1,63}$'),
  received_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (organization_id, project_id, id),
  UNIQUE (provider, delivery_id),
  FOREIGN KEY (organization_id, project_id) REFERENCES jinxed.projects(organization_id, id),
  FOREIGN KEY (organization_id, project_id, repository_id)
    REFERENCES jinxed.git_repositories(organization_id, project_id, id)
);

-- ---------------------------------------------------------------------------------------------------------------
-- Releases (metadata, changelog, rollback plan; publishing goes through the Action Broker)
CREATE TABLE jinxed.git_releases (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL,
  project_id uuid NOT NULL,
  repository_id uuid NOT NULL,
  tag text NOT NULL CHECK (tag ~ '^v?[0-9]+\.[0-9]+\.[0-9]+(-[0-9A-Za-z.-]{1,40})?$'),
  target_sha text NOT NULL CHECK (target_sha ~ '^[0-9a-f]{40}$'),
  previous_sha text CHECK (previous_sha ~ '^[0-9a-f]{40}$'),
  pull_request_ids uuid[] NOT NULL DEFAULT '{}' CHECK (cardinality(pull_request_ids) <= 500),
  changelog text NOT NULL CHECK (length(changelog) <= 100000),
  rollback_plan jsonb NOT NULL CHECK (jsonb_typeof(rollback_plan) = 'object' AND pg_column_size(rollback_plan) <= 65536),
  status text NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'published')),
  provider_release_id text CHECK (provider_release_id ~ '^[A-Za-z0-9_=-]{1,64}$'),
  version int NOT NULL DEFAULT 1,
  created_by uuid NOT NULL REFERENCES jinxed.users(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (organization_id, project_id, id),
  UNIQUE (repository_id, tag),
  FOREIGN KEY (organization_id, project_id, repository_id)
    REFERENCES jinxed.git_repositories(organization_id, project_id, id),
  CHECK ((status = 'published') = (provider_release_id IS NOT NULL))
);

-- ---------------------------------------------------------------------------------------------------------------
-- Verification candidate bound to a Git commit (completes T-014's SHA part; ADR-0023 gap closed by ADR-0024)
ALTER TABLE jinxed.verification_runs
  ADD COLUMN candidate_repository_id uuid,
  ADD COLUMN candidate_branch text,
  ADD COLUMN candidate_head_sha text CHECK (candidate_head_sha ~ '^[0-9a-f]{40}$');

CREATE FUNCTION jinxed.verification_runs_git_bind() RETURNS trigger
  LANGUAGE plpgsql SET search_path = jinxed, pg_temp AS $$
  DECLARE p record;
  BEGIN
    IF TG_OP = 'INSERT' THEN
      NEW.candidate_repository_id := NULL; NEW.candidate_branch := NULL; NEW.candidate_head_sha := NULL;
      RETURN NEW;
    END IF;
    IF OLD.candidate_digest IS NULL AND NEW.candidate_digest IS NOT NULL AND NEW.candidate_attempt_id IS NOT NULL THEN
      -- server fact: the LAST push of the candidate attempt (the attempt that produced the stored result)
      SELECT g.repository_id, g.branch, g.new_sha INTO p FROM jinxed.git_pushes g
        WHERE g.organization_id = NEW.organization_id AND g.project_id = NEW.project_id
          AND g.task_id = NEW.subject_task_id AND g.attempt_id = NEW.candidate_attempt_id
        ORDER BY g.created_at DESC, g.id DESC LIMIT 1;
      IF FOUND THEN
        NEW.candidate_repository_id := p.repository_id;
        NEW.candidate_branch := p.branch;
        NEW.candidate_head_sha := p.new_sha;
      ELSE
        NEW.candidate_repository_id := NULL; NEW.candidate_branch := NULL; NEW.candidate_head_sha := NULL;
      END IF;
    ELSE
      NEW.candidate_repository_id := OLD.candidate_repository_id;
      NEW.candidate_branch := OLD.candidate_branch;
      NEW.candidate_head_sha := OLD.candidate_head_sha;
    END IF;
    RETURN NEW;
  END $$;
CREATE TRIGGER verification_runs_git_bind BEFORE INSERT OR UPDATE ON jinxed.verification_runs
  FOR EACH ROW EXECUTE FUNCTION jinxed.verification_runs_git_bind();

-- ---------------------------------------------------------------------------------------------------------------
-- Guards
CREATE FUNCTION jinxed.git_registry_guard() RETURNS trigger
  LANGUAGE plpgsql SET search_path = jinxed, pg_temp AS $$
  BEGIN
    IF TG_OP = 'UPDATE' THEN
      IF NEW.organization_id <> OLD.organization_id OR NEW.project_id <> OLD.project_id
         OR NEW.provider <> OLD.provider OR NEW.created_by <> OLD.created_by OR NEW.created_at <> OLD.created_at THEN
        RAISE EXCEPTION 'immutable registry column' USING ERRCODE = 'JX409';
      END IF;
      IF TG_TABLE_NAME = 'git_installations' AND NEW.external_id <> OLD.external_id THEN
        RAISE EXCEPTION 'immutable registry column' USING ERRCODE = 'JX409';
      END IF;
      IF TG_TABLE_NAME = 'git_repositories' AND (NEW.provider_repo_id <> OLD.provider_repo_id
         OR NEW.installation_id <> OLD.installation_id) THEN
        RAISE EXCEPTION 'immutable registry column' USING ERRCODE = 'JX409';
      END IF;
      IF OLD.status = 'revoked' AND NEW.status <> 'revoked' THEN
        RAISE EXCEPTION 'a revoked registry entry stays revoked (register again)' USING ERRCODE = 'JX409';
      END IF;
      NEW.version := OLD.version + 1;
      NEW.updated_at := now();
    END IF;
    RETURN NEW;
  END $$;
CREATE TRIGGER git_installations_guard BEFORE UPDATE ON jinxed.git_installations
  FOR EACH ROW EXECUTE FUNCTION jinxed.git_registry_guard();
CREATE TRIGGER git_repositories_guard BEFORE UPDATE ON jinxed.git_repositories
  FOR EACH ROW EXECUTE FUNCTION jinxed.git_registry_guard();

CREATE FUNCTION jinxed.git_repositories_insert_guard() RETURNS trigger
  LANGUAGE plpgsql SET search_path = jinxed, pg_temp AS $$
  DECLARE i record;
  BEGIN
    SELECT provider, status INTO i FROM jinxed.git_installations
      WHERE organization_id = NEW.organization_id AND project_id = NEW.project_id AND id = NEW.installation_id;
    IF NOT FOUND OR i.status <> 'active' OR i.provider <> NEW.provider THEN
      RAISE EXCEPTION 'installation not active for this provider' USING ERRCODE = 'JX409';
    END IF;
    RETURN NEW;
  END $$;
CREATE TRIGGER git_repositories_insert_guard BEFORE INSERT ON jinxed.git_repositories
  FOR EACH ROW EXECUTE FUNCTION jinxed.git_repositories_insert_guard();

CREATE FUNCTION jinxed.git_task_branches_guard() RETURNS trigger
  LANGUAGE plpgsql SET search_path = jinxed, pg_temp AS $$
  BEGIN
    IF TG_OP = 'UPDATE' AND (NEW.repository_id <> OLD.repository_id OR NEW.task_id <> OLD.task_id
       OR NEW.branch <> OLD.branch OR NEW.base_branch <> OLD.base_branch OR NEW.created_by <> OLD.created_by) THEN
      RAISE EXCEPTION 'immutable task branch column' USING ERRCODE = 'JX409';
    END IF;
    IF NOT EXISTS (SELECT 1 FROM jinxed.git_repositories r WHERE r.organization_id = NEW.organization_id
                   AND r.project_id = NEW.project_id AND r.id = NEW.repository_id AND r.status = 'active') THEN
      RAISE EXCEPTION 'repository not active' USING ERRCODE = 'JX409';
    END IF;
    IF TG_OP = 'UPDATE' THEN NEW.updated_at := now(); END IF;
    RETURN NEW;
  END $$;
CREATE TRIGGER git_task_branches_guard BEFORE INSERT OR UPDATE ON jinxed.git_task_branches
  FOR EACH ROW EXECUTE FUNCTION jinxed.git_task_branches_guard();

CREATE FUNCTION jinxed.git_pushes_guard() RETURNS trigger
  LANGUAGE plpgsql SET search_path = jinxed, pg_temp AS $$
  BEGIN
    -- the push moves the task branch: its recorded head must be the parent (no lost update / force push)
    UPDATE jinxed.git_task_branches SET head_sha = NEW.new_sha
      WHERE repository_id = NEW.repository_id AND task_id = NEW.task_id AND head_sha = NEW.parent_sha;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'push parent is not the recorded task branch head' USING ERRCODE = 'JX409';
    END IF;
    RETURN NEW;
  END $$;
CREATE TRIGGER git_pushes_guard BEFORE INSERT ON jinxed.git_pushes
  FOR EACH ROW EXECUTE FUNCTION jinxed.git_pushes_guard();
CREATE TRIGGER git_pushes_append_only BEFORE UPDATE OR DELETE ON jinxed.git_pushes
  FOR EACH ROW EXECUTE FUNCTION jinxed.append_only_guard();
CREATE TRIGGER git_webhook_receipts_append_only BEFORE UPDATE OR DELETE ON jinxed.git_webhook_receipts
  FOR EACH ROW EXECUTE FUNCTION jinxed.append_only_guard();
CREATE TRIGGER git_issue_task_links_append_only BEFORE UPDATE OR DELETE ON jinxed.git_issue_task_links
  FOR EACH ROW EXECUTE FUNCTION jinxed.append_only_guard();

CREATE FUNCTION jinxed.git_mirror_guard() RETURNS trigger
  LANGUAGE plpgsql SET search_path = jinxed, pg_temp AS $$
  BEGIN
    IF NEW.repository_id <> OLD.repository_id OR NEW.number <> OLD.number THEN
      RAISE EXCEPTION 'immutable mirror column' USING ERRCODE = 'JX409';
    END IF;
    IF TG_TABLE_NAME = 'git_issues' AND OLD.origin_task_id IS NOT NULL
       AND NEW.origin_task_id IS DISTINCT FROM OLD.origin_task_id THEN
      RAISE EXCEPTION 'immutable mirror column' USING ERRCODE = 'JX409';
    END IF;
    NEW.version := OLD.version + 1;
    NEW.synced_at := now();
    RETURN NEW;
  END $$;
CREATE TRIGGER git_issues_guard BEFORE UPDATE ON jinxed.git_issues
  FOR EACH ROW EXECUTE FUNCTION jinxed.git_mirror_guard();

-- PR: task binding is set once; merge_state follows the merge attempts (no forged "merged")
CREATE FUNCTION jinxed.git_pull_requests_guard() RETURNS trigger
  LANGUAGE plpgsql SET search_path = jinxed, pg_temp AS $$
  BEGIN
    IF TG_OP = 'INSERT' THEN
      IF NEW.merge_state <> 'none' OR NEW.merge_sha IS NOT NULL AND NEW.state <> 'merged' THEN
        RAISE EXCEPTION 'a new pull request has no jinxed merge' USING ERRCODE = 'JX409';
      END IF;
      RETURN NEW;
    END IF;
    IF NEW.repository_id <> OLD.repository_id OR NEW.number <> OLD.number OR NEW.provider_pr_id <> OLD.provider_pr_id
       OR (OLD.task_id IS NOT NULL AND NEW.task_id IS DISTINCT FROM OLD.task_id) THEN
      RAISE EXCEPTION 'immutable pull request column' USING ERRCODE = 'JX409';
    END IF;
    IF OLD.state = 'merged' AND NEW.state <> 'merged' THEN
      RAISE EXCEPTION 'a merged pull request stays merged' USING ERRCODE = 'JX409';
    END IF;
    IF NEW.merge_state IS DISTINCT FROM OLD.merge_state THEN
      IF NOT ((OLD.merge_state IN ('none', 'failed') AND NEW.merge_state = 'requested')
              OR (OLD.merge_state = 'requested' AND NEW.merge_state IN ('uncertain', 'merged', 'failed'))
              OR (OLD.merge_state = 'uncertain' AND NEW.merge_state IN ('merged', 'failed'))) THEN
        RAISE EXCEPTION 'invalid merge state transition % -> %', OLD.merge_state, NEW.merge_state
          USING ERRCODE = 'JX409';
      END IF;
      IF NOT EXISTS (SELECT 1 FROM jinxed.git_merge_attempts a
                     WHERE a.organization_id = NEW.organization_id AND a.project_id = NEW.project_id
                       AND a.pull_request_id = NEW.id AND a.status = NEW.merge_state
                       AND (NEW.merge_state <> 'merged' OR a.merge_sha = NEW.merge_sha)) THEN
        RAISE EXCEPTION 'merge state must follow a merge attempt' USING ERRCODE = 'JX409';
      END IF;
    END IF;
    NEW.version := OLD.version + 1;
    NEW.synced_at := now();
    RETURN NEW;
  END $$;
CREATE TRIGGER git_pull_requests_guard BEFORE INSERT OR UPDATE ON jinxed.git_pull_requests
  FOR EACH ROW EXECUTE FUNCTION jinxed.git_pull_requests_guard();

-- The database half of the merge gate (T-014/T-017). The TypeScript gate additionally reads the provider live
-- (protection, diff/protected paths, mergeability) right before the call; this guard makes a merge intent
-- impossible without verification, CI and human approvals bound to the expected head SHA.
CREATE FUNCTION jinxed.git_merge_attempts_guard() RETURNS trigger
  LANGUAGE plpgsql SET search_path = jinxed, pg_temp AS $$
  DECLARE pr record; repo record; v record; missing int; bad int; approvals int; changes int;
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
      NEW.version := OLD.version + 1;
      NEW.updated_at := now();
      RETURN NEW;
    END IF;
    IF NEW.status <> 'requested' OR NEW.merge_sha IS NOT NULL OR NEW.requested_by <> jinxed.current_principal_id() THEN
      RAISE EXCEPTION 'a merge attempt starts as requested by the caller' USING ERRCODE = 'JX409';
    END IF;
    SELECT * INTO pr FROM jinxed.git_pull_requests
      WHERE organization_id = NEW.organization_id AND project_id = NEW.project_id AND id = NEW.pull_request_id
      FOR UPDATE;
    IF NOT FOUND THEN RAISE EXCEPTION 'pull request not found' USING ERRCODE = 'JX404'; END IF;
    SELECT * INTO repo FROM jinxed.git_repositories
      WHERE organization_id = pr.organization_id AND project_id = pr.project_id AND id = pr.repository_id;
    IF repo.status <> 'active' THEN RAISE EXCEPTION 'MERGE_GATE: REPOSITORY_NOT_ACTIVE' USING ERRCODE = 'JX409'; END IF;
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
    IF EXISTS (SELECT 1 FROM jinxed.verification_runs x WHERE x.subject_task_id = pr.task_id
               AND x.created_at > v.created_at) THEN
      RAISE EXCEPTION 'MERGE_GATE: VERIFICATION_SUPERSEDED' USING ERRCODE = 'JX409';
    END IF;
    -- CI at the head SHA: every required check present and green, nothing pending or failing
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
    -- human approvals at the head SHA (latest decisive review per reviewer; never the author or a bot identity)
    WITH latest AS (
      SELECT DISTINCT ON (r.reviewer) r.reviewer, r.state, r.commit_sha FROM jinxed.git_pr_reviews r
        WHERE r.pull_request_id = pr.id AND r.state <> 'COMMENTED'
        ORDER BY r.reviewer, r.submitted_at DESC, r.provider_review_id DESC)
    SELECT count(*) FILTER (WHERE state = 'APPROVED'), count(*) FILTER (WHERE state = 'CHANGES_REQUESTED')
      INTO approvals, changes FROM latest
      WHERE commit_sha = NEW.expected_head_sha AND reviewer <> pr.author AND reviewer NOT LIKE '%[bot]';
    IF changes > 0 THEN RAISE EXCEPTION 'MERGE_GATE: CHANGES_REQUESTED' USING ERRCODE = 'JX409'; END IF;
    IF approvals < repo.required_approvals THEN
      RAISE EXCEPTION 'MERGE_GATE: APPROVALS_MISSING' USING ERRCODE = 'JX409';
    END IF;
    RETURN NEW;
  END $$;
CREATE TRIGGER git_merge_attempts_guard BEFORE INSERT OR UPDATE ON jinxed.git_merge_attempts
  FOR EACH ROW EXECUTE FUNCTION jinxed.git_merge_attempts_guard();

CREATE FUNCTION jinxed.git_releases_guard() RETURNS trigger
  LANGUAGE plpgsql SET search_path = jinxed, pg_temp AS $$
  BEGIN
    IF NEW.repository_id <> OLD.repository_id OR NEW.tag <> OLD.tag OR NEW.target_sha <> OLD.target_sha
       OR NEW.changelog <> OLD.changelog OR NEW.rollback_plan <> OLD.rollback_plan OR NEW.created_by <> OLD.created_by
       OR OLD.status = 'published' THEN
      RAISE EXCEPTION 'a release is immutable except publishing a draft' USING ERRCODE = 'JX409';
    END IF;
    NEW.version := OLD.version + 1;
    NEW.updated_at := now();
    RETURN NEW;
  END $$;
CREATE TRIGGER git_releases_guard BEFORE UPDATE ON jinxed.git_releases
  FOR EACH ROW EXECUTE FUNCTION jinxed.git_releases_guard();

-- Events (definer; ids/state only — never titles, bodies or logins)
CREATE FUNCTION jinxed.git_feed() RETURNS trigger
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = jinxed, pg_temp AS $$
  BEGIN
    IF TG_TABLE_NAME = 'git_issues' THEN
      PERFORM jinxed.orchestration_feed_event(NEW.organization_id, NEW.project_id, 'issue.synced', NEW.id, NEW.version,
        jsonb_build_object('issueId', NEW.id, 'repositoryId', NEW.repository_id, 'number', NEW.number,
                           'state', NEW.state, 'category', NEW.triage_category, 'priority', NEW.triage_priority));
    ELSIF TG_OP = 'INSERT' THEN
      PERFORM jinxed.orchestration_feed_event(NEW.organization_id, NEW.project_id, 'pr.created', NEW.id, NEW.version,
        jsonb_build_object('pullRequestId', NEW.id, 'repositoryId', NEW.repository_id, 'number', NEW.number,
                           'taskId', NEW.task_id, 'headSha', NEW.head_sha));
    ELSIF NEW.state = 'merged' AND OLD.state <> 'merged' THEN
      PERFORM jinxed.orchestration_feed_event(NEW.organization_id, NEW.project_id, 'pr.merged', NEW.id, NEW.version,
        jsonb_build_object('pullRequestId', NEW.id, 'repositoryId', NEW.repository_id, 'number', NEW.number,
                           'taskId', NEW.task_id, 'mergeSha', NEW.merge_sha, 'byJinxed', NEW.merge_state = 'merged'));
    END IF;
    RETURN NULL;
  END $$;
CREATE TRIGGER git_issues_feed AFTER INSERT OR UPDATE OF state, triage_category, triage_priority ON jinxed.git_issues
  FOR EACH ROW EXECUTE FUNCTION jinxed.git_feed();
CREATE TRIGGER git_pull_requests_feed AFTER INSERT OR UPDATE OF state ON jinxed.git_pull_requests
  FOR EACH ROW EXECUTE FUNCTION jinxed.git_feed();

DROP POLICY project_events_insert ON jinxed.project_events;
CREATE POLICY project_events_insert ON jinxed.project_events FOR INSERT TO jinxed_app
  WITH CHECK (jinxed.project_in_scope(organization_id, project_id) AND actor_id = jinxed.current_principal_id()
              AND type NOT IN ('task.state_changed', 'delegation.created', 'message.delivery_changed',
                               'budget.exceeded', 'session.started', 'issue.synced', 'pr.created', 'pr.merged')
              AND type NOT LIKE 'orchestration.plan\_%' AND type NOT LIKE 'orchestration.question\_%'
              AND type <> 'orchestration.co_reviewed');

-- ---------------------------------------------------------------------------------------------------------------
-- Definer entry points (system only)
-- Webhook routing: provider repository id → its ONE active project (ids only).
CREATE FUNCTION jinxed.git_webhook_route(p_provider text, p_provider_repo_id text)
  RETURNS TABLE (o_organization_id uuid, o_project_id uuid, o_repository_id uuid, o_installation_id uuid)
  LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = jinxed, pg_temp AS $$
  BEGIN
    IF NOT jinxed.caller_is_system() THEN
      RAISE EXCEPTION 'system principal required' USING ERRCODE = 'JX403';
    END IF;
    RETURN QUERY
      SELECT r.organization_id, r.project_id, r.id, r.installation_id FROM jinxed.git_repositories r
        WHERE r.provider = p_provider AND r.provider_repo_id = p_provider_repo_id AND r.status = 'active';
  END $$;

-- Polling reconciliation: projects with active repositories (ids only), least recently reconciled first.
CREATE FUNCTION jinxed.git_due_projects(p_limit int)
  RETURNS TABLE (o_organization_id uuid, o_project_id uuid)
  LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = jinxed, pg_temp AS $$
  BEGIN
    IF NOT jinxed.caller_is_system() THEN
      RAISE EXCEPTION 'system principal required' USING ERRCODE = 'JX403';
    END IF;
    RETURN QUERY
      SELECT x.organization_id, x.project_id FROM (
        SELECT r.organization_id, r.project_id, min(COALESCE(r.last_reconciled_at, 'epoch'::timestamptz)) AS due
          FROM jinxed.git_repositories r JOIN jinxed.projects p
            ON p.organization_id = r.organization_id AND p.id = r.project_id
          WHERE r.status = 'active' AND p.lifecycle IN ('ACTIVE', 'PAUSED')
          GROUP BY r.organization_id, r.project_id) x
        ORDER BY x.due, 1, 2
        LIMIT GREATEST(1, LEAST(p_limit, 1000));
  END $$;

RESET ROLE;

ALTER FUNCTION jinxed.git_feed() OWNER TO jinxed_definer;
ALTER FUNCTION jinxed.git_webhook_route(text, text) OWNER TO jinxed_definer;
ALTER FUNCTION jinxed.git_due_projects(int) OWNER TO jinxed_definer;

REVOKE EXECUTE ON FUNCTION jinxed.git_caller_may_write(uuid, uuid, uuid), jinxed.git_caller_is_manager(uuid, uuid),
  jinxed.verification_runs_git_bind(), jinxed.git_registry_guard(), jinxed.git_repositories_insert_guard(),
  jinxed.git_task_branches_guard(), jinxed.git_pushes_guard(), jinxed.git_mirror_guard(),
  jinxed.git_pull_requests_guard(), jinxed.git_merge_attempts_guard(), jinxed.git_releases_guard(), jinxed.git_feed(),
  jinxed.git_webhook_route(text, text), jinxed.git_due_projects(int) FROM PUBLIC;
-- RLS helpers (invoker, read-only) and the system-only definer entry points.
GRANT EXECUTE ON FUNCTION jinxed.git_caller_may_write(uuid, uuid, uuid), jinxed.git_caller_is_manager(uuid, uuid),
  jinxed.git_webhook_route(text, text), jinxed.git_due_projects(int) TO jinxed_app;

-- ---------------------------------------------------------------------------------------------------------------
-- Grants + RLS
ALTER TABLE jinxed.git_installations ENABLE ROW LEVEL SECURITY;
ALTER TABLE jinxed.git_installations FORCE ROW LEVEL SECURITY;
ALTER TABLE jinxed.git_repositories ENABLE ROW LEVEL SECURITY;
ALTER TABLE jinxed.git_repositories FORCE ROW LEVEL SECURITY;
ALTER TABLE jinxed.git_task_branches ENABLE ROW LEVEL SECURITY;
ALTER TABLE jinxed.git_task_branches FORCE ROW LEVEL SECURITY;
ALTER TABLE jinxed.git_pushes ENABLE ROW LEVEL SECURITY;
ALTER TABLE jinxed.git_pushes FORCE ROW LEVEL SECURITY;
ALTER TABLE jinxed.git_issues ENABLE ROW LEVEL SECURITY;
ALTER TABLE jinxed.git_issues FORCE ROW LEVEL SECURITY;
ALTER TABLE jinxed.git_issue_task_links ENABLE ROW LEVEL SECURITY;
ALTER TABLE jinxed.git_issue_task_links FORCE ROW LEVEL SECURITY;
ALTER TABLE jinxed.git_pull_requests ENABLE ROW LEVEL SECURITY;
ALTER TABLE jinxed.git_pull_requests FORCE ROW LEVEL SECURITY;
ALTER TABLE jinxed.git_pr_reviews ENABLE ROW LEVEL SECURITY;
ALTER TABLE jinxed.git_pr_reviews FORCE ROW LEVEL SECURITY;
ALTER TABLE jinxed.git_checks ENABLE ROW LEVEL SECURITY;
ALTER TABLE jinxed.git_checks FORCE ROW LEVEL SECURITY;
ALTER TABLE jinxed.git_merge_attempts ENABLE ROW LEVEL SECURITY;
ALTER TABLE jinxed.git_merge_attempts FORCE ROW LEVEL SECURITY;
ALTER TABLE jinxed.git_webhook_receipts ENABLE ROW LEVEL SECURITY;
ALTER TABLE jinxed.git_webhook_receipts FORCE ROW LEVEL SECURITY;
ALTER TABLE jinxed.git_releases ENABLE ROW LEVEL SECURITY;
ALTER TABLE jinxed.git_releases FORCE ROW LEVEL SECURITY;

GRANT SELECT, INSERT ON jinxed.git_installations, jinxed.git_repositories, jinxed.git_task_branches, jinxed.git_pushes,
  jinxed.git_issues, jinxed.git_issue_task_links, jinxed.git_pull_requests, jinxed.git_pr_reviews, jinxed.git_checks,
  jinxed.git_merge_attempts, jinxed.git_webhook_receipts, jinxed.git_releases TO jinxed_app;
GRANT UPDATE (status) ON jinxed.git_installations TO jinxed_app;
GRANT UPDATE (default_branch, visibility, allowed_target_branches, protected_paths, required_checks,
              required_approvals, issue_task_labels, merge_method, status, last_reconciled_at)
  ON jinxed.git_repositories TO jinxed_app;
GRANT UPDATE (head_sha) ON jinxed.git_task_branches TO jinxed_app;
GRANT UPDATE (title, body, state, labels, author, triage_category, triage_priority, confidential, dedup_key,
              origin_task_id, provider_updated_at) ON jinxed.git_issues TO jinxed_app;
GRANT UPDATE (task_id, title, body, state, head_sha, base_sha, base_branch, draft, from_fork, author, mergeable,
              merge_state, merge_sha, provider_updated_at) ON jinxed.git_pull_requests TO jinxed_app;
GRANT UPDATE (state, reviewer, commit_sha, submitted_at, synced_at) ON jinxed.git_pr_reviews TO jinxed_app;
GRANT UPDATE (provider_check_id, status, conclusion, completed_at, synced_at) ON jinxed.git_checks TO jinxed_app;
GRANT UPDATE (status, reason, merge_sha) ON jinxed.git_merge_attempts TO jinxed_app;
GRANT UPDATE (status, provider_release_id) ON jinxed.git_releases TO jinxed_app;

CREATE POLICY git_installations_read ON jinxed.git_installations FOR SELECT TO jinxed_app
  USING (jinxed.project_in_scope(organization_id, project_id));
CREATE POLICY git_installations_insert ON jinxed.git_installations FOR INSERT TO jinxed_app
  WITH CHECK (jinxed.git_caller_is_manager(organization_id, project_id) AND created_by = jinxed.current_principal_id()
              AND status = 'active');
CREATE POLICY git_installations_update ON jinxed.git_installations FOR UPDATE TO jinxed_app
  USING (jinxed.git_caller_is_manager(organization_id, project_id)
         OR (jinxed.project_in_scope(organization_id, project_id) AND jinxed.caller_is_system()))
  WITH CHECK (jinxed.project_in_scope(organization_id, project_id));

CREATE POLICY git_repositories_read ON jinxed.git_repositories FOR SELECT TO jinxed_app
  USING (jinxed.project_in_scope(organization_id, project_id));
CREATE POLICY git_repositories_insert ON jinxed.git_repositories FOR INSERT TO jinxed_app
  WITH CHECK (jinxed.git_caller_is_manager(organization_id, project_id) AND created_by = jinxed.current_principal_id()
              AND status = 'active');
CREATE POLICY git_repositories_update ON jinxed.git_repositories FOR UPDATE TO jinxed_app
  USING (jinxed.git_caller_is_manager(organization_id, project_id)
         OR (jinxed.project_in_scope(organization_id, project_id) AND jinxed.caller_is_system()))
  WITH CHECK (jinxed.project_in_scope(organization_id, project_id));

CREATE POLICY git_task_branches_read ON jinxed.git_task_branches FOR SELECT TO jinxed_app
  USING (jinxed.project_in_scope(organization_id, project_id));
CREATE POLICY git_task_branches_insert ON jinxed.git_task_branches FOR INSERT TO jinxed_app
  WITH CHECK (jinxed.project_in_scope(organization_id, project_id) AND created_by = jinxed.current_principal_id()
              AND jinxed.caller_holds_lease(organization_id, project_id, task_id));
-- head moves only through the push guard (invoker = the pushing lease holder)
CREATE POLICY git_task_branches_update ON jinxed.git_task_branches FOR UPDATE TO jinxed_app
  USING (jinxed.project_in_scope(organization_id, project_id)
         AND jinxed.caller_holds_lease(organization_id, project_id, task_id))
  WITH CHECK (jinxed.project_in_scope(organization_id, project_id));

CREATE POLICY git_pushes_read ON jinxed.git_pushes FOR SELECT TO jinxed_app
  USING (jinxed.project_in_scope(organization_id, project_id));
CREATE POLICY git_pushes_insert ON jinxed.git_pushes FOR INSERT TO jinxed_app
  WITH CHECK (jinxed.project_in_scope(organization_id, project_id) AND pushed_by = jinxed.current_principal_id()
              AND jinxed.caller_attempt_valid(organization_id, project_id, task_id, attempt_id));

CREATE POLICY git_issues_read ON jinxed.git_issues FOR SELECT TO jinxed_app
  USING (jinxed.project_in_scope(organization_id, project_id));
CREATE POLICY git_issues_insert ON jinxed.git_issues FOR INSERT TO jinxed_app
  WITH CHECK (jinxed.git_caller_may_write(organization_id, project_id, origin_task_id));
CREATE POLICY git_issues_update ON jinxed.git_issues FOR UPDATE TO jinxed_app
  USING (jinxed.git_caller_may_write(organization_id, project_id, origin_task_id))
  WITH CHECK (jinxed.git_caller_may_write(organization_id, project_id, origin_task_id));

CREATE POLICY git_issue_task_links_read ON jinxed.git_issue_task_links FOR SELECT TO jinxed_app
  USING (jinxed.project_in_scope(organization_id, project_id));
CREATE POLICY git_issue_task_links_insert ON jinxed.git_issue_task_links FOR INSERT TO jinxed_app
  WITH CHECK (jinxed.git_caller_may_write(organization_id, project_id, NULL)
              AND created_by = jinxed.current_principal_id());

CREATE POLICY git_pull_requests_read ON jinxed.git_pull_requests FOR SELECT TO jinxed_app
  USING (jinxed.project_in_scope(organization_id, project_id));
CREATE POLICY git_pull_requests_insert ON jinxed.git_pull_requests FOR INSERT TO jinxed_app
  WITH CHECK (jinxed.git_caller_may_write(organization_id, project_id, task_id));
CREATE POLICY git_pull_requests_update ON jinxed.git_pull_requests FOR UPDATE TO jinxed_app
  USING (jinxed.git_caller_may_write(organization_id, project_id, task_id))
  WITH CHECK (jinxed.git_caller_may_write(organization_id, project_id, task_id));

-- reviews / checks / receipts: provider facts, mirrored by the system reconciler only
CREATE POLICY git_pr_reviews_read ON jinxed.git_pr_reviews FOR SELECT TO jinxed_app
  USING (jinxed.project_in_scope(organization_id, project_id));
CREATE POLICY git_pr_reviews_insert ON jinxed.git_pr_reviews FOR INSERT TO jinxed_app
  WITH CHECK (jinxed.project_in_scope(organization_id, project_id) AND jinxed.caller_is_system());
CREATE POLICY git_pr_reviews_update ON jinxed.git_pr_reviews FOR UPDATE TO jinxed_app
  USING (jinxed.project_in_scope(organization_id, project_id) AND jinxed.caller_is_system())
  WITH CHECK (jinxed.project_in_scope(organization_id, project_id));

CREATE POLICY git_checks_read ON jinxed.git_checks FOR SELECT TO jinxed_app
  USING (jinxed.project_in_scope(organization_id, project_id));
CREATE POLICY git_checks_insert ON jinxed.git_checks FOR INSERT TO jinxed_app
  WITH CHECK (jinxed.project_in_scope(organization_id, project_id) AND jinxed.caller_is_system());
CREATE POLICY git_checks_update ON jinxed.git_checks FOR UPDATE TO jinxed_app
  USING (jinxed.project_in_scope(organization_id, project_id) AND jinxed.caller_is_system())
  WITH CHECK (jinxed.project_in_scope(organization_id, project_id));

CREATE POLICY git_webhook_receipts_read ON jinxed.git_webhook_receipts FOR SELECT TO jinxed_app
  USING (jinxed.project_in_scope(organization_id, project_id));
CREATE POLICY git_webhook_receipts_insert ON jinxed.git_webhook_receipts FOR INSERT TO jinxed_app
  WITH CHECK (jinxed.project_in_scope(organization_id, project_id) AND jinxed.caller_is_system());

-- merge intent: a human operator (pr.merge role set) only; outcome by the requester or the system reconciler
CREATE POLICY git_merge_attempts_read ON jinxed.git_merge_attempts FOR SELECT TO jinxed_app
  USING (jinxed.project_in_scope(organization_id, project_id));
CREATE POLICY git_merge_attempts_insert ON jinxed.git_merge_attempts FOR INSERT TO jinxed_app
  WITH CHECK (jinxed.project_in_scope(organization_id, project_id) AND jinxed.caller_is_human()
              AND requested_by = jinxed.current_principal_id()
              AND jinxed.caller_project_roles(organization_id, project_id)
                  && ARRAY['project_owner', 'project_admin', 'operator']);
CREATE POLICY git_merge_attempts_update ON jinxed.git_merge_attempts FOR UPDATE TO jinxed_app
  USING (jinxed.project_in_scope(organization_id, project_id)
         AND (jinxed.caller_is_system() OR requested_by = jinxed.current_principal_id()))
  WITH CHECK (jinxed.project_in_scope(organization_id, project_id));

CREATE POLICY git_releases_read ON jinxed.git_releases FOR SELECT TO jinxed_app
  USING (jinxed.project_in_scope(organization_id, project_id));
CREATE POLICY git_releases_insert ON jinxed.git_releases FOR INSERT TO jinxed_app
  WITH CHECK (jinxed.project_in_scope(organization_id, project_id) AND jinxed.caller_is_human()
              AND created_by = jinxed.current_principal_id() AND status = 'draft'
              AND jinxed.caller_project_roles(organization_id, project_id)
                  && ARRAY['project_owner', 'project_admin', 'operator']);
CREATE POLICY git_releases_update ON jinxed.git_releases FOR UPDATE TO jinxed_app
  USING (jinxed.project_in_scope(organization_id, project_id) AND jinxed.caller_is_human()
         AND jinxed.caller_project_roles(organization_id, project_id)
             && ARRAY['project_owner', 'project_admin', 'operator'])
  WITH CHECK (jinxed.project_in_scope(organization_id, project_id));

-- Definer reads of the routing table (entry points re-check the caller).
GRANT SELECT ON jinxed.git_repositories TO jinxed_definer;
CREATE POLICY git_repositories_definer_read ON jinxed.git_repositories FOR SELECT TO jinxed_definer USING (true);
