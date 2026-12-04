-- 0021 (WP-08): verification, evidence, arbitration. 0001–0020 are not edited.
--
-- * verification_runs: one frozen run per subject task and round — immutable snapshot of the task input, acceptance
--   criteria and the protected test baseline (server-computed hashes), the candidate (digest of the stored result),
--   requirements of the verification profile, gates, evidence bundle and outcome. Written by the system only.
-- * reviews / review_locks: blind (zone B) and adversarial (zone C) reviews. The blind lock is an insert-only row
--   whose trigger re-checks the reviewer's contamination (attempts in other zones, access history) at lock time.
-- * runner_reports: written ONLY by the trusted runner principal; bound to the run's candidate digest, frozen
--   baseline hash and candidate artifact hashes (anything else is refused, JX409: forged / stale report).
-- * claims / evidence / arbitration_decisions: the evidence store and the Co (zone D) / human decisions, each bound
--   to the run's bundle hash, candidate digest, input/criteria hashes and policy revision (replays are refused).
-- * test_baselines: immutable, versioned protected checks (human project owner/admin only).
-- * tasks: VERIFYING -> ACCEPTED requires a DECIDED/ACCEPTED run bound to the current result (replaces the WP-04
--   self-reported acceptance); verification tasks are created by the system only.
-- * Blind isolation: RESTRICTIVE read policies hide the subject's execution tree (tasks, attempts, transitions,
--   artifacts, contexts, memory, messages, plans, sessions, runs) from a principal with a pending blind review;
--   project event and audit streams are hidden entirely for that project while the review is pending.
-- * Model families: operator-granted on the enrollment token (fake grants are always `fake:`-prefixed).

GRANT CREATE ON SCHEMA jinxed TO jinxed_definer;

INSERT INTO jinxed.users (id, external_subject, issuer, display_name, kind)
VALUES ('00000000-0000-4000-8000-00000000f003', 'trusted-runner', 'jinxed:system', 'jinxed trusted runner (system)',
        'service')
ON CONFLICT (id) DO NOTHING;

-- ---------------------------------------------------------------------------------------------------------------
-- Model family grant (operator-set on the token, copied to the worker at enrollment; NULL = unknown).
ALTER TABLE jinxed.worker_enrollment_tokens ADD COLUMN model_family text
  CHECK (model_family IS NULL OR model_family ~ '^[a-z0-9][a-z0-9:._-]{0,62}$');
ALTER TABLE jinxed.workers ADD COLUMN model_family text
  CHECK (model_family IS NULL OR model_family ~ '^[a-z0-9][a-z0-9:._-]{0,62}$');
UPDATE jinxed.worker_enrollment_tokens SET model_family = 'fake:default' WHERE harness = 'fake';
UPDATE jinxed.workers SET model_family = 'fake:default' WHERE harness = 'fake';
ALTER TABLE jinxed.worker_enrollment_tokens ADD CONSTRAINT worker_enrollment_tokens_fake_family
  CHECK (harness <> 'fake' OR model_family LIKE 'fake:%');
ALTER TABLE jinxed.workers ADD CONSTRAINT workers_fake_family CHECK (harness <> 'fake' OR model_family LIKE 'fake:%');

SET ROLE jinxed_owner;
SET search_path = jinxed;

CREATE FUNCTION jinxed.runner_principal_id() RETURNS uuid
  LANGUAGE sql IMMUTABLE AS $$ SELECT '00000000-0000-4000-8000-00000000f003'::uuid $$;
CREATE FUNCTION jinxed.caller_is_runner() RETURNS boolean
  LANGUAGE sql STABLE SET search_path = jinxed, pg_temp AS $$
    SELECT COALESCE(jinxed.current_principal_id() = jinxed.runner_principal_id(), false)
  $$;
-- sha256 of the jsonb text form: THE digest of stored results, snapshots, reports and bundles (server-computed).
CREATE FUNCTION jinxed.jsonb_digest(p jsonb) RETURNS text
  LANGUAGE sql IMMUTABLE STRICT AS $$ SELECT encode(sha256(convert_to(p::text, 'UTF8')), 'hex') $$;
CREATE FUNCTION jinxed.test_baseline_digest(p_checks jsonb, p_files jsonb, p_image text) RETURNS text
  LANGUAGE sql IMMUTABLE AS $$
    SELECT jinxed.jsonb_digest(jsonb_build_object('checks', p_checks, 'files', p_files, 'runnerImage', p_image))
  $$;

-- Family of a new token: the 7-argument issuance sets it for the transaction; fake grants default to fake:default.
CREATE FUNCTION jinxed.worker_enrollment_tokens_family() RETURNS trigger
  LANGUAGE plpgsql SET search_path = jinxed, pg_temp AS $$
  DECLARE f text := NULLIF(current_setting('jinxed.model_family_grant', true), '');
  BEGIN
    IF TG_OP = 'INSERT' THEN
      NEW.model_family := COALESCE(f, CASE WHEN NEW.harness = 'fake' THEN 'fake:default' END);
      IF NEW.harness = 'fake' AND NEW.model_family NOT LIKE 'fake:%' THEN
        RAISE EXCEPTION 'fake harness grants carry a fake: model family' USING ERRCODE = 'JX422';
      END IF;
      IF NEW.harness <> 'fake' AND NEW.model_family LIKE 'fake:%' THEN
        RAISE EXCEPTION 'a real harness grant cannot carry a fake model family' USING ERRCODE = 'JX422';
      END IF;
    ELSIF NEW.model_family IS DISTINCT FROM OLD.model_family THEN
      RAISE EXCEPTION 'model family grant is immutable' USING ERRCODE = 'JX409';
    END IF;
    RETURN NEW;
  END $$;
CREATE TRIGGER worker_enrollment_tokens_family BEFORE INSERT OR UPDATE ON jinxed.worker_enrollment_tokens
  FOR EACH ROW EXECUTE FUNCTION jinxed.worker_enrollment_tokens_family();

-- The worker's family is the grant of the token it enrolled with (copied when the token is consumed).
CREATE FUNCTION jinxed.worker_family_from_token() RETURNS trigger
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = jinxed, pg_temp AS $$
  BEGIN
    IF NEW.used_by_worker IS NOT NULL AND OLD.used_by_worker IS NULL THEN
      PERFORM set_config('jinxed.model_family_copy', 'on', true);
      UPDATE jinxed.workers SET model_family = NEW.model_family
        WHERE organization_id = NEW.organization_id AND id = NEW.used_by_worker;
      PERFORM set_config('jinxed.model_family_copy', '', true);
    END IF;
    RETURN NULL;
  END $$;
CREATE TRIGGER worker_family_from_token AFTER UPDATE OF used_by_worker ON jinxed.worker_enrollment_tokens
  FOR EACH ROW EXECUTE FUNCTION jinxed.worker_family_from_token();

CREATE FUNCTION jinxed.workers_family_guard() RETURNS trigger
  LANGUAGE plpgsql SET search_path = jinxed, pg_temp AS $$
  BEGIN
    IF TG_OP = 'INSERT' THEN
      NEW.model_family := CASE WHEN NEW.harness = 'fake' THEN 'fake:default' END; -- replaced from the token
    ELSIF NEW.model_family IS DISTINCT FROM OLD.model_family
          AND current_setting('jinxed.model_family_copy', true) IS DISTINCT FROM 'on' THEN
      RAISE EXCEPTION 'worker model family is immutable' USING ERRCODE = 'JX409';
    END IF;
    RETURN NEW;
  END $$;

CREATE FUNCTION jinxed.worker_enrollment_token_create(p_org uuid, p_projects uuid[], p_tier text, p_ttl_seconds int,
                                                      p_token_hash text, p_harness text, p_model_family text)
  RETURNS TABLE (o_id uuid, o_expires_at timestamptz)
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = jinxed, pg_temp AS $$
  BEGIN
    IF p_model_family IS NOT NULL AND p_model_family !~ '^[a-z0-9][a-z0-9:._-]{0,62}$' THEN
      RAISE EXCEPTION 'invalid model family' USING ERRCODE = 'JX422';
    END IF;
    PERFORM set_config('jinxed.model_family_grant', COALESCE(p_model_family, ''), true);
    RETURN QUERY SELECT * FROM jinxed.worker_enrollment_token_create(p_org, p_projects, p_tier, p_ttl_seconds,
                                                                     p_token_hash, p_harness);
    PERFORM set_config('jinxed.model_family_grant', '', true);
  END $$;

-- ---------------------------------------------------------------------------------------------------------------
-- Protected test baselines (immutable, versioned; human project owner/admin only).
CREATE TABLE jinxed.test_baselines (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL,
  project_id uuid NOT NULL,
  version int NOT NULL CHECK (version >= 1),
  checks jsonb NOT NULL CHECK (jsonb_typeof(checks) = 'array' AND pg_column_size(checks) <= 32768),
  files jsonb NOT NULL CHECK (jsonb_typeof(files) = 'array' AND pg_column_size(files) <= 1048576),
  runner_image text NOT NULL CHECK (runner_image ~ '^[a-z0-9][a-z0-9._/-]*:[A-Za-z0-9._-]+@sha256:[0-9a-f]{64}$'),
  baseline_hash text NOT NULL CHECK (baseline_hash ~ '^[0-9a-f]{64}$'),
  created_by uuid NOT NULL REFERENCES jinxed.users(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (organization_id, project_id, id),
  UNIQUE (organization_id, project_id, version),
  FOREIGN KEY (organization_id, project_id) REFERENCES jinxed.projects(organization_id, id)
);

CREATE FUNCTION jinxed.test_baselines_guard() RETURNS trigger
  LANGUAGE plpgsql SET search_path = jinxed, pg_temp AS $$
  DECLARE c jsonb; f jsonb; names text[] := '{}'; paths text[] := '{}';
  BEGIN
    IF TG_OP <> 'INSERT' THEN
      RAISE EXCEPTION 'test baselines are immutable' USING ERRCODE = 'JX409';
    END IF;
    IF jsonb_array_length(NEW.checks) NOT BETWEEN 1 AND 20 OR jsonb_array_length(NEW.files) > 50 THEN
      RAISE EXCEPTION 'invalid test baseline' USING ERRCODE = 'JX422';
    END IF;
    FOR c IN SELECT * FROM jsonb_array_elements(NEW.checks) LOOP
      IF jsonb_typeof(c) <> 'object' OR (SELECT count(*) FROM jsonb_object_keys(c)) <> 3
         OR COALESCE(c ->> 'name', '') !~ '^[a-z][a-z0-9-]{0,39}$'
         OR COALESCE(c ->> 'kind', '') NOT IN ('build', 'lint', 'test', 'security', 'license', 'policy')
         OR jsonb_typeof(c -> 'argv') IS DISTINCT FROM 'array'
         OR jsonb_array_length(c -> 'argv') NOT BETWEEN 1 AND 32
         OR EXISTS (SELECT 1 FROM jsonb_array_elements(c -> 'argv') a
                    WHERE jsonb_typeof(a) <> 'string' OR length(a #>> '{}') NOT BETWEEN 1 AND 500)
         OR (c ->> 'name') = ANY (names) THEN
        RAISE EXCEPTION 'invalid test baseline check' USING ERRCODE = 'JX422';
      END IF;
      names := names || (c ->> 'name');
    END LOOP;
    FOR f IN SELECT * FROM jsonb_array_elements(NEW.files) LOOP
      IF jsonb_typeof(f) <> 'object' OR (SELECT count(*) FROM jsonb_object_keys(f)) <> 3
         OR COALESCE(f ->> 'path', '') !~ '^[a-z0-9][a-z0-9._-]{0,63}(/[a-z0-9][a-z0-9._-]{0,63}){0,3}$'
         OR (f ->> 'path') LIKE '%..%' OR (f ->> 'path') = ANY (paths)
         OR COALESCE(f ->> 'sha256', '') !~ '^[0-9a-f]{64}$'
         OR jsonb_typeof(f -> 'contentBase64') IS DISTINCT FROM 'string'
         OR encode(sha256(decode(f ->> 'contentBase64', 'base64')), 'hex') <> (f ->> 'sha256') THEN
        RAISE EXCEPTION 'invalid test baseline file' USING ERRCODE = 'JX422';
      END IF;
      paths := paths || (f ->> 'path');
    END LOOP;
    PERFORM pg_advisory_xact_lock(hashtextextended('baseline:' || NEW.project_id::text, 0));
    NEW.version := COALESCE((SELECT max(b.version) FROM jinxed.test_baselines b
                             WHERE b.organization_id = NEW.organization_id AND b.project_id = NEW.project_id), 0) + 1;
    NEW.baseline_hash := jinxed.test_baseline_digest(NEW.checks, NEW.files, NEW.runner_image);
    NEW.created_at := now();
    RETURN NEW;
  END $$;
CREATE TRIGGER test_baselines_guard BEFORE INSERT OR UPDATE OR DELETE ON jinxed.test_baselines
  FOR EACH ROW EXECUTE FUNCTION jinxed.test_baselines_guard();

-- ---------------------------------------------------------------------------------------------------------------
-- Verification runs.
CREATE TABLE jinxed.verification_runs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL,
  project_id uuid NOT NULL,
  subject_task_id uuid NOT NULL,
  subject_root_id uuid NOT NULL,
  round int NOT NULL CHECK (round BETWEEN 1 AND 50),
  profile text NOT NULL CHECK (profile IN ('standard', 'critical')),
  input_hash text NOT NULL CHECK (input_hash ~ '^[0-9a-f]{64}$'),
  criteria_hash text NOT NULL CHECK (criteria_hash ~ '^[0-9a-f]{64}$'),
  snapshot jsonb NOT NULL CHECK (jsonb_typeof(snapshot) = 'object' AND pg_column_size(snapshot) <= 262144),
  snapshot_hash text NOT NULL CHECK (snapshot_hash ~ '^[0-9a-f]{64}$'),
  policy_revision text NOT NULL CHECK (length(policy_revision) BETWEEN 1 AND 200),
  requires_runner boolean NOT NULL,
  requires_family_separation boolean NOT NULL,
  requires_human boolean NOT NULL,
  test_baseline_id uuid,
  test_baseline_hash text CHECK (test_baseline_hash ~ '^[0-9a-f]{64}$'),
  candidate_digest text CHECK (candidate_digest ~ '^[0-9a-f]{64}$'),
  candidate_attempt_id uuid,
  candidate jsonb CHECK (candidate IS NULL OR (jsonb_typeof(candidate) = 'object'
                                               AND pg_column_size(candidate) <= 65536)),
  candidate_family text,
  reviewer_replacements int NOT NULL DEFAULT 0 CHECK (reviewer_replacements BETWEEN 0 AND 3),
  status text NOT NULL DEFAULT 'OPEN' CHECK (status IN ('OPEN', 'ESCALATED', 'DECIDED', 'INVALIDATED', 'BLOCKED')),
  outcome text CHECK (outcome IN ('ACCEPTED', 'CHANGES_REQUESTED', 'REJECTED', 'BLOCKED', 'HUMAN_ESCALATION')),
  reason_codes text[] NOT NULL DEFAULT '{}' CHECK (cardinality(reason_codes) <= 20),
  bundle jsonb CHECK (bundle IS NULL OR pg_column_size(bundle) <= 262144),
  bundle_hash text CHECK (bundle_hash ~ '^[0-9a-f]{64}$'),
  gates jsonb,
  gates_passed boolean,
  version int NOT NULL DEFAULT 1,
  created_by uuid NOT NULL REFERENCES jinxed.users(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (organization_id, project_id, id),
  UNIQUE (subject_task_id, round),
  FOREIGN KEY (organization_id, project_id, subject_task_id) REFERENCES jinxed.tasks(organization_id, project_id, id),
  FOREIGN KEY (organization_id, project_id, test_baseline_id)
    REFERENCES jinxed.test_baselines(organization_id, project_id, id),
  CHECK ((test_baseline_id IS NULL) = (test_baseline_hash IS NULL)),
  CHECK (NOT requires_runner OR status = 'BLOCKED' OR test_baseline_id IS NOT NULL),
  CHECK ((bundle IS NULL) = (bundle_hash IS NULL) AND (bundle IS NULL) = (gates_passed IS NULL))
);
CREATE UNIQUE INDEX verification_runs_one_open ON jinxed.verification_runs (subject_task_id)
  WHERE status IN ('OPEN', 'ESCALATED');
CREATE INDEX verification_runs_open_idx ON jinxed.verification_runs (organization_id, project_id)
  WHERE status IN ('OPEN', 'ESCALATED');

ALTER TABLE jinxed.tasks
  ADD COLUMN verification_run_id uuid,
  ADD COLUMN verification_role text CHECK (verification_role IN ('blind_reviewer', 'adversarial_reviewer', 'arbiter')),
  ADD CONSTRAINT tasks_verification_run_fk FOREIGN KEY (organization_id, project_id, verification_run_id)
    REFERENCES jinxed.verification_runs(organization_id, project_id, id),
  ADD CONSTRAINT tasks_verification_role_run CHECK ((verification_role IS NULL) = (verification_run_id IS NULL)),
  ADD CONSTRAINT tasks_verification_role_zone CHECK (
    (verification_role IS NULL AND zone IN ('A_EXECUTION', 'B_BLIND'))
    OR (verification_role = 'blind_reviewer' AND zone = 'B_BLIND')
    OR (verification_role = 'adversarial_reviewer' AND zone = 'C_ADVERSARIAL')
    OR (verification_role = 'arbiter' AND zone = 'D_ARBITRATION'));
CREATE INDEX tasks_verification_run_idx ON jinxed.tasks (verification_run_id) WHERE verification_run_id IS NOT NULL;

CREATE TABLE jinxed.reviews (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL,
  project_id uuid NOT NULL,
  run_id uuid NOT NULL,
  kind text NOT NULL CHECK (kind IN ('BLIND', 'ADVERSARIAL')),
  task_id uuid,
  reviewer_principal_id uuid REFERENCES jinxed.users(id),
  status text NOT NULL DEFAULT 'PENDING'
    CHECK (status IN ('PENDING', 'SUBMITTED', 'LOCKED', 'INVALIDATED', 'SUPERSEDED')),
  attempt_id uuid,
  candidate_digest text CHECK (candidate_digest ~ '^[0-9a-f]{64}$'),
  report jsonb CHECK (report IS NULL OR pg_column_size(report) <= 65536),
  report_hash text CHECK (report_hash ~ '^[0-9a-f]{64}$'),
  provenance jsonb,
  fake boolean,
  reason_codes text[] NOT NULL DEFAULT '{}' CHECK (cardinality(reason_codes) <= 20),
  version int NOT NULL DEFAULT 1,
  created_by uuid NOT NULL REFERENCES jinxed.users(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (organization_id, project_id, id),
  FOREIGN KEY (organization_id, project_id, run_id) REFERENCES jinxed.verification_runs(organization_id, project_id, id),
  FOREIGN KEY (organization_id, project_id, task_id) REFERENCES jinxed.tasks(organization_id, project_id, id),
  CHECK ((task_id IS NULL) <> (reviewer_principal_id IS NULL)),
  CHECK ((report IS NULL) = (report_hash IS NULL)),
  CHECK (status IN ('PENDING', 'INVALIDATED', 'SUPERSEDED') OR report IS NOT NULL),
  CHECK (kind = 'BLIND' OR status <> 'LOCKED')
);
CREATE INDEX reviews_run_idx ON jinxed.reviews (run_id);
CREATE INDEX reviews_reviewer_idx ON jinxed.reviews (reviewer_principal_id) WHERE reviewer_principal_id IS NOT NULL;
CREATE UNIQUE INDEX reviews_task_unique ON jinxed.reviews (task_id) WHERE task_id IS NOT NULL;

CREATE TABLE jinxed.review_locks (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL,
  project_id uuid NOT NULL,
  run_id uuid NOT NULL UNIQUE,
  review_id uuid NOT NULL,
  snapshot_hash text NOT NULL,
  report_hash text NOT NULL,
  lock_hash text NOT NULL CHECK (lock_hash ~ '^[0-9a-f]{64}$'),
  created_by uuid NOT NULL REFERENCES jinxed.users(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (organization_id, project_id, run_id) REFERENCES jinxed.verification_runs(organization_id, project_id, id),
  FOREIGN KEY (organization_id, project_id, review_id) REFERENCES jinxed.reviews(organization_id, project_id, id)
);

CREATE TABLE jinxed.runner_reports (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL,
  project_id uuid NOT NULL,
  run_id uuid NOT NULL,
  report jsonb NOT NULL CHECK (jsonb_typeof(report) = 'object' AND pg_column_size(report) <= 16384),
  report_hash text NOT NULL,
  check_name text NOT NULL,
  check_kind text NOT NULL,
  exit_code int,
  termination text NOT NULL,
  candidate_digest text NOT NULL,
  baseline_hash text NOT NULL,
  created_by uuid NOT NULL REFERENCES jinxed.users(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (organization_id, project_id, id),
  UNIQUE (run_id, candidate_digest, check_name),
  FOREIGN KEY (organization_id, project_id, run_id) REFERENCES jinxed.verification_runs(organization_id, project_id, id)
);

CREATE TABLE jinxed.evidence (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL,
  project_id uuid NOT NULL,
  run_id uuid NOT NULL,
  type text NOT NULL CHECK (type IN ('source', 'code_reference', 'test_result', 'build_artifact', 'scan_result',
                                     'runtime_observation', 'human_confirmation')),
  candidate_digest text NOT NULL,
  runner_report_id uuid,
  artifact_version_id uuid,
  content_hash text NOT NULL CHECK (content_hash ~ '^[0-9a-f]{64}$'),
  retrieval_method text NOT NULL CHECK (length(retrieval_method) BETWEEN 1 AND 100),
  producer text NOT NULL CHECK (length(producer) BETWEEN 1 AND 60),
  fake boolean NOT NULL,
  created_by uuid NOT NULL REFERENCES jinxed.users(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (organization_id, project_id, id),
  FOREIGN KEY (organization_id, project_id, run_id) REFERENCES jinxed.verification_runs(organization_id, project_id, id),
  FOREIGN KEY (organization_id, project_id, runner_report_id)
    REFERENCES jinxed.runner_reports(organization_id, project_id, id)
);

CREATE TABLE jinxed.claims (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL,
  project_id uuid NOT NULL,
  run_id uuid NOT NULL,
  candidate_digest text NOT NULL,
  criterion int NOT NULL CHECK (criterion BETWEEN 0 AND 49),
  statement text NOT NULL CHECK (length(statement) BETWEEN 1 AND 2000),
  claim_type text NOT NULL CHECK (claim_type IN ('acceptance_criterion', 'general')),
  source text NOT NULL CHECK (length(source) BETWEEN 1 AND 100),
  status text NOT NULL CHECK (status IN ('proposed', 'supported', 'contradicted', 'insufficient', 'verified',
                                         'superseded')),
  evidence_ids uuid[] NOT NULL DEFAULT '{}' CHECK (cardinality(evidence_ids) <= 32),
  created_by uuid NOT NULL REFERENCES jinxed.users(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (run_id, criterion),
  FOREIGN KEY (organization_id, project_id, run_id) REFERENCES jinxed.verification_runs(organization_id, project_id, id)
);

CREATE TABLE jinxed.arbitration_decisions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL,
  project_id uuid NOT NULL,
  run_id uuid NOT NULL,
  source text NOT NULL CHECK (source IN ('co', 'human', 'system')),
  decision text NOT NULL CHECK (decision IN ('ACCEPT', 'CHANGES_REQUESTED', 'REJECT', 'ESCALATE')),
  bundle_hash text NOT NULL,
  candidate_digest text NOT NULL,
  input_hash text NOT NULL,
  criteria_hash text NOT NULL,
  policy_revision text NOT NULL,
  task_id uuid,
  attempt_id uuid,
  verdict jsonb,
  reason_codes text[] NOT NULL DEFAULT '{}' CHECK (cardinality(reason_codes) <= 20),
  comment text CHECK (length(comment) <= 2000),
  decided_by uuid NOT NULL REFERENCES jinxed.users(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (run_id, source),
  FOREIGN KEY (organization_id, project_id, run_id) REFERENCES jinxed.verification_runs(organization_id, project_id, id)
);

-- ---------------------------------------------------------------------------------------------------------------
-- Guards (DB is the last line: the TypeScript service is not trusted to keep bindings).

CREATE FUNCTION jinxed.verification_runs_guard() RETURNS trigger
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
       OR NEW.test_baseline_id IS DISTINCT FROM OLD.test_baseline_id
       OR NEW.test_baseline_hash IS DISTINCT FROM OLD.test_baseline_hash
       OR NEW.created_by <> OLD.created_by OR NEW.created_at <> OLD.created_at
       OR NEW.reviewer_replacements < OLD.reviewer_replacements THEN
      RAISE EXCEPTION 'immutable verification run column changed' USING ERRCODE = 'JX409';
    END IF;
    IF OLD.status IN ('DECIDED', 'INVALIDATED', 'BLOCKED') THEN
      RAISE EXCEPTION 'verification run is final' USING ERRCODE = 'JX409';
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
           OR NOT EXISTS (SELECT 1 FROM jinxed.arbitration_decisions d
                          WHERE d.run_id = NEW.id AND d.source = 'co' AND d.decision = 'ACCEPT'
                            AND d.bundle_hash = NEW.bundle_hash AND d.candidate_digest = NEW.candidate_digest)
              AND NOT EXISTS (SELECT 1 FROM jinxed.arbitration_decisions d
                              WHERE d.run_id = NEW.id AND d.source = 'human' AND d.decision = 'ACCEPT'
                                AND d.bundle_hash = NEW.bundle_hash AND d.candidate_digest = NEW.candidate_digest)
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
CREATE TRIGGER verification_runs_guard BEFORE INSERT OR UPDATE OR DELETE ON jinxed.verification_runs
  FOR EACH ROW EXECUTE FUNCTION jinxed.verification_runs_guard();

CREATE FUNCTION jinxed.reviews_guard() RETURNS trigger
  LANGUAGE plpgsql SET search_path = jinxed, pg_temp AS $$
  DECLARE v record; t record;
  BEGIN
    IF TG_OP = 'DELETE' THEN
      RAISE EXCEPTION 'reviews are never deleted' USING ERRCODE = 'JX409';
    END IF;
    SELECT r.status, r.candidate_digest, r.subject_task_id INTO v FROM jinxed.verification_runs r
      WHERE r.organization_id = NEW.organization_id AND r.project_id = NEW.project_id AND r.id = NEW.run_id;
    IF TG_OP = 'INSERT' THEN
      IF NEW.status <> 'PENDING' OR NEW.report IS NOT NULL OR NEW.version <> 1 OR v.status <> 'OPEN' THEN
        RAISE EXCEPTION 'invalid new review' USING ERRCODE = 'JX409';
      END IF;
      IF NEW.task_id IS NOT NULL THEN
        SELECT x.verification_run_id, x.verification_role INTO t FROM jinxed.tasks x
          WHERE x.organization_id = NEW.organization_id AND x.project_id = NEW.project_id AND x.id = NEW.task_id;
        IF t.verification_run_id IS DISTINCT FROM NEW.run_id
           OR t.verification_role IS DISTINCT FROM
              (CASE NEW.kind WHEN 'BLIND' THEN 'blind_reviewer' ELSE 'adversarial_reviewer' END) THEN
          RAISE EXCEPTION 'review task does not belong to the run' USING ERRCODE = 'JX409';
        END IF;
      END IF;
      NEW.created_at := now();
      NEW.updated_at := now();
      RETURN NEW;
    END IF;
    IF NEW.version <> OLD.version + 1 OR NEW.id <> OLD.id OR NEW.run_id <> OLD.run_id OR NEW.kind <> OLD.kind
       OR NEW.task_id IS DISTINCT FROM OLD.task_id
       OR NEW.reviewer_principal_id IS DISTINCT FROM OLD.reviewer_principal_id
       OR NEW.created_at <> OLD.created_at OR NEW.created_by <> OLD.created_by
       OR (OLD.report IS NOT NULL AND (NEW.report IS DISTINCT FROM OLD.report
                                       OR NEW.candidate_digest IS DISTINCT FROM OLD.candidate_digest
                                       OR NEW.provenance IS DISTINCT FROM OLD.provenance
                                       OR NEW.attempt_id IS DISTINCT FROM OLD.attempt_id)) THEN
      RAISE EXCEPTION 'immutable review column changed' USING ERRCODE = 'JX409';
    END IF;
    IF NEW.status <> OLD.status AND NOT (
         (OLD.status = 'PENDING' AND NEW.status IN ('SUBMITTED', 'INVALIDATED', 'SUPERSEDED'))
      OR (OLD.status = 'SUBMITTED' AND NEW.status IN ('LOCKED', 'INVALIDATED', 'SUPERSEDED'))
      OR (OLD.status = 'LOCKED' AND NEW.status = 'INVALIDATED')) THEN
      RAISE EXCEPTION 'invalid review transition % -> %', OLD.status, NEW.status USING ERRCODE = 'JX409';
    END IF;
    IF NEW.report IS NOT NULL THEN
      NEW.report_hash := jinxed.jsonb_digest(NEW.report);
      -- an adversarial report is bound to the run's candidate
      IF NEW.kind = 'ADVERSARIAL' AND NEW.candidate_digest IS DISTINCT FROM v.candidate_digest THEN
        RAISE EXCEPTION 'adversarial review is not bound to the run candidate' USING ERRCODE = 'JX409';
      END IF;
    END IF;
    NEW.updated_at := now();
    RETURN NEW;
  END $$;
CREATE TRIGGER reviews_guard BEFORE INSERT OR UPDATE OR DELETE ON jinxed.reviews
  FOR EACH ROW EXECUTE FUNCTION jinxed.reviews_guard();

CREATE FUNCTION jinxed.append_only_guard() RETURNS trigger
  LANGUAGE plpgsql SET search_path = jinxed, pg_temp AS $$
  BEGIN
    RAISE EXCEPTION '% is append-only', TG_TABLE_NAME USING ERRCODE = 'JX409';
  END $$;

-- ---------------------------------------------------------------------------------------------------------------
-- Zone conflicts (replaces the 0014 version, same signature). A principal's history on a subject decides which
-- zones it may still enter:
--   A (execute)      : never after any B attempt / B context permission on the subject (0014);
--   B (blind)        : never after an A, C or D attempt, an A context permission, or a read of the subject tree's
--                      execution output (audited artifact reads, task result reads);
--   C / D            : never after an A attempt on the subject (no self-review / self-approval);
--   B / C / D        : when an open run of the subject requires model-family separation, only a worker whose
--                      operator-granted family is known and differs from every executor family of the subject.

-- Audited reads of the subject tree's execution output (artifact versions written by attempts of the tree, task
-- results of the tree). Access history counts whatever the outcome of the later review.
CREATE FUNCTION jinxed.principal_read_subject_output(p_org uuid, p_project uuid, p_principal uuid, p_subject uuid)
  RETURNS boolean
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = jinxed, pg_temp AS $$
    WITH tree AS (
      SELECT t.id FROM jinxed.tasks t JOIN jinxed.tasks s
        ON s.organization_id = t.organization_id AND s.project_id = t.project_id AND s.id = p_subject
      WHERE t.organization_id = p_org AND t.project_id = p_project AND t.root_task_id = s.root_task_id)
    SELECT EXISTS (
      SELECT 1 FROM jinxed.audit_events e
      WHERE e.organization_id = p_org AND e.project_id = p_project AND e.actor_id = p_principal
        AND e.decision = 'SUCCEEDED'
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

-- Family separation required by an open run of the subject: the principal must be a worker with a KNOWN family that
-- differs from every family that executed the subject (unknown = never separate; fail closed).
CREATE FUNCTION jinxed.principal_family_conflict(p_org uuid, p_project uuid, p_principal uuid, p_subject uuid)
  RETURNS boolean
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = jinxed, pg_temp AS $$
    SELECT EXISTS (SELECT 1 FROM jinxed.verification_runs v
                   WHERE v.organization_id = p_org AND v.project_id = p_project AND v.subject_task_id = p_subject
                     AND v.status IN ('OPEN', 'ESCALATED') AND v.requires_family_separation)
       AND (
         (SELECT w.model_family FROM jinxed.workers w
          WHERE w.organization_id = p_org AND w.principal_id = p_principal) IS NULL
         OR EXISTS (SELECT 1 FROM jinxed.task_attempts a
                    JOIN jinxed.workers w ON w.organization_id = a.organization_id AND w.id = a.worker_id
                    WHERE a.organization_id = p_org AND a.project_id = p_project AND a.task_id = p_subject
                      AND a.zone = 'A_EXECUTION'
                      AND (w.model_family IS NULL OR w.model_family = (
                        SELECT w2.model_family FROM jinxed.workers w2
                        WHERE w2.organization_id = p_org AND w2.principal_id = p_principal)))
         OR EXISTS (SELECT 1 FROM jinxed.task_attempts a
                    WHERE a.organization_id = p_org AND a.project_id = p_project AND a.task_id = p_subject
                      AND a.zone = 'A_EXECUTION' AND a.worker_id IS NULL))
  $$;

RESET ROLE;
CREATE OR REPLACE FUNCTION jinxed.principal_zone_conflict(p_org uuid, p_project uuid, p_principal uuid, p_subject uuid,
                                                          p_zone text) RETURNS boolean
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = jinxed, pg_temp AS $$
    SELECT CASE
      WHEN p_zone = 'A_EXECUTION' THEN
        EXISTS (SELECT 1 FROM jinxed.task_attempts a JOIN jinxed.tasks t
                  ON t.organization_id = a.organization_id AND t.project_id = a.project_id AND t.id = a.task_id
                WHERE a.organization_id = p_org AND a.project_id = p_project AND a.holder_id = p_principal
                  AND COALESCE(t.verification_subject_id, t.id) = p_subject AND a.zone = 'B_BLIND')
        OR EXISTS (SELECT 1 FROM jinxed.context_permissions p JOIN jinxed.contexts c
                     ON c.organization_id = p.organization_id AND c.project_id = p.project_id AND c.id = p.context_id
                   LEFT JOIN jinxed.tasks t ON t.organization_id = c.organization_id AND t.project_id = c.project_id
                     AND t.id = c.task_id
                   WHERE p.organization_id = p_org AND p.project_id = p_project AND p.principal_id = p_principal
                     AND p.revoked_at IS NULL AND (p.expires_at IS NULL OR p.expires_at > now())
                     AND c.zone = 'B_BLIND'
                     AND (c.task_id IS NULL OR COALESCE(t.verification_subject_id, t.id) = p_subject))
      WHEN p_zone = 'B_BLIND' THEN
        EXISTS (SELECT 1 FROM jinxed.task_attempts a JOIN jinxed.tasks t
                  ON t.organization_id = a.organization_id AND t.project_id = a.project_id AND t.id = a.task_id
                WHERE a.organization_id = p_org AND a.project_id = p_project AND a.holder_id = p_principal
                  AND COALESCE(t.verification_subject_id, t.id) = p_subject AND a.zone <> 'B_BLIND')
        OR EXISTS (SELECT 1 FROM jinxed.context_permissions p JOIN jinxed.contexts c
                     ON c.organization_id = p.organization_id AND c.project_id = p.project_id AND c.id = p.context_id
                   LEFT JOIN jinxed.tasks t ON t.organization_id = c.organization_id AND t.project_id = c.project_id
                     AND t.id = c.task_id
                   WHERE p.organization_id = p_org AND p.project_id = p_project AND p.principal_id = p_principal
                     AND p.revoked_at IS NULL AND (p.expires_at IS NULL OR p.expires_at > now())
                     AND c.zone = 'A_EXECUTION'
                     AND (c.task_id IS NULL OR COALESCE(t.verification_subject_id, t.id) = p_subject))
        OR jinxed.principal_read_subject_output(p_org, p_project, p_principal, p_subject)
        OR jinxed.principal_family_conflict(p_org, p_project, p_principal, p_subject)
      WHEN p_zone IN ('C_ADVERSARIAL', 'D_ARBITRATION') THEN
        -- never the executor of the subject, never its blind reviewer (worker attempt or assigned human)
        EXISTS (SELECT 1 FROM jinxed.task_attempts a JOIN jinxed.tasks t
                  ON t.organization_id = a.organization_id AND t.project_id = a.project_id AND t.id = a.task_id
                WHERE a.organization_id = p_org AND a.project_id = p_project AND a.holder_id = p_principal
                  AND ((t.id = p_subject AND a.zone = 'A_EXECUTION')
                       OR (t.verification_subject_id = p_subject AND a.zone = 'B_BLIND')))
        OR EXISTS (SELECT 1 FROM jinxed.reviews r JOIN jinxed.verification_runs v
                     ON v.organization_id = r.organization_id AND v.project_id = r.project_id AND v.id = r.run_id
                   WHERE r.organization_id = p_org AND r.project_id = p_project AND v.subject_task_id = p_subject
                     AND r.kind = 'BLIND' AND r.reviewer_principal_id = p_principal)
        OR jinxed.principal_family_conflict(p_org, p_project, p_principal, p_subject)
      ELSE true END
  $$;
SET ROLE jinxed_owner;
SET search_path = jinxed;

-- ---------------------------------------------------------------------------------------------------------------
-- Blind isolation predicates. A principal is BLIND for a subject while one of its blind reviews of an open run is
-- pending or submitted-but-not-locked: as the assigned human reviewer, or as the holder of an attempt on the blind
-- review task. Everything of the subject's execution tree is then invisible to it (read paths: RLS below).
CREATE FUNCTION jinxed.blind_roots_for(p_org uuid, p_principal uuid) RETURNS uuid[]
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = jinxed, pg_temp AS $$
    SELECT COALESCE(array_agg(DISTINCT v.subject_root_id), '{}'::uuid[])
      FROM jinxed.reviews r JOIN jinxed.verification_runs v
        ON v.organization_id = r.organization_id AND v.project_id = r.project_id AND v.id = r.run_id
      WHERE r.organization_id = p_org AND r.kind = 'BLIND' AND r.status IN ('PENDING', 'SUBMITTED')
        AND v.status IN ('OPEN', 'ESCALATED')
        AND (r.reviewer_principal_id = p_principal
             OR EXISTS (SELECT 1 FROM jinxed.task_attempts a
                        WHERE a.organization_id = r.organization_id AND a.project_id = r.project_id
                          AND a.task_id = r.task_id AND a.holder_id = p_principal))
  $$;

CREATE FUNCTION jinxed.blind_hidden_tasks_for(p_org uuid, p_principal uuid) RETURNS uuid[]
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = jinxed, pg_temp AS $$
    WITH roots AS (SELECT unnest(jinxed.blind_roots_for(p_org, p_principal)) AS root)
    SELECT COALESCE(array_agg(DISTINCT t.id), '{}'::uuid[]) FROM jinxed.tasks t
      WHERE t.organization_id = p_org AND (
        t.root_task_id IN (SELECT root FROM roots)
        -- tasks ABOUT the tree (WP-07 Co reviews, other verification tasks): hidden unless the caller works them
        OR (t.verification_subject_id IS NOT NULL
            AND EXISTS (SELECT 1 FROM jinxed.tasks s
                        WHERE s.organization_id = t.organization_id AND s.project_id = t.project_id
                          AND s.id = t.verification_subject_id AND s.root_task_id IN (SELECT root FROM roots))
            AND NOT EXISTS (SELECT 1 FROM jinxed.task_attempts a
                            WHERE a.organization_id = t.organization_id AND a.project_id = t.project_id
                              AND a.task_id = t.id AND a.holder_id = p_principal)))
  $$;

CREATE FUNCTION jinxed.blind_hidden_tasks() RETURNS uuid[]
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = jinxed, pg_temp AS $$
    SELECT jinxed.blind_hidden_tasks_for(jinxed.current_org_id(), jinxed.current_principal_id())
  $$;

CREATE FUNCTION jinxed.blind_projects() RETURNS uuid[]
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = jinxed, pg_temp AS $$
    SELECT COALESCE(array_agg(DISTINCT v.project_id), '{}'::uuid[]) FROM jinxed.verification_runs v
      WHERE v.organization_id = jinxed.current_org_id()
        AND v.subject_root_id = ANY (jinxed.blind_roots_for(jinxed.current_org_id(), jinxed.current_principal_id()))
  $$;

CREATE FUNCTION jinxed.blind_hidden_attempts_for(p_org uuid, p_principal uuid) RETURNS uuid[]
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = jinxed, pg_temp AS $$
    SELECT COALESCE(array_agg(a.id), '{}'::uuid[]) FROM jinxed.task_attempts a
      WHERE a.organization_id = p_org AND a.task_id = ANY (jinxed.blind_hidden_tasks_for(p_org, p_principal))
  $$;

CREATE FUNCTION jinxed.blind_hidden_artifacts_for(p_org uuid, p_principal uuid) RETURNS uuid[]
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = jinxed, pg_temp AS $$
    WITH att AS (SELECT unnest(jinxed.blind_hidden_attempts_for(p_org, p_principal)) AS id)
    SELECT COALESCE(array_agg(DISTINCT g.artifact_id), '{}'::uuid[]) FROM jinxed.artifact_grants g
      WHERE g.organization_id = p_org AND g.session_id IN (SELECT id FROM att)
  $$;

CREATE FUNCTION jinxed.blind_hidden_artifacts() RETURNS uuid[]
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = jinxed, pg_temp AS $$
    SELECT jinxed.blind_hidden_artifacts_for(jinxed.current_org_id(), jinxed.current_principal_id())
  $$;

CREATE FUNCTION jinxed.blind_hidden_contexts_for(p_org uuid, p_principal uuid) RETURNS uuid[]
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = jinxed, pg_temp AS $$
    WITH tk AS (SELECT unnest(jinxed.blind_hidden_tasks_for(p_org, p_principal)) AS id),
         att AS (SELECT unnest(jinxed.blind_hidden_attempts_for(p_org, p_principal)) AS id),
         prj AS (SELECT DISTINCT v.project_id FROM jinxed.verification_runs v
                 WHERE v.organization_id = p_org
                   AND v.subject_root_id = ANY (jinxed.blind_roots_for(p_org, p_principal)))
    SELECT COALESCE(array_agg(DISTINCT c.id), '{}'::uuid[]) FROM jinxed.contexts c
      WHERE c.organization_id = p_org AND (
        c.task_id IN (SELECT id FROM tk) OR c.attempt_id IN (SELECT id FROM att) OR c.session_id IN (SELECT id FROM att)
        OR c.session_id IN (SELECT s.id FROM jinxed.agent_sessions s WHERE s.organization_id = p_org
                              AND s.task_id IN (SELECT id FROM tk))
        -- untasked non-blind namespaces of the project (shared execution memory) while blind
        OR (c.task_id IS NULL AND c.zone <> 'B_BLIND' AND c.project_id IN (SELECT project_id FROM prj)))
  $$;

CREATE FUNCTION jinxed.blind_hidden_contexts() RETURNS uuid[]
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = jinxed, pg_temp AS $$
    SELECT jinxed.blind_hidden_contexts_for(jinxed.current_org_id(), jinxed.current_principal_id())
  $$;

CREATE FUNCTION jinxed.blind_hidden_runs() RETURNS uuid[]
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = jinxed, pg_temp AS $$
    SELECT COALESCE(array_agg(v.id), '{}'::uuid[]) FROM jinxed.verification_runs v
      WHERE v.organization_id = jinxed.current_org_id()
        AND v.subject_root_id = ANY (jinxed.blind_roots_for(jinxed.current_org_id(), jinxed.current_principal_id()))
  $$;

-- Is the task a verification task (B/C/D of a run)? Definer: also for tasks hidden from the caller.
CREATE FUNCTION jinxed.task_is_verification(p_org uuid, p_project uuid, p_task uuid) RETURNS boolean
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = jinxed, pg_temp AS $$
    SELECT COALESCE((SELECT t.verification_role IS NOT NULL FROM jinxed.tasks t
                     WHERE t.organization_id = p_org AND t.project_id = p_project AND t.id = p_task), false)
  $$;

-- ---------------------------------------------------------------------------------------------------------------
-- Tasks: verification tasks (system only, bound to their run) and the acceptance guard.
CREATE FUNCTION jinxed.tasks_verification_guard() RETURNS trigger
  LANGUAGE plpgsql SET search_path = jinxed, pg_temp AS $$
  DECLARE v record;
  BEGIN
    IF TG_OP = 'UPDATE' THEN
      IF NEW.verification_run_id IS DISTINCT FROM OLD.verification_run_id
         OR NEW.verification_role IS DISTINCT FROM OLD.verification_role THEN
        RAISE EXCEPTION 'verification binding is immutable' USING ERRCODE = 'JX409';
      END IF;
      RETURN NEW;
    END IF;
    IF NEW.zone IN ('C_ADVERSARIAL', 'D_ARBITRATION') AND NEW.verification_role IS NULL THEN
      RAISE EXCEPTION 'zone C/D tasks are verification tasks' USING ERRCODE = 'JX409';
    END IF;
    IF NEW.verification_role IS NULL THEN
      RETURN NEW;
    END IF;
    IF NOT jinxed.caller_is_system() THEN
      RAISE EXCEPTION 'verification tasks are created by the verification service only' USING ERRCODE = '42501';
    END IF;
    SELECT r.subject_task_id, r.status INTO v FROM jinxed.verification_runs r
      WHERE r.organization_id = NEW.organization_id AND r.project_id = NEW.project_id
        AND r.id = NEW.verification_run_id;
    IF NOT FOUND OR v.subject_task_id <> NEW.verification_subject_id OR v.status NOT IN ('OPEN', 'ESCALATED')
       OR NEW.parent_task_id IS NOT NULL THEN
      RAISE EXCEPTION 'verification task does not match its run' USING ERRCODE = 'JX409';
    END IF;
    IF NEW.verification_role = 'arbiter' AND NEW.orchestration_role IS DISTINCT FROM 'co_orchestrator' THEN
      RAISE EXCEPTION 'the arbiter is the Co-Orchestrator' USING ERRCODE = 'JX409';
    END IF;
    IF NEW.verification_role <> 'arbiter' AND NEW.orchestration_role IS NOT NULL THEN
      RAISE EXCEPTION 'reviewer tasks carry no orchestration role' USING ERRCODE = 'JX409';
    END IF;
    RETURN NEW;
  END $$;
CREATE TRIGGER tasks_verification_guard BEFORE INSERT OR UPDATE ON jinxed.tasks
  FOR EACH ROW EXECUTE FUNCTION jinxed.tasks_verification_guard();

-- VERIFYING -> ACCEPTED (WP-08 replaces the WP-04 self-reported checklist):
--   * execution tasks: only with a DECIDED/ACCEPTED run bound to the CURRENT result digest, input and criteria;
--   * verification tasks: only by the system, after their review / decision was bound;
--   * WP-07 planning requests and Co plan reviews keep their orchestration-service path;
--   * any other zone B task is never accepted.
CREATE FUNCTION jinxed.tasks_acceptance_guard() RETURNS trigger
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = jinxed, pg_temp AS $$
  BEGIN
    IF NEW.state <> 'ACCEPTED' OR OLD.state = 'ACCEPTED' THEN
      RETURN NEW;
    END IF;
    IF NEW.orchestration_role = 'primary_orchestrator'
       OR (NEW.orchestration_role = 'co_orchestrator' AND NEW.zone = 'B_BLIND' AND NEW.verification_role IS NULL) THEN
      RETURN NEW;
    END IF;
    IF NEW.verification_role IS NOT NULL THEN
      IF NOT jinxed.caller_is_system() THEN
        RAISE EXCEPTION 'verification tasks are accepted by the verification service only' USING ERRCODE = '42501';
      END IF;
      IF (NEW.verification_role IN ('blind_reviewer', 'adversarial_reviewer')
          AND NOT EXISTS (SELECT 1 FROM jinxed.reviews r
                          WHERE r.organization_id = NEW.organization_id AND r.project_id = NEW.project_id
                            AND r.task_id = NEW.id AND r.status IN ('SUBMITTED', 'LOCKED')))
         OR (NEW.verification_role = 'arbiter'
             AND NOT EXISTS (SELECT 1 FROM jinxed.arbitration_decisions d
                             WHERE d.organization_id = NEW.organization_id AND d.project_id = NEW.project_id
                               AND d.task_id = NEW.id AND d.source = 'co')) THEN
        RAISE EXCEPTION 'verification output was not bound' USING ERRCODE = 'JX409';
      END IF;
      RETURN NEW;
    END IF;
    IF NEW.zone <> 'A_EXECUTION' OR NEW.result IS NULL OR NOT EXISTS (
         SELECT 1 FROM jinxed.verification_runs v
         WHERE v.organization_id = NEW.organization_id AND v.project_id = NEW.project_id
           AND v.subject_task_id = NEW.id AND v.status = 'DECIDED' AND v.outcome = 'ACCEPTED'
           AND v.gates_passed AND v.candidate_digest = jinxed.jsonb_digest(NEW.result)
           AND v.input_hash = NEW.input_hash AND v.criteria_hash = jinxed.jsonb_digest(NEW.acceptance_criteria)) THEN
      RAISE EXCEPTION 'acceptance requires an accepted verification run of the current result'
        USING ERRCODE = 'JX409';
    END IF;
    RETURN NEW;
  END $$;
CREATE TRIGGER tasks_acceptance_guard BEFORE UPDATE OF state ON jinxed.tasks
  FOR EACH ROW EXECUTE FUNCTION jinxed.tasks_acceptance_guard();

-- Review lock: the first valid blind report freezes the blind phase. Re-checks contamination of every principal
-- behind the review at lock time (fail closed: JX409 REVIEWER_CONTAMINATED).
CREATE FUNCTION jinxed.review_locks_guard() RETURNS trigger
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = jinxed, pg_temp AS $$
  DECLARE r record; v record; p uuid;
  BEGIN
    IF TG_OP <> 'INSERT' THEN
      RAISE EXCEPTION 'review locks are append-only' USING ERRCODE = 'JX409';
    END IF;
    SELECT x.* INTO r FROM jinxed.reviews x
      WHERE x.organization_id = NEW.organization_id AND x.project_id = NEW.project_id AND x.id = NEW.review_id;
    SELECT x.* INTO v FROM jinxed.verification_runs x
      WHERE x.organization_id = NEW.organization_id AND x.project_id = NEW.project_id AND x.id = NEW.run_id;
    IF r.kind <> 'BLIND' OR r.run_id <> NEW.run_id OR r.status <> 'SUBMITTED' OR v.status <> 'OPEN'
       OR NEW.report_hash <> r.report_hash OR NEW.snapshot_hash <> v.snapshot_hash
       OR r.report ->> 'runId' IS DISTINCT FROM v.id::text
       OR r.report ->> 'snapshotHash' IS DISTINCT FROM v.snapshot_hash THEN
      RAISE EXCEPTION 'blind lock does not match the run' USING ERRCODE = 'JX409';
    END IF;
    FOR p IN SELECT r.reviewer_principal_id WHERE r.reviewer_principal_id IS NOT NULL
             UNION SELECT a.holder_id FROM jinxed.task_attempts a
                   WHERE a.organization_id = r.organization_id AND a.project_id = r.project_id
                     AND a.task_id = r.task_id LOOP
      IF jinxed.principal_zone_conflict(NEW.organization_id, NEW.project_id, p, v.subject_task_id, 'B_BLIND') THEN
        RAISE EXCEPTION 'REVIEWER_CONTAMINATED' USING ERRCODE = 'JX409';
      END IF;
    END LOOP;
    NEW.lock_hash := encode(sha256(convert_to(NEW.run_id::text || ':' || NEW.snapshot_hash || ':' || NEW.report_hash,
                                              'UTF8')), 'hex');
    NEW.created_at := now();
    RETURN NEW;
  END $$;
CREATE TRIGGER review_locks_guard BEFORE INSERT OR UPDATE OR DELETE ON jinxed.review_locks
  FOR EACH ROW EXECUTE FUNCTION jinxed.review_locks_guard();

-- Runner report: the columns are DERIVED from the report document; the document is bound to the run's candidate
-- digest, frozen baseline hash, a check of that baseline and the exact candidate artifact hashes.
CREATE FUNCTION jinxed.runner_reports_guard() RETURNS trigger
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = jinxed, pg_temp AS $$
  DECLARE v record; b record; want jsonb; got jsonb;
  BEGIN
    IF TG_OP <> 'INSERT' THEN
      RAISE EXCEPTION 'runner reports are append-only' USING ERRCODE = 'JX409';
    END IF;
    IF NOT jinxed.caller_is_runner() THEN
      RAISE EXCEPTION 'runner reports come from the trusted runner only' USING ERRCODE = '42501';
    END IF;
    SELECT x.* INTO v FROM jinxed.verification_runs x
      WHERE x.organization_id = NEW.organization_id AND x.project_id = NEW.project_id AND x.id = NEW.run_id;
    IF NOT FOUND OR v.status <> 'OPEN' OR NOT v.requires_runner OR v.candidate_digest IS NULL THEN
      RAISE EXCEPTION 'run does not accept runner reports' USING ERRCODE = 'JX409';
    END IF;
    SELECT x.* INTO b FROM jinxed.test_baselines x
      WHERE x.organization_id = v.organization_id AND x.project_id = v.project_id AND x.id = v.test_baseline_id;
    NEW.check_name := NEW.report #>> '{check,name}';
    NEW.check_kind := NEW.report #>> '{check,kind}';
    NEW.exit_code := (NEW.report ->> 'exitCode')::int;
    NEW.termination := COALESCE(NEW.report ->> 'termination', '');
    NEW.candidate_digest := COALESCE(NEW.report ->> 'candidateDigest', '');
    NEW.baseline_hash := COALESCE(NEW.report ->> 'baselineHash', '');
    -- a tampered stored baseline can only be REPORTED (termination baseline_tampered, no exit code), never run
    IF NEW.termination = 'baseline_tampered' AND NEW.exit_code IS NOT NULL THEN
      RAISE EXCEPTION 'a tamper report carries no exit code' USING ERRCODE = 'JX409';
    END IF;
    IF NEW.report ->> 'runId' IS DISTINCT FROM v.id::text
       OR NEW.candidate_digest <> v.candidate_digest
       OR NEW.baseline_hash <> v.test_baseline_hash
       OR (b.baseline_hash IS DISTINCT FROM v.test_baseline_hash AND NEW.termination <> 'baseline_tampered')
       OR NOT EXISTS (SELECT 1 FROM jsonb_array_elements(b.checks) c
                      WHERE c ->> 'name' = NEW.check_name AND c ->> 'kind' = NEW.check_kind) THEN
      RAISE EXCEPTION 'runner report is not bound to the run candidate / baseline' USING ERRCODE = 'JX409';
    END IF;
    SELECT COALESCE(jsonb_agg(jsonb_build_object('ref', a ->> 'ref', 'sha256', a ->> 'sha256') ORDER BY a ->> 'ref'),
                    '[]'::jsonb) INTO want FROM jsonb_array_elements(COALESCE(v.candidate -> 'artifacts', '[]')) a;
    SELECT COALESCE(jsonb_agg(jsonb_build_object('ref', a ->> 'ref', 'sha256', a ->> 'sha256') ORDER BY a ->> 'ref'),
                    '[]'::jsonb) INTO got FROM jsonb_array_elements(COALESCE(NEW.report -> 'artifactHashes', '[]')) a;
    IF want <> got THEN
      RAISE EXCEPTION 'runner report artifact hashes do not match the candidate' USING ERRCODE = 'JX409';
    END IF;
    NEW.report_hash := jinxed.jsonb_digest(NEW.report);
    NEW.created_at := now();
    RETURN NEW;
  END $$;
CREATE TRIGGER runner_reports_guard BEFORE INSERT OR UPDATE OR DELETE ON jinxed.runner_reports
  FOR EACH ROW EXECUTE FUNCTION jinxed.runner_reports_guard();

CREATE FUNCTION jinxed.evidence_guard() RETURNS trigger
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = jinxed, pg_temp AS $$
  DECLARE v record; rr record;
  BEGIN
    IF TG_OP <> 'INSERT' THEN
      RAISE EXCEPTION 'evidence is append-only' USING ERRCODE = 'JX409';
    END IF;
    SELECT x.* INTO v FROM jinxed.verification_runs x
      WHERE x.organization_id = NEW.organization_id AND x.project_id = NEW.project_id AND x.id = NEW.run_id;
    IF NOT FOUND OR v.status <> 'OPEN' OR NEW.candidate_digest IS DISTINCT FROM v.candidate_digest THEN
      RAISE EXCEPTION 'evidence is not bound to the run candidate' USING ERRCODE = 'JX409';
    END IF;
    IF NEW.type IN ('test_result', 'build_artifact', 'scan_result') THEN
      -- deterministic results come ONLY from the trusted runner (never from a worker's claim)
      SELECT x.* INTO rr FROM jinxed.runner_reports x
        WHERE x.organization_id = NEW.organization_id AND x.project_id = NEW.project_id AND x.id = NEW.runner_report_id;
      IF NOT FOUND OR rr.run_id <> NEW.run_id OR rr.candidate_digest <> NEW.candidate_digest
         OR rr.report_hash <> NEW.content_hash OR rr.created_by <> jinxed.runner_principal_id() THEN
        RAISE EXCEPTION 'test evidence requires a bound runner report' USING ERRCODE = 'JX409';
      END IF;
    ELSIF NEW.type IN ('source', 'code_reference') THEN
      IF NEW.runner_report_id IS NOT NULL OR NEW.artifact_version_id IS NULL OR NOT EXISTS (
           SELECT 1 FROM jsonb_array_elements(COALESCE(v.candidate -> 'artifacts', '[]')) a
           WHERE a ->> 'versionId' = NEW.artifact_version_id::text AND a ->> 'sha256' = NEW.content_hash)
         OR NOT EXISTS (SELECT 1 FROM jinxed.artifact_versions av
                        WHERE av.organization_id = NEW.organization_id AND av.project_id = NEW.project_id
                          AND av.id = NEW.artifact_version_id AND av.sha256 = NEW.content_hash) THEN
        RAISE EXCEPTION 'artifact evidence must be a hash-checked candidate artifact' USING ERRCODE = 'JX409';
      END IF;
    ELSE
      RAISE EXCEPTION 'evidence type not produced in this version' USING ERRCODE = 'JX409';
    END IF;
    NEW.created_at := now();
    RETURN NEW;
  END $$;
CREATE TRIGGER evidence_guard BEFORE INSERT OR UPDATE OR DELETE ON jinxed.evidence
  FOR EACH ROW EXECUTE FUNCTION jinxed.evidence_guard();

CREATE FUNCTION jinxed.claims_guard() RETURNS trigger
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = jinxed, pg_temp AS $$
  DECLARE v record; n int; runner int;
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
    NEW.created_at := now();
    RETURN NEW;
  END $$;
CREATE TRIGGER claims_guard BEFORE INSERT OR UPDATE OR DELETE ON jinxed.claims
  FOR EACH ROW EXECUTE FUNCTION jinxed.claims_guard();

-- Decision binding: one exact bundle of one run of one candidate under one policy revision (replays refused).
CREATE FUNCTION jinxed.arbitration_decisions_guard() RETURNS trigger
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = jinxed, pg_temp AS $$
  DECLARE v record; t record;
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
        IF t.verification_run_id IS DISTINCT FROM NEW.run_id OR t.verification_role IS DISTINCT FROM 'arbiter'
           OR NOT EXISTS (SELECT 1 FROM jinxed.task_attempts a
                          WHERE a.organization_id = NEW.organization_id AND a.project_id = NEW.project_id
                            AND a.task_id = NEW.task_id AND a.id = NEW.attempt_id) THEN
          RAISE EXCEPTION 'co decision must come from the run arbiter task' USING ERRCODE = 'JX409';
        END IF;
      END IF;
    END IF;
    NEW.created_at := now();
    RETURN NEW;
  END $$;
CREATE TRIGGER arbitration_decisions_guard BEFORE INSERT OR UPDATE OR DELETE ON jinxed.arbitration_decisions
  FOR EACH ROW EXECUTE FUNCTION jinxed.arbitration_decisions_guard();

-- ---------------------------------------------------------------------------------------------------------------
-- Definer entry points.

-- Projects with verification work (system only; ids only).
CREATE FUNCTION jinxed.verification_due_projects(p_limit int)
  RETURNS TABLE (o_organization_id uuid, o_project_id uuid)
  LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = jinxed, pg_temp AS $$
  BEGIN
    IF NOT jinxed.caller_is_system() THEN
      RAISE EXCEPTION 'system principal required' USING ERRCODE = 'JX403';
    END IF;
    RETURN QUERY
      WITH work AS (
        SELECT t.organization_id AS org, t.project_id AS prj FROM jinxed.tasks t
          WHERE t.zone = 'A_EXECUTION' AND t.state IN ('QUEUED', 'ASSIGNED', 'RUNNING', 'VERIFYING')
            AND COALESCE(t.orchestration_role, '') <> 'primary_orchestrator'
        UNION
        SELECT t.organization_id, t.project_id FROM jinxed.tasks t
          WHERE t.verification_role IS NOT NULL AND t.state NOT IN ('COMPLETED', 'CANCELLED')
        UNION
        SELECT v.organization_id, v.project_id FROM jinxed.verification_runs v WHERE v.status IN ('OPEN', 'ESCALATED'))
      SELECT w.org, w.prj FROM work w
        JOIN jinxed.projects pr ON pr.organization_id = w.org AND pr.id = w.prj
        WHERE pr.lifecycle = 'ACTIVE'
        ORDER BY w.org, w.prj
        LIMIT GREATEST(1, LEAST(p_limit, 1000));
  END $$;

-- Runs waiting for the trusted runner (runner only; ids only).
CREATE FUNCTION jinxed.runner_due_runs(p_limit int)
  RETURNS TABLE (o_organization_id uuid, o_project_id uuid, o_run_id uuid)
  LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = jinxed, pg_temp AS $$
  BEGIN
    IF NOT jinxed.caller_is_runner() THEN
      RAISE EXCEPTION 'runner principal required' USING ERRCODE = 'JX403';
    END IF;
    RETURN QUERY
      SELECT v.organization_id, v.project_id, v.id FROM jinxed.verification_runs v
        JOIN jinxed.test_baselines b ON b.organization_id = v.organization_id AND b.project_id = v.project_id
          AND b.id = v.test_baseline_id
        WHERE v.status = 'OPEN' AND v.requires_runner AND v.candidate_digest IS NOT NULL
          AND (SELECT count(*) FROM jinxed.runner_reports r
               WHERE r.run_id = v.id AND r.candidate_digest = v.candidate_digest)
              < jsonb_array_length(b.checks)
        ORDER BY v.created_at LIMIT GREATEST(1, LEAST(p_limit, 100));
  END $$;

-- Candidate artifact objects (system: candidate freeze; runner: re-hash the exact bytes). Never to workers/humans.
-- Only OUTPUTS of the given (candidate) attempt: a write grant bound to that attempt's session and its holder — an
-- executor can never present another task's (e.g. an already accepted) artifact as its own evidence.
CREATE FUNCTION jinxed.verification_artifact_objects(p_org uuid, p_project uuid, p_attempt uuid,
                                                     p_version_ids uuid[])
  RETURNS TABLE (o_version_id uuid, o_artifact_id uuid, o_name text, o_sha256 text, o_object_key text,
                 o_state text, o_size_bytes int)
  LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = jinxed, pg_temp AS $$
  BEGIN
    IF NOT (jinxed.caller_is_system() OR jinxed.caller_is_runner()) OR NOT jinxed.project_in_scope(p_org, p_project) THEN
      RAISE EXCEPTION 'not found' USING ERRCODE = 'JX404';
    END IF;
    RETURN QUERY
      SELECT v.id, v.artifact_id, a.name, v.sha256, v.object_key, v.state, v.size_bytes
        FROM jinxed.artifact_versions v JOIN jinxed.artifacts a
          ON a.organization_id = v.organization_id AND a.project_id = v.project_id AND a.id = v.artifact_id
        WHERE v.organization_id = p_org AND v.project_id = p_project AND v.id = ANY (p_version_ids)
          AND EXISTS (SELECT 1 FROM jinxed.task_attempts t JOIN jinxed.artifact_grants g
                        ON g.organization_id = t.organization_id AND g.project_id = t.project_id
                       AND g.session_id = t.id AND g.principal_id = t.holder_id
                      WHERE t.organization_id = p_org AND t.project_id = p_project AND t.id = p_attempt
                        AND g.artifact_id = v.artifact_id AND g.access = 'write');
  END $$;

-- Model family behind an attempt (system only; NULL = unknown / not a registered worker).
CREATE FUNCTION jinxed.verification_attempt_family(p_org uuid, p_project uuid, p_attempt uuid) RETURNS text
  LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = jinxed, pg_temp AS $$
  BEGIN
    IF NOT jinxed.caller_is_system() OR NOT jinxed.project_in_scope(p_org, p_project) THEN
      RAISE EXCEPTION 'not found' USING ERRCODE = 'JX404';
    END IF;
    RETURN (SELECT w.model_family FROM jinxed.task_attempts a
            JOIN jinxed.workers w ON w.organization_id = a.organization_id AND w.id = a.worker_id
            WHERE a.organization_id = p_org AND a.project_id = p_project AND a.id = p_attempt);
  END $$;

-- Is an ACTIVE worker enrolled in the project whose KNOWN family differs from p_family (system only)?
CREATE FUNCTION jinxed.verification_family_available(p_org uuid, p_project uuid, p_family text) RETURNS boolean
  LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = jinxed, pg_temp AS $$
  BEGIN
    IF NOT jinxed.caller_is_system() OR NOT jinxed.project_in_scope(p_org, p_project) THEN
      RAISE EXCEPTION 'not found' USING ERRCODE = 'JX404';
    END IF;
    RETURN p_family IS NOT NULL AND EXISTS (
      SELECT 1 FROM jinxed.workers w JOIN jinxed.worker_project_enrollments e
        ON e.organization_id = w.organization_id AND e.worker_id = w.id
      WHERE w.organization_id = p_org AND e.project_id = p_project AND e.revoked_at IS NULL
        AND w.status = 'ACTIVE' AND w.model_family IS NOT NULL AND w.model_family <> p_family);
  END $$;

-- Zone C/D read of ONE candidate artifact: only the current holder of an attempt on a C/D task of a run whose blind
-- phase is locked, and only for an artifact of that run's candidate. Anything else is "not found" (no existence leak).
CREATE FUNCTION jinxed.zone_candidate_artifact(p_org uuid, p_project uuid, p_attempt uuid, p_version uuid)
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
        JOIN jinxed.review_locks l ON l.run_id = v.id
        JOIN jinxed.artifact_versions av ON av.organization_id = v.organization_id AND av.project_id = v.project_id
          AND av.id = p_version
        JOIN jinxed.artifacts a ON a.organization_id = av.organization_id AND a.project_id = av.project_id
          AND a.id = av.artifact_id
        WHERE x.organization_id = p_org AND x.project_id = p_project AND x.id = p_attempt
          AND x.holder_id = jinxed.current_principal_id() AND x.status = 'ACTIVE'
          AND x.zone IN ('C_ADVERSARIAL', 'D_ARBITRATION') AND t.zone = x.zone
          AND v.status IN ('OPEN', 'ESCALATED') AND av.state = 'released'
          AND EXISTS (SELECT 1 FROM jsonb_array_elements(COALESCE(v.candidate -> 'artifacts', '[]')) c
                      WHERE c ->> 'versionId' = av.id::text AND c ->> 'sha256' = av.sha256);
  END $$;

-- Human blind reviewer assignment (project owner/admin). The reviewer must be a human project member that is not
-- contaminated for the subject (no execution attempts / A context permissions / reads of the execution output).
CREATE FUNCTION jinxed.verification_review_assign(p_org uuid, p_project uuid, p_run uuid, p_reviewer uuid)
  RETURNS uuid
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = jinxed, pg_temp AS $$
  DECLARE v record; rid uuid;
  BEGIN
    IF NOT jinxed.project_in_scope(p_org, p_project) THEN
      RAISE EXCEPTION 'not found' USING ERRCODE = 'JX404';
    END IF;
    IF NOT jinxed.caller_is_human()
       OR NOT jinxed.caller_project_roles(p_org, p_project) && ARRAY['project_owner', 'project_admin'] THEN
      RAISE EXCEPTION 'reviewer assignment requires project_owner or project_admin' USING ERRCODE = 'JX403';
    END IF;
    -- the definer may not row-lock runs (no UPDATE privilege): a per-run advisory lock serialises human entry points
    PERFORM pg_advisory_xact_lock(hashtextextended('verification_run:' || p_run::text, 0));
    SELECT x.* INTO v FROM jinxed.verification_runs x
      WHERE x.organization_id = p_org AND x.project_id = p_project AND x.id = p_run;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'not found' USING ERRCODE = 'JX404';
    END IF;
    IF v.status <> 'OPEN' OR EXISTS (SELECT 1 FROM jinxed.review_locks l WHERE l.run_id = v.id) THEN
      RAISE EXCEPTION 'the blind phase of this run is closed' USING ERRCODE = 'JX409';
    END IF;
    IF NOT EXISTS (SELECT 1 FROM jinxed.users u JOIN jinxed.project_memberships pm ON pm.user_id = u.id
                   WHERE u.id = p_reviewer AND u.kind = 'human' AND pm.organization_id = p_org
                     AND pm.project_id = p_project AND pm.revoked_at IS NULL) THEN
      RAISE EXCEPTION 'reviewer must be a human project member' USING ERRCODE = 'JX422';
    END IF;
    IF jinxed.principal_zone_conflict(p_org, p_project, p_reviewer, v.subject_task_id, 'B_BLIND') THEN
      RAISE EXCEPTION 'REVIEWER_CONTAMINATED' USING ERRCODE = 'JX409';
    END IF;
    IF EXISTS (SELECT 1 FROM jinxed.reviews r WHERE r.run_id = v.id AND r.reviewer_principal_id = p_reviewer
                 AND r.status IN ('PENDING', 'SUBMITTED')) THEN
      RAISE EXCEPTION 'reviewer already assigned' USING ERRCODE = 'JX409';
    END IF;
    INSERT INTO jinxed.reviews (organization_id, project_id, run_id, kind, reviewer_principal_id, created_by, fake)
      VALUES (p_org, p_project, v.id, 'BLIND', p_reviewer, jinxed.current_principal_id(), false)
      RETURNING id INTO rid;
    RETURN rid;
  END $$;

-- What a human blind reviewer may see of its review: the frozen snapshot only (input, criteria, baseline checks).
CREATE FUNCTION jinxed.verification_review_brief(p_org uuid, p_project uuid, p_review uuid)
  RETURNS TABLE (o_review_id uuid, o_run_id uuid, o_status text, o_snapshot jsonb, o_snapshot_hash text,
                 o_version int)
  LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = jinxed, pg_temp AS $$
  BEGIN
    IF NOT jinxed.project_in_scope(p_org, p_project) THEN
      RETURN;
    END IF;
    RETURN QUERY
      SELECT r.id, v.id, r.status, v.snapshot, v.snapshot_hash, r.version
        FROM jinxed.reviews r JOIN jinxed.verification_runs v ON v.id = r.run_id
        WHERE r.organization_id = p_org AND r.project_id = p_project AND r.id = p_review
          AND r.kind = 'BLIND' AND r.reviewer_principal_id = jinxed.current_principal_id();
  END $$;

-- Human blind report submission (the assigned reviewer only, If-Match on the review version).
CREATE FUNCTION jinxed.verification_review_submit(p_org uuid, p_project uuid, p_review uuid, p_report jsonb,
                                                  p_version int)
  RETURNS int
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = jinxed, pg_temp AS $$
  DECLARE r record; nv int;
  BEGIN
    IF NOT jinxed.project_in_scope(p_org, p_project) OR NOT jinxed.caller_is_human() THEN
      RAISE EXCEPTION 'not found' USING ERRCODE = 'JX404';
    END IF;
    SELECT x.* INTO r FROM jinxed.reviews x
      WHERE x.organization_id = p_org AND x.project_id = p_project AND x.id = p_review
        AND x.reviewer_principal_id = jinxed.current_principal_id() FOR UPDATE;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'not found' USING ERRCODE = 'JX404';
    END IF;
    IF r.version <> p_version THEN
      RAISE EXCEPTION 'version mismatch' USING ERRCODE = 'JX412';
    END IF;
    IF r.status <> 'PENDING' THEN
      RAISE EXCEPTION 'review is not pending' USING ERRCODE = 'JX409';
    END IF;
    UPDATE jinxed.reviews SET status = 'SUBMITTED', report = p_report, report_hash = jinxed.jsonb_digest(p_report),
                              provenance = jsonb_build_object('source', 'human-api', 'principalId',
                                                              jinxed.current_principal_id()),
                              version = version + 1
      WHERE id = r.id RETURNING version INTO nv;
    RETURN nv;
  END $$;

-- Human decision on an ESCALATED run (project owner/admin; never a reviewer of the run; bound to the bundle hash).
CREATE FUNCTION jinxed.verification_human_decide(p_org uuid, p_project uuid, p_run uuid, p_bundle_hash text,
                                                 p_decision text, p_comment text)
  RETURNS uuid
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = jinxed, pg_temp AS $$
  DECLARE v record; did uuid;
  BEGIN
    IF NOT jinxed.project_in_scope(p_org, p_project) THEN
      RAISE EXCEPTION 'not found' USING ERRCODE = 'JX404';
    END IF;
    IF NOT jinxed.caller_is_human()
       OR NOT jinxed.caller_project_roles(p_org, p_project) && ARRAY['project_owner', 'project_admin'] THEN
      RAISE EXCEPTION 'verification decisions require project_owner or project_admin' USING ERRCODE = 'JX403';
    END IF;
    -- the definer may not row-lock runs (no UPDATE privilege): a per-run advisory lock serialises human entry points
    PERFORM pg_advisory_xact_lock(hashtextextended('verification_run:' || p_run::text, 0));
    SELECT x.* INTO v FROM jinxed.verification_runs x
      WHERE x.organization_id = p_org AND x.project_id = p_project AND x.id = p_run;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'not found' USING ERRCODE = 'JX404';
    END IF;
    IF p_decision NOT IN ('ACCEPT', 'CHANGES_REQUESTED', 'REJECT') THEN
      RAISE EXCEPTION 'invalid decision' USING ERRCODE = 'JX422';
    END IF;
    IF v.status <> 'ESCALATED' OR p_bundle_hash IS DISTINCT FROM v.bundle_hash THEN
      RAISE EXCEPTION 'decision is not bound to the escalated bundle' USING ERRCODE = 'JX409';
    END IF;
    IF p_decision = 'ACCEPT' AND v.gates_passed IS NOT TRUE THEN
      RAISE EXCEPTION 'GATES_FAILED' USING ERRCODE = 'JX409';
    END IF;
    IF EXISTS (SELECT 1 FROM jinxed.reviews r WHERE r.run_id = v.id
                 AND r.reviewer_principal_id = jinxed.current_principal_id()) THEN
      RAISE EXCEPTION 'SELF_APPROVAL' USING ERRCODE = 'JX409';
    END IF;
    INSERT INTO jinxed.arbitration_decisions (organization_id, project_id, run_id, source, decision, bundle_hash,
                                              candidate_digest, input_hash, criteria_hash, policy_revision,
                                              comment, decided_by)
      VALUES (p_org, p_project, v.id, 'human', p_decision, v.bundle_hash, v.candidate_digest, v.input_hash,
              v.criteria_hash, v.policy_revision, p_comment, jinxed.current_principal_id())
      RETURNING id INTO did;
    RETURN did;
  END $$;

RESET ROLE;

-- ---------------------------------------------------------------------------------------------------------------
-- WP-07 orchestration guard: the Co-Orchestrator may also run zone-D arbitration tasks (system-created).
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
    ELSIF NEW.orchestration_role = 'co_orchestrator' AND NEW.zone = 'D_ARBITRATION' THEN
      -- WP-08: arbitration of a verification run (bound to the run by tasks_verification_guard)
      IF NEW.parent_task_id IS NOT NULL OR NEW.verification_role IS DISTINCT FROM 'arbiter' OR NEW.plan_id IS NOT NULL
         OR NEW.profile_revision IS DISTINCT FROM inst.profile_revision THEN
        RAISE EXCEPTION 'invalid co-orchestrator arbitration task' USING ERRCODE = 'JX409';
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

-- ---------------------------------------------------------------------------------------------------------------
-- Ownership: definer functions.
ALTER FUNCTION jinxed.worker_family_from_token() OWNER TO jinxed_definer;
ALTER FUNCTION jinxed.task_is_verification(uuid, uuid, uuid) OWNER TO jinxed_definer;
ALTER FUNCTION jinxed.worker_enrollment_token_create(uuid, uuid[], text, int, text, text, text) OWNER TO jinxed_definer;
ALTER FUNCTION jinxed.principal_read_subject_output(uuid, uuid, uuid, uuid) OWNER TO jinxed_definer;
ALTER FUNCTION jinxed.principal_family_conflict(uuid, uuid, uuid, uuid) OWNER TO jinxed_definer;
ALTER FUNCTION jinxed.blind_roots_for(uuid, uuid) OWNER TO jinxed_definer;
ALTER FUNCTION jinxed.blind_hidden_tasks_for(uuid, uuid) OWNER TO jinxed_definer;
ALTER FUNCTION jinxed.blind_hidden_tasks() OWNER TO jinxed_definer;
ALTER FUNCTION jinxed.blind_projects() OWNER TO jinxed_definer;
ALTER FUNCTION jinxed.blind_hidden_attempts_for(uuid, uuid) OWNER TO jinxed_definer;
ALTER FUNCTION jinxed.blind_hidden_artifacts_for(uuid, uuid) OWNER TO jinxed_definer;
ALTER FUNCTION jinxed.blind_hidden_artifacts() OWNER TO jinxed_definer;
ALTER FUNCTION jinxed.blind_hidden_contexts_for(uuid, uuid) OWNER TO jinxed_definer;
ALTER FUNCTION jinxed.blind_hidden_contexts() OWNER TO jinxed_definer;
ALTER FUNCTION jinxed.blind_hidden_runs() OWNER TO jinxed_definer;
ALTER FUNCTION jinxed.tasks_acceptance_guard() OWNER TO jinxed_definer;
ALTER FUNCTION jinxed.review_locks_guard() OWNER TO jinxed_definer;
ALTER FUNCTION jinxed.runner_reports_guard() OWNER TO jinxed_definer;
ALTER FUNCTION jinxed.evidence_guard() OWNER TO jinxed_definer;
ALTER FUNCTION jinxed.claims_guard() OWNER TO jinxed_definer;
ALTER FUNCTION jinxed.arbitration_decisions_guard() OWNER TO jinxed_definer;
ALTER FUNCTION jinxed.verification_due_projects(int) OWNER TO jinxed_definer;
ALTER FUNCTION jinxed.runner_due_runs(int) OWNER TO jinxed_definer;
ALTER FUNCTION jinxed.verification_artifact_objects(uuid, uuid, uuid, uuid[]) OWNER TO jinxed_definer;
ALTER FUNCTION jinxed.zone_candidate_artifact(uuid, uuid, uuid, uuid) OWNER TO jinxed_definer;
ALTER FUNCTION jinxed.verification_attempt_family(uuid, uuid, uuid) OWNER TO jinxed_definer;
ALTER FUNCTION jinxed.verification_family_available(uuid, uuid, text) OWNER TO jinxed_definer;
ALTER FUNCTION jinxed.verification_review_assign(uuid, uuid, uuid, uuid) OWNER TO jinxed_definer;
ALTER FUNCTION jinxed.verification_review_brief(uuid, uuid, uuid) OWNER TO jinxed_definer;
ALTER FUNCTION jinxed.verification_review_submit(uuid, uuid, uuid, jsonb, int) OWNER TO jinxed_definer;
ALTER FUNCTION jinxed.verification_human_decide(uuid, uuid, uuid, text, text, text) OWNER TO jinxed_definer;

REVOKE EXECUTE ON FUNCTION jinxed.runner_principal_id(), jinxed.caller_is_runner(), jinxed.jsonb_digest(jsonb),
  jinxed.test_baseline_digest(jsonb, jsonb, text), jinxed.worker_enrollment_tokens_family(),
  jinxed.worker_family_from_token(), jinxed.workers_family_guard(), jinxed.task_is_verification(uuid, uuid, uuid),
  jinxed.worker_enrollment_token_create(uuid, uuid[], text, int, text, text, text),
  jinxed.test_baselines_guard(), jinxed.verification_runs_guard(), jinxed.reviews_guard(), jinxed.append_only_guard(),
  jinxed.principal_read_subject_output(uuid, uuid, uuid, uuid), jinxed.principal_family_conflict(uuid, uuid, uuid, uuid),
  jinxed.blind_roots_for(uuid, uuid), jinxed.blind_hidden_tasks_for(uuid, uuid), jinxed.blind_hidden_tasks(),
  jinxed.blind_projects(), jinxed.blind_hidden_attempts_for(uuid, uuid), jinxed.blind_hidden_artifacts_for(uuid, uuid),
  jinxed.blind_hidden_artifacts(), jinxed.blind_hidden_contexts_for(uuid, uuid), jinxed.blind_hidden_contexts(),
  jinxed.blind_hidden_runs(), jinxed.tasks_verification_guard(), jinxed.tasks_acceptance_guard(),
  jinxed.review_locks_guard(), jinxed.runner_reports_guard(), jinxed.evidence_guard(), jinxed.claims_guard(),
  jinxed.arbitration_decisions_guard(), jinxed.verification_due_projects(int), jinxed.runner_due_runs(int),
  jinxed.verification_artifact_objects(uuid, uuid, uuid, uuid[]), jinxed.zone_candidate_artifact(uuid, uuid, uuid, uuid),
  jinxed.verification_attempt_family(uuid, uuid, uuid), jinxed.verification_family_available(uuid, uuid, text),
  jinxed.verification_review_assign(uuid, uuid, uuid, uuid), jinxed.verification_review_brief(uuid, uuid, uuid),
  jinxed.verification_review_submit(uuid, uuid, uuid, jsonb, int),
  jinxed.verification_human_decide(uuid, uuid, uuid, text, text, text) FROM PUBLIC;

-- Helpers used inside definer bodies / RLS expressions.
GRANT EXECUTE ON FUNCTION jinxed.runner_principal_id(), jinxed.caller_is_runner(), jinxed.jsonb_digest(jsonb),
  jinxed.test_baseline_digest(jsonb, jsonb, text) TO jinxed_app, jinxed_definer;
GRANT EXECUTE ON FUNCTION jinxed.blind_hidden_tasks(), jinxed.blind_projects(), jinxed.blind_hidden_artifacts(),
  jinxed.blind_hidden_contexts(), jinxed.blind_hidden_runs(), jinxed.blind_hidden_attempts_for(uuid, uuid),
  jinxed.blind_hidden_artifacts_for(uuid, uuid), jinxed.blind_hidden_contexts_for(uuid, uuid),
  jinxed.task_is_verification(uuid, uuid, uuid) TO jinxed_app;
-- Definer entry points (each re-checks its caller).
GRANT EXECUTE ON FUNCTION jinxed.worker_enrollment_token_create(uuid, uuid[], text, int, text, text, text),
  jinxed.verification_due_projects(int), jinxed.runner_due_runs(int),
  jinxed.verification_artifact_objects(uuid, uuid, uuid, uuid[]), jinxed.zone_candidate_artifact(uuid, uuid, uuid, uuid),
  jinxed.verification_attempt_family(uuid, uuid, uuid), jinxed.verification_family_available(uuid, uuid, text),
  jinxed.verification_review_assign(uuid, uuid, uuid, uuid), jinxed.verification_review_brief(uuid, uuid, uuid),
  jinxed.verification_review_submit(uuid, uuid, uuid, jsonb, int),
  jinxed.verification_human_decide(uuid, uuid, uuid, text, text, text) TO jinxed_app;
-- The 6-argument issuance stays callable through the 7-argument form only.
REVOKE EXECUTE ON FUNCTION jinxed.worker_enrollment_token_create(uuid, uuid[], text, int, text, text) FROM jinxed_app;
GRANT EXECUTE ON FUNCTION jinxed.blind_roots_for(uuid, uuid), jinxed.blind_hidden_tasks_for(uuid, uuid),
  jinxed.blind_hidden_attempts_for(uuid, uuid), jinxed.principal_read_subject_output(uuid, uuid, uuid, uuid),
  jinxed.principal_family_conflict(uuid, uuid, uuid, uuid), jinxed.caller_is_human(),
  jinxed.principal_zone_conflict(uuid, uuid, uuid, uuid, text) TO jinxed_definer;

CREATE TRIGGER workers_family_guard BEFORE INSERT OR UPDATE ON jinxed.workers
  FOR EACH ROW EXECUTE FUNCTION jinxed.workers_family_guard();

-- ---------------------------------------------------------------------------------------------------------------
-- Grants + RLS of the new tables (runtime: system writes, runner writes reports, humans write baselines).
ALTER TABLE jinxed.test_baselines ENABLE ROW LEVEL SECURITY;
ALTER TABLE jinxed.test_baselines FORCE ROW LEVEL SECURITY;
ALTER TABLE jinxed.verification_runs ENABLE ROW LEVEL SECURITY;
ALTER TABLE jinxed.verification_runs FORCE ROW LEVEL SECURITY;
ALTER TABLE jinxed.reviews ENABLE ROW LEVEL SECURITY;
ALTER TABLE jinxed.reviews FORCE ROW LEVEL SECURITY;
ALTER TABLE jinxed.review_locks ENABLE ROW LEVEL SECURITY;
ALTER TABLE jinxed.review_locks FORCE ROW LEVEL SECURITY;
ALTER TABLE jinxed.runner_reports ENABLE ROW LEVEL SECURITY;
ALTER TABLE jinxed.runner_reports FORCE ROW LEVEL SECURITY;
ALTER TABLE jinxed.evidence ENABLE ROW LEVEL SECURITY;
ALTER TABLE jinxed.evidence FORCE ROW LEVEL SECURITY;
ALTER TABLE jinxed.claims ENABLE ROW LEVEL SECURITY;
ALTER TABLE jinxed.claims FORCE ROW LEVEL SECURITY;
ALTER TABLE jinxed.arbitration_decisions ENABLE ROW LEVEL SECURITY;
ALTER TABLE jinxed.arbitration_decisions FORCE ROW LEVEL SECURITY;

GRANT SELECT, INSERT ON jinxed.test_baselines, jinxed.review_locks, jinxed.runner_reports, jinxed.evidence,
  jinxed.claims, jinxed.arbitration_decisions TO jinxed_app;
GRANT SELECT, INSERT ON jinxed.verification_runs, jinxed.reviews TO jinxed_app;
GRANT UPDATE (candidate_digest, candidate_attempt_id, candidate, candidate_family, reviewer_replacements, status,
              outcome, reason_codes, bundle, bundle_hash, gates, gates_passed, version)
  ON jinxed.verification_runs TO jinxed_app;
GRANT UPDATE (status, attempt_id, candidate_digest, report, report_hash, provenance, fake, reason_codes, version)
  ON jinxed.reviews TO jinxed_app;

CREATE POLICY test_baselines_read ON jinxed.test_baselines FOR SELECT TO jinxed_app
  USING (jinxed.project_in_scope(organization_id, project_id));
CREATE POLICY test_baselines_insert ON jinxed.test_baselines FOR INSERT TO jinxed_app
  WITH CHECK (jinxed.project_in_scope(organization_id, project_id) AND created_by = jinxed.current_principal_id()
              AND jinxed.caller_is_human()
              AND jinxed.caller_project_roles(organization_id, project_id) && ARRAY['project_owner', 'project_admin']);

CREATE POLICY verification_runs_read ON jinxed.verification_runs FOR SELECT TO jinxed_app
  USING (jinxed.project_in_scope(organization_id, project_id));
CREATE POLICY verification_runs_insert ON jinxed.verification_runs FOR INSERT TO jinxed_app
  WITH CHECK (jinxed.project_in_scope(organization_id, project_id) AND jinxed.caller_is_system()
              AND created_by = jinxed.current_principal_id());
CREATE POLICY verification_runs_update ON jinxed.verification_runs FOR UPDATE TO jinxed_app
  USING (jinxed.project_in_scope(organization_id, project_id) AND jinxed.caller_is_system())
  WITH CHECK (jinxed.project_in_scope(organization_id, project_id));

CREATE POLICY reviews_read ON jinxed.reviews FOR SELECT TO jinxed_app
  USING (jinxed.project_in_scope(organization_id, project_id));
CREATE POLICY reviews_insert ON jinxed.reviews FOR INSERT TO jinxed_app
  WITH CHECK (jinxed.project_in_scope(organization_id, project_id) AND jinxed.caller_is_system()
              AND created_by = jinxed.current_principal_id());
CREATE POLICY reviews_update ON jinxed.reviews FOR UPDATE TO jinxed_app
  USING (jinxed.project_in_scope(organization_id, project_id) AND jinxed.caller_is_system())
  WITH CHECK (jinxed.project_in_scope(organization_id, project_id));

CREATE POLICY review_locks_read ON jinxed.review_locks FOR SELECT TO jinxed_app
  USING (jinxed.project_in_scope(organization_id, project_id));
CREATE POLICY review_locks_insert ON jinxed.review_locks FOR INSERT TO jinxed_app
  WITH CHECK (jinxed.project_in_scope(organization_id, project_id) AND jinxed.caller_is_system()
              AND created_by = jinxed.current_principal_id());

CREATE POLICY runner_reports_read ON jinxed.runner_reports FOR SELECT TO jinxed_app
  USING (jinxed.project_in_scope(organization_id, project_id));
CREATE POLICY runner_reports_insert ON jinxed.runner_reports FOR INSERT TO jinxed_app
  WITH CHECK (jinxed.project_in_scope(organization_id, project_id) AND jinxed.caller_is_runner()
              AND created_by = jinxed.current_principal_id());

CREATE POLICY evidence_read ON jinxed.evidence FOR SELECT TO jinxed_app
  USING (jinxed.project_in_scope(organization_id, project_id));
CREATE POLICY evidence_insert ON jinxed.evidence FOR INSERT TO jinxed_app
  WITH CHECK (jinxed.project_in_scope(organization_id, project_id) AND jinxed.caller_is_system()
              AND created_by = jinxed.current_principal_id());

CREATE POLICY claims_read ON jinxed.claims FOR SELECT TO jinxed_app
  USING (jinxed.project_in_scope(organization_id, project_id));
CREATE POLICY claims_insert ON jinxed.claims FOR INSERT TO jinxed_app
  WITH CHECK (jinxed.project_in_scope(organization_id, project_id) AND jinxed.caller_is_system()
              AND created_by = jinxed.current_principal_id());

CREATE POLICY arbitration_decisions_read ON jinxed.arbitration_decisions FOR SELECT TO jinxed_app
  USING (jinxed.project_in_scope(organization_id, project_id));
CREATE POLICY arbitration_decisions_insert ON jinxed.arbitration_decisions FOR INSERT TO jinxed_app
  WITH CHECK (jinxed.project_in_scope(organization_id, project_id) AND jinxed.caller_is_system()
              AND source IN ('co', 'system') AND decided_by = jinxed.current_principal_id());

-- Definer reads/writes of the new tables (entry points and guards re-check their callers).
GRANT SELECT ON jinxed.test_baselines, jinxed.verification_runs, jinxed.reviews, jinxed.review_locks,
  jinxed.runner_reports, jinxed.evidence, jinxed.claims, jinxed.arbitration_decisions, jinxed.artifact_versions,
  jinxed.artifact_grants, jinxed.audit_events, jinxed.agent_sessions TO jinxed_definer;
GRANT INSERT, UPDATE ON jinxed.reviews TO jinxed_definer;
GRANT INSERT ON jinxed.arbitration_decisions TO jinxed_definer;
GRANT UPDATE (model_family) ON jinxed.workers TO jinxed_definer;
CREATE POLICY test_baselines_definer_read ON jinxed.test_baselines FOR SELECT TO jinxed_definer USING (true);
CREATE POLICY verification_runs_definer_read ON jinxed.verification_runs FOR SELECT TO jinxed_definer USING (true);
CREATE POLICY reviews_definer_read ON jinxed.reviews FOR SELECT TO jinxed_definer USING (true);
CREATE POLICY reviews_definer_insert ON jinxed.reviews FOR INSERT TO jinxed_definer
  WITH CHECK (jinxed.project_in_scope(organization_id, project_id) AND reviewer_principal_id IS NOT NULL
              AND kind = 'BLIND' AND created_by = jinxed.current_principal_id());
CREATE POLICY reviews_definer_update ON jinxed.reviews FOR UPDATE TO jinxed_definer
  USING (jinxed.project_in_scope(organization_id, project_id)
         AND reviewer_principal_id = jinxed.current_principal_id())
  WITH CHECK (jinxed.project_in_scope(organization_id, project_id));
CREATE POLICY review_locks_definer_read ON jinxed.review_locks FOR SELECT TO jinxed_definer USING (true);
CREATE POLICY runner_reports_definer_read ON jinxed.runner_reports FOR SELECT TO jinxed_definer USING (true);
CREATE POLICY evidence_definer_read ON jinxed.evidence FOR SELECT TO jinxed_definer USING (true);
CREATE POLICY claims_definer_read ON jinxed.claims FOR SELECT TO jinxed_definer USING (true);
CREATE POLICY arbitration_decisions_definer_read ON jinxed.arbitration_decisions FOR SELECT TO jinxed_definer
  USING (true);
CREATE POLICY arbitration_decisions_definer_insert ON jinxed.arbitration_decisions FOR INSERT TO jinxed_definer
  WITH CHECK (jinxed.project_in_scope(organization_id, project_id) AND source = 'human'
              AND decided_by = jinxed.current_principal_id());

-- ---------------------------------------------------------------------------------------------------------------
-- Blind isolation (RESTRICTIVE, runtime role, every read path of the execution tree).
CREATE POLICY tasks_blind ON jinxed.tasks AS RESTRICTIVE FOR SELECT TO jinxed_app
  USING (NOT (id = ANY ((SELECT jinxed.blind_hidden_tasks())::uuid[])));
CREATE POLICY task_attempts_blind ON jinxed.task_attempts AS RESTRICTIVE FOR SELECT TO jinxed_app
  USING (NOT (task_id = ANY ((SELECT jinxed.blind_hidden_tasks())::uuid[])));
CREATE POLICY task_transitions_blind ON jinxed.task_transitions AS RESTRICTIVE FOR SELECT TO jinxed_app
  USING (NOT (task_id = ANY ((SELECT jinxed.blind_hidden_tasks())::uuid[])));
CREATE POLICY task_dependencies_blind ON jinxed.task_dependencies AS RESTRICTIVE FOR SELECT TO jinxed_app
  USING (NOT (task_id = ANY ((SELECT jinxed.blind_hidden_tasks())::uuid[]))
         AND NOT (depends_on_task_id = ANY ((SELECT jinxed.blind_hidden_tasks())::uuid[])));
CREATE POLICY quarantined_results_blind ON jinxed.quarantined_results AS RESTRICTIVE FOR SELECT TO jinxed_app
  USING (NOT (task_id = ANY ((SELECT jinxed.blind_hidden_tasks())::uuid[])));
CREATE POLICY usage_records_blind ON jinxed.usage_records AS RESTRICTIVE FOR SELECT TO jinxed_app
  USING (task_id IS NULL OR NOT (task_id = ANY ((SELECT jinxed.blind_hidden_tasks())::uuid[])));
CREATE POLICY agent_messages_blind ON jinxed.agent_messages AS RESTRICTIVE FOR SELECT TO jinxed_app
  USING ((task_id IS NULL OR NOT (task_id = ANY ((SELECT jinxed.blind_hidden_tasks())::uuid[])))
         AND (recipient_task_id IS NULL OR NOT (recipient_task_id = ANY ((SELECT jinxed.blind_hidden_tasks())::uuid[]))));
CREATE POLICY agent_sessions_blind ON jinxed.agent_sessions AS RESTRICTIVE FOR SELECT TO jinxed_app
  USING (task_id IS NULL OR NOT (task_id = ANY ((SELECT jinxed.blind_hidden_tasks())::uuid[])));
CREATE POLICY orchestration_plans_blind ON jinxed.orchestration_plans AS RESTRICTIVE FOR SELECT TO jinxed_app
  USING (NOT (request_task_id = ANY ((SELECT jinxed.blind_hidden_tasks())::uuid[]))
         AND (co_task_id IS NULL OR NOT (co_task_id = ANY ((SELECT jinxed.blind_hidden_tasks())::uuid[]))));
CREATE POLICY orchestration_questions_blind ON jinxed.orchestration_questions AS RESTRICTIVE FOR SELECT TO jinxed_app
  USING (NOT (request_task_id = ANY ((SELECT jinxed.blind_hidden_tasks())::uuid[])));
CREATE POLICY plan_reviews_blind ON jinxed.plan_reviews AS RESTRICTIVE FOR SELECT TO jinxed_app
  USING (NOT (co_task_id = ANY ((SELECT jinxed.blind_hidden_tasks())::uuid[])));
CREATE POLICY artifacts_blind ON jinxed.artifacts AS RESTRICTIVE FOR SELECT TO jinxed_app
  USING (NOT (id = ANY ((SELECT jinxed.blind_hidden_artifacts())::uuid[])));
CREATE POLICY artifact_versions_blind ON jinxed.artifact_versions AS RESTRICTIVE FOR SELECT TO jinxed_app
  USING (NOT (artifact_id = ANY ((SELECT jinxed.blind_hidden_artifacts())::uuid[])));
CREATE POLICY artifact_grants_blind ON jinxed.artifact_grants AS RESTRICTIVE FOR SELECT TO jinxed_app
  USING (NOT (artifact_id = ANY ((SELECT jinxed.blind_hidden_artifacts())::uuid[])));
CREATE POLICY contexts_blind ON jinxed.contexts AS RESTRICTIVE FOR SELECT TO jinxed_app
  USING (NOT (id = ANY ((SELECT jinxed.blind_hidden_contexts())::uuid[])));
CREATE POLICY context_permissions_blind ON jinxed.context_permissions AS RESTRICTIVE FOR SELECT TO jinxed_app
  USING (NOT (context_id = ANY ((SELECT jinxed.blind_hidden_contexts())::uuid[])));
CREATE POLICY memory_entries_blind ON jinxed.memory_entries AS RESTRICTIVE FOR SELECT TO jinxed_app
  USING (NOT (context_id = ANY ((SELECT jinxed.blind_hidden_contexts())::uuid[])));
-- Event / audit streams of a project are hidden ENTIRELY while the caller is blind in it (payloads, aggregate ids and
-- resource ids would otherwise leak execution existence and content).
CREATE POLICY project_events_blind ON jinxed.project_events AS RESTRICTIVE FOR SELECT TO jinxed_app
  USING (NOT (project_id = ANY ((SELECT jinxed.blind_projects())::uuid[])));
CREATE POLICY audit_events_blind ON jinxed.audit_events AS RESTRICTIVE FOR SELECT TO jinxed_app
  USING (project_id IS NULL OR NOT (project_id = ANY ((SELECT jinxed.blind_projects())::uuid[])));
CREATE POLICY project_audit_events_blind ON jinxed.project_audit_events AS RESTRICTIVE FOR SELECT TO jinxed_app
  USING (NOT (project_id = ANY ((SELECT jinxed.blind_projects())::uuid[])));
-- Verification records of a hidden subject (candidate, bundle, other reviews, runner output, decisions).
CREATE POLICY verification_runs_blind ON jinxed.verification_runs AS RESTRICTIVE FOR SELECT TO jinxed_app
  USING (NOT (id = ANY ((SELECT jinxed.blind_hidden_runs())::uuid[])));
CREATE POLICY reviews_blind ON jinxed.reviews AS RESTRICTIVE FOR SELECT TO jinxed_app
  USING (NOT (run_id = ANY ((SELECT jinxed.blind_hidden_runs())::uuid[]))
         OR reviewer_principal_id = jinxed.current_principal_id());
CREATE POLICY review_locks_blind ON jinxed.review_locks AS RESTRICTIVE FOR SELECT TO jinxed_app
  USING (NOT (run_id = ANY ((SELECT jinxed.blind_hidden_runs())::uuid[])));
CREATE POLICY runner_reports_blind ON jinxed.runner_reports AS RESTRICTIVE FOR SELECT TO jinxed_app
  USING (NOT (run_id = ANY ((SELECT jinxed.blind_hidden_runs())::uuid[])));
CREATE POLICY evidence_blind ON jinxed.evidence AS RESTRICTIVE FOR SELECT TO jinxed_app
  USING (NOT (run_id = ANY ((SELECT jinxed.blind_hidden_runs())::uuid[])));
CREATE POLICY claims_blind ON jinxed.claims AS RESTRICTIVE FOR SELECT TO jinxed_app
  USING (NOT (run_id = ANY ((SELECT jinxed.blind_hidden_runs())::uuid[])));
CREATE POLICY arbitration_decisions_blind ON jinxed.arbitration_decisions AS RESTRICTIVE FOR SELECT TO jinxed_app
  USING (NOT (run_id = ANY ((SELECT jinxed.blind_hidden_runs())::uuid[])));

-- Writes that would hand hidden material to a blind principal: no artifact grant / context permission to it, and
-- no agent message to a verification task (executors cannot talk to their reviewers; only the system can).
CREATE POLICY artifact_grants_blind_insert ON jinxed.artifact_grants AS RESTRICTIVE FOR INSERT TO jinxed_app
  WITH CHECK (principal_id IS NULL
              OR NOT (artifact_id = ANY (jinxed.blind_hidden_artifacts_for(organization_id, principal_id))));
CREATE POLICY context_permissions_blind_insert ON jinxed.context_permissions AS RESTRICTIVE FOR INSERT TO jinxed_app
  WITH CHECK (NOT (context_id = ANY (jinxed.blind_hidden_contexts_for(organization_id, principal_id))));
CREATE POLICY agent_messages_verification_insert ON jinxed.agent_messages AS RESTRICTIVE FOR INSERT TO jinxed_app
  WITH CHECK (recipient_task_id IS NULL OR jinxed.caller_is_system()
              OR NOT jinxed.task_is_verification(organization_id, project_id, recipient_task_id));
