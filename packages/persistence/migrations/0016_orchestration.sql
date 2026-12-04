-- 0016 (WP-07): project orchestration — agent registry, per-project Primary/Co instances, agent sessions, plan
-- proposals, Co-Orchestrator reviews (veto/escalation), questions/answers, supervisor metadata. Spec refs: §5.1
-- (REQ-020, assignment modes), §5.3, §7.1, §7.2, §12, §14 ("genau ein aktives Primary-/Co-Rollenbinding pro
-- Projektprofil"), §18 WP-07/G07; ADR-0015, ADR-0016, ADR-0019, ADR-0020, ADR-0021. 0001–0015 are not edited.
--
-- * agent_definitions: ORG-scoped registry of agent templates (harness, model family, capabilities, trust, regions,
--   instance quota). Written by human org owners/admins only; capability status is `fake` for the fake harness and
--   `unverified` otherwise (no live capability evidence before WP-06).
-- * agent_instances: the actual identities started for a project. Every instance has its OWN agent principal
--   (users.kind = 'agent', issuer 'jinxed:agent-instance'; no memberships, not a worker, no rights of its own).
--   Exactly one ACTIVE Primary and one ACTIVE Co instance per project, pinned to a profile revision; instances are
--   created only by definer functions from the CURRENT valid profile + assignments (never from request input).
--   A SHARED_TEMPLATE definition used by two projects yields two instances, two principals, separate sessions.
-- * agent_sessions: one session (own context namespace) per orchestration task; Primary and Co never share one.
-- * tasks gain orchestration_role / agent_instance_id / plan_id / plan_step / profile_revision (immutable: the
--   runtime role has no UPDATE grant on them). Co-review tasks and plan-materialised tasks can only be inserted by
--   the system principal; a Primary request task only for the project's ACTIVE Primary instance.
-- * orchestration_plans: the validated (untrusted) proposal of one planning attempt, its server-computed hash and a
--   guarded status machine. UNDER_REVIEW → APPROVED/VETOED requires the matching Co review row (DB-bound to plan id,
--   hash, the co-review task, its succeeded attempt and the Co instance); ESCALATED → APPROVED/VETOED only by a human
--   project owner/admin through jinxed.orchestration_plan_decide. Nobody can approve a plan around the Co.
-- * Events (SSE feed) are written by definer triggers from the row changes; the runtime role can no longer insert
--   `orchestration.*` or `session.started` feed events itself.

SET ROLE jinxed_owner;
SET search_path = jinxed;

-- ---------------------------------------------------------------------------------------------------------------
-- Agent registry (org-scoped templates)
CREATE TABLE jinxed.agent_definitions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL REFERENCES jinxed.organizations(id),
  ref text NOT NULL CHECK (ref ~ '^[A-Za-z0-9._:/@-]{1,200}$'),
  harness text NOT NULL CHECK (harness ~ '^[a-z0-9][a-z0-9._-]{0,62}$'),
  model_family text NOT NULL CHECK (model_family ~ '^[A-Za-z0-9][A-Za-z0-9._:/@-]{0,99}$'),
  capabilities text[] NOT NULL DEFAULT '{}' CHECK (cardinality(capabilities) <= 50),
  capability_status text NOT NULL CHECK (capability_status IN ('fake', 'unverified')),
  trust_level text NOT NULL CHECK (trust_level IN ('low', 'standard', 'high')),
  regions text[] NOT NULL DEFAULT '{}' CHECK (cardinality(regions) <= 20),
  max_instances int NOT NULL DEFAULT 10 CHECK (max_instances BETWEEN 1 AND 1000),
  status text NOT NULL DEFAULT 'ACTIVE' CHECK (status IN ('ACTIVE', 'RETIRED')),
  created_by uuid NOT NULL REFERENCES jinxed.users(id),
  version int NOT NULL DEFAULT 1,
  created_at timestamptz NOT NULL DEFAULT now(),
  -- Capabilities come from documented interfaces/contract tests, never self-assessment (§5.3): only the fake harness
  -- is `fake`, everything else stays `unverified` until WP-06 live evidence exists.
  CHECK ((harness = 'fake') = (capability_status = 'fake')),
  UNIQUE (organization_id, ref),
  UNIQUE (organization_id, id)
);
ALTER TABLE jinxed.agent_definitions ENABLE ROW LEVEL SECURITY;
ALTER TABLE jinxed.agent_definitions FORCE ROW LEVEL SECURITY;
CREATE POLICY agent_definitions_read ON jinxed.agent_definitions FOR SELECT TO jinxed_app
  USING (organization_id = jinxed.current_org_id()
         AND (jinxed.caller_is_system() OR cardinality(COALESCE(jinxed.caller_org_roles(organization_id), '{}')) > 0));
CREATE POLICY agent_definitions_insert ON jinxed.agent_definitions FOR INSERT TO jinxed_app
  WITH CHECK (organization_id = jinxed.current_org_id() AND created_by = jinxed.current_principal_id()
              AND jinxed.caller_is_human() AND status = 'ACTIVE' AND version = 1
              AND jinxed.caller_org_roles(organization_id) && ARRAY['org_owner', 'org_admin']);

-- ---------------------------------------------------------------------------------------------------------------
-- Agent instances (per project; own principal each)
CREATE TABLE jinxed.agent_instances (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL,
  project_id uuid NOT NULL,
  role text NOT NULL CHECK (role IN ('primary_orchestrator', 'co_orchestrator', 'executor', 'blind_reviewer',
                                     'adversarial_reviewer', 'researcher', 'qa', 'security_analyst',
                                     'release_agent')),
  assignment_mode text NOT NULL CHECK (assignment_mode IN ('SHARED_TEMPLATE', 'DEDICATED', 'DYNAMIC')),
  agent_definition_id uuid,
  principal_id uuid NOT NULL UNIQUE REFERENCES jinxed.users(id),
  harness text NOT NULL CHECK (length(harness) BETWEEN 1 AND 100),
  model_family text NOT NULL CHECK (length(model_family) BETWEEN 1 AND 100),
  profile_revision int NOT NULL CHECK (profile_revision >= 1),
  status text NOT NULL DEFAULT 'ACTIVE' CHECK (status IN ('ACTIVE', 'RETIRED')),
  version int NOT NULL DEFAULT 1,
  created_at timestamptz NOT NULL DEFAULT now(),
  retired_at timestamptz,
  CHECK ((status = 'RETIRED') = (retired_at IS NOT NULL)),
  CHECK (assignment_mode = 'DEDICATED' OR agent_definition_id IS NOT NULL),
  UNIQUE (organization_id, project_id, id),
  FOREIGN KEY (organization_id, project_id) REFERENCES jinxed.projects(organization_id, id),
  FOREIGN KEY (organization_id, agent_definition_id) REFERENCES jinxed.agent_definitions(organization_id, id),
  FOREIGN KEY (organization_id, project_id, profile_revision)
    REFERENCES jinxed.orchestration_profiles(organization_id, project_id, revision)
);
-- §14: exactly one active Primary and one active Co binding per project.
CREATE UNIQUE INDEX agent_instances_one_orchestrator ON jinxed.agent_instances (organization_id, project_id, role)
  WHERE status = 'ACTIVE' AND role IN ('primary_orchestrator', 'co_orchestrator');
CREATE UNIQUE INDEX agent_instances_one_per_definition
  ON jinxed.agent_instances (organization_id, project_id, role, agent_definition_id)
  WHERE status = 'ACTIVE' AND agent_definition_id IS NOT NULL AND role NOT IN ('primary_orchestrator', 'co_orchestrator');
CREATE INDEX agent_instances_definition_idx ON jinxed.agent_instances (agent_definition_id) WHERE status = 'ACTIVE';
ALTER TABLE jinxed.agent_instances ENABLE ROW LEVEL SECURITY;
ALTER TABLE jinxed.agent_instances FORCE ROW LEVEL SECURITY;
CREATE POLICY agent_instances_read ON jinxed.agent_instances FOR SELECT TO jinxed_app
  USING (jinxed.project_in_scope(organization_id, project_id));

-- ---------------------------------------------------------------------------------------------------------------
-- Task columns (immutable for every runtime caller: no UPDATE grant on them)
ALTER TABLE jinxed.tasks
  ADD COLUMN orchestration_role text CHECK (orchestration_role IN ('primary_orchestrator', 'co_orchestrator',
    'executor', 'blind_reviewer', 'adversarial_reviewer', 'researcher', 'qa', 'security_analyst', 'release_agent')),
  ADD COLUMN agent_instance_id uuid,
  ADD COLUMN plan_id uuid,
  ADD COLUMN plan_step text CHECK (plan_step ~ '^[a-z][a-z0-9-]{0,39}$'),
  ADD COLUMN profile_revision int CHECK (profile_revision >= 1),
  ADD CONSTRAINT tasks_agent_instance_fk FOREIGN KEY (organization_id, project_id, agent_instance_id)
    REFERENCES jinxed.agent_instances(organization_id, project_id, id),
  ADD CONSTRAINT tasks_plan_step_pair CHECK ((plan_id IS NULL) = (plan_step IS NULL)),
  ADD CONSTRAINT tasks_orchestration_instance CHECK (orchestration_role IS NULL OR agent_instance_id IS NOT NULL);
CREATE UNIQUE INDEX tasks_plan_step_unique ON jinxed.tasks (plan_id, plan_step) WHERE plan_id IS NOT NULL;

-- ---------------------------------------------------------------------------------------------------------------
-- Agent sessions: one per orchestration task, own context namespace
CREATE TABLE jinxed.agent_sessions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL,
  project_id uuid NOT NULL,
  instance_id uuid NOT NULL,
  task_id uuid NOT NULL UNIQUE,
  context_id uuid NOT NULL UNIQUE,
  zone text NOT NULL CHECK (zone IN ('A_EXECUTION', 'B_BLIND')),
  status text NOT NULL DEFAULT 'OPEN' CHECK (status IN ('OPEN', 'CLOSED')),
  created_by uuid NOT NULL REFERENCES jinxed.users(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (organization_id, project_id, id),
  FOREIGN KEY (organization_id, project_id, instance_id) REFERENCES jinxed.agent_instances(organization_id, project_id, id),
  FOREIGN KEY (organization_id, project_id, task_id) REFERENCES jinxed.tasks(organization_id, project_id, id),
  FOREIGN KEY (organization_id, project_id, context_id) REFERENCES jinxed.contexts(organization_id, project_id, id)
);
ALTER TABLE jinxed.agent_sessions ENABLE ROW LEVEL SECURITY;
ALTER TABLE jinxed.agent_sessions FORCE ROW LEVEL SECURITY;
CREATE POLICY agent_sessions_read ON jinxed.agent_sessions FOR SELECT TO jinxed_app
  USING (jinxed.project_in_scope(organization_id, project_id));

-- ---------------------------------------------------------------------------------------------------------------
-- Plans (one row per planning attempt output)
CREATE TABLE jinxed.orchestration_plans (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL,
  project_id uuid NOT NULL,
  request_task_id uuid NOT NULL,
  round int NOT NULL CHECK (round BETWEEN 1 AND 10),
  source_attempt_id uuid NOT NULL UNIQUE,
  primary_instance_id uuid NOT NULL,
  primary_session_id uuid NOT NULL,
  profile_revision int NOT NULL CHECK (profile_revision >= 1),
  kind text NOT NULL CHECK (kind IN ('plan', 'questions', 'invalid')),
  status text NOT NULL CHECK (status IN ('REJECTED', 'NEEDS_INPUT', 'ANSWERED', 'UNDER_REVIEW', 'APPROVED',
                                         'VETOED', 'ESCALATED', 'MATERIALIZED', 'CANCELLED')),
  plan jsonb CHECK (plan IS NULL OR (jsonb_typeof(plan) = 'object' AND pg_column_size(plan) <= 65536)),
  plan_hash text CHECK (plan_hash ~ '^[0-9a-f]{64}$'),
  proposal_digest text NOT NULL CHECK (proposal_digest ~ '^[0-9a-f]{64}$'),
  reason_codes text[] NOT NULL DEFAULT '{}' CHECK (cardinality(reason_codes) <= 50),
  co_task_id uuid UNIQUE,
  co_instance_id uuid,
  co_session_id uuid,
  decided_by uuid REFERENCES jinxed.users(id),
  decided_at timestamptz,
  version int NOT NULL DEFAULT 1,
  created_by uuid NOT NULL REFERENCES jinxed.users(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CHECK ((kind = 'plan') = (plan IS NOT NULL AND plan_hash IS NOT NULL)),
  CHECK (status NOT IN ('UNDER_REVIEW', 'APPROVED', 'VETOED', 'ESCALATED', 'MATERIALIZED')
         OR (kind = 'plan' AND co_task_id IS NOT NULL AND co_instance_id IS NOT NULL AND co_session_id IS NOT NULL)),
  CHECK (status NOT IN ('NEEDS_INPUT', 'ANSWERED') OR kind = 'questions'),
  CHECK (co_instance_id IS DISTINCT FROM primary_instance_id),
  CHECK (co_session_id IS DISTINCT FROM primary_session_id),
  UNIQUE (organization_id, project_id, id),
  UNIQUE (request_task_id, round),
  FOREIGN KEY (organization_id, project_id, request_task_id) REFERENCES jinxed.tasks(organization_id, project_id, id),
  FOREIGN KEY (organization_id, project_id, source_attempt_id)
    REFERENCES jinxed.task_attempts(organization_id, project_id, id),
  FOREIGN KEY (organization_id, project_id, primary_instance_id)
    REFERENCES jinxed.agent_instances(organization_id, project_id, id),
  FOREIGN KEY (organization_id, project_id, primary_session_id)
    REFERENCES jinxed.agent_sessions(organization_id, project_id, id),
  FOREIGN KEY (organization_id, project_id, co_task_id) REFERENCES jinxed.tasks(organization_id, project_id, id),
  FOREIGN KEY (organization_id, project_id, co_instance_id)
    REFERENCES jinxed.agent_instances(organization_id, project_id, id),
  FOREIGN KEY (organization_id, project_id, co_session_id)
    REFERENCES jinxed.agent_sessions(organization_id, project_id, id)
);
CREATE INDEX orchestration_plans_status_idx ON jinxed.orchestration_plans (organization_id, project_id, status);
ALTER TABLE jinxed.tasks ADD CONSTRAINT tasks_plan_fk FOREIGN KEY (organization_id, project_id, plan_id)
  REFERENCES jinxed.orchestration_plans(organization_id, project_id, id);
ALTER TABLE jinxed.orchestration_plans ENABLE ROW LEVEL SECURITY;
ALTER TABLE jinxed.orchestration_plans FORCE ROW LEVEL SECURITY;
CREATE POLICY orchestration_plans_read ON jinxed.orchestration_plans FOR SELECT TO jinxed_app
  USING (jinxed.project_in_scope(organization_id, project_id));
CREATE POLICY orchestration_plans_insert ON jinxed.orchestration_plans FOR INSERT TO jinxed_app
  WITH CHECK (jinxed.project_in_scope(organization_id, project_id) AND jinxed.caller_is_system()
              AND created_by = jinxed.current_principal_id() AND version = 1 AND decided_by IS NULL
              AND status IN ('REJECTED', 'NEEDS_INPUT', 'UNDER_REVIEW'));
CREATE POLICY orchestration_plans_update ON jinxed.orchestration_plans FOR UPDATE TO jinxed_app
  USING (jinxed.project_in_scope(organization_id, project_id) AND jinxed.caller_is_system())
  WITH CHECK (jinxed.project_in_scope(organization_id, project_id));

-- Co-Orchestrator verdicts, bound to plan id + hash + co-review task + its succeeded attempt + the Co instance.
CREATE TABLE jinxed.plan_reviews (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL,
  project_id uuid NOT NULL,
  plan_id uuid NOT NULL UNIQUE,
  plan_hash text NOT NULL CHECK (plan_hash ~ '^[0-9a-f]{64}$'),
  co_task_id uuid NOT NULL,
  co_attempt_id uuid NOT NULL,
  reviewer_instance_id uuid NOT NULL,
  reviewer_session_id uuid NOT NULL,
  decision text NOT NULL CHECK (decision IN ('APPROVE', 'VETO', 'ESCALATE')),
  reason_codes text[] NOT NULL DEFAULT '{}' CHECK (cardinality(reason_codes) <= 10),
  created_by uuid NOT NULL REFERENCES jinxed.users(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (organization_id, project_id, id),
  FOREIGN KEY (organization_id, project_id, plan_id) REFERENCES jinxed.orchestration_plans(organization_id, project_id, id),
  FOREIGN KEY (organization_id, project_id, co_task_id) REFERENCES jinxed.tasks(organization_id, project_id, id),
  FOREIGN KEY (organization_id, project_id, co_attempt_id)
    REFERENCES jinxed.task_attempts(organization_id, project_id, id),
  FOREIGN KEY (organization_id, project_id, reviewer_instance_id)
    REFERENCES jinxed.agent_instances(organization_id, project_id, id),
  FOREIGN KEY (organization_id, project_id, reviewer_session_id)
    REFERENCES jinxed.agent_sessions(organization_id, project_id, id)
);
ALTER TABLE jinxed.plan_reviews ENABLE ROW LEVEL SECURITY;
ALTER TABLE jinxed.plan_reviews FORCE ROW LEVEL SECURITY;
CREATE POLICY plan_reviews_read ON jinxed.plan_reviews FOR SELECT TO jinxed_app
  USING (jinxed.project_in_scope(organization_id, project_id));
CREATE POLICY plan_reviews_insert ON jinxed.plan_reviews FOR INSERT TO jinxed_app
  WITH CHECK (jinxed.project_in_scope(organization_id, project_id) AND jinxed.caller_is_system()
              AND created_by = jinxed.current_principal_id());

-- Questions of the Primary and human answers (question/answer events).
CREATE TABLE jinxed.orchestration_questions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL,
  project_id uuid NOT NULL,
  plan_id uuid NOT NULL,
  request_task_id uuid NOT NULL,
  key text NOT NULL CHECK (key ~ '^[a-z][a-z0-9-]{0,39}$'),
  text text NOT NULL CHECK (length(text) BETWEEN 1 AND 2000),
  status text NOT NULL DEFAULT 'OPEN' CHECK (status IN ('OPEN', 'ANSWERED', 'CANCELLED')),
  answer text CHECK (answer IS NULL OR length(answer) BETWEEN 1 AND 4000),
  answered_by uuid REFERENCES jinxed.users(id),
  answered_at timestamptz,
  version int NOT NULL DEFAULT 1,
  created_at timestamptz NOT NULL DEFAULT now(),
  CHECK ((status = 'ANSWERED') = (answer IS NOT NULL AND answered_by IS NOT NULL AND answered_at IS NOT NULL)),
  UNIQUE (organization_id, project_id, id),
  UNIQUE (plan_id, key),
  FOREIGN KEY (organization_id, project_id, plan_id) REFERENCES jinxed.orchestration_plans(organization_id, project_id, id),
  FOREIGN KEY (organization_id, project_id, request_task_id) REFERENCES jinxed.tasks(organization_id, project_id, id)
);
ALTER TABLE jinxed.orchestration_questions ENABLE ROW LEVEL SECURITY;
ALTER TABLE jinxed.orchestration_questions FORCE ROW LEVEL SECURITY;
CREATE POLICY orchestration_questions_read ON jinxed.orchestration_questions FOR SELECT TO jinxed_app
  USING (jinxed.project_in_scope(organization_id, project_id));
CREATE POLICY orchestration_questions_insert ON jinxed.orchestration_questions FOR INSERT TO jinxed_app
  WITH CHECK (jinxed.project_in_scope(organization_id, project_id) AND jinxed.caller_is_system()
              AND status = 'OPEN' AND version = 1 AND answer IS NULL);
-- Answers: human task writers (OPEN → ANSWERED as themselves); cancellation: the system principal.
CREATE POLICY orchestration_questions_update ON jinxed.orchestration_questions FOR UPDATE TO jinxed_app
  USING (jinxed.project_in_scope(organization_id, project_id)
         AND (jinxed.caller_is_system() OR (jinxed.caller_is_human() AND jinxed.caller_is_task_writer(organization_id, project_id))))
  WITH CHECK (jinxed.project_in_scope(organization_id, project_id));

-- ---------------------------------------------------------------------------------------------------------------
-- Guards
CREATE FUNCTION jinxed.tasks_orchestration_guard() RETURNS trigger
  LANGUAGE plpgsql SET search_path = jinxed, pg_temp AS $$
  DECLARE inst record; subj record;
  BEGIN
    IF NEW.orchestration_role IS NULL AND NEW.plan_id IS NULL AND NEW.agent_instance_id IS NULL
       AND NEW.profile_revision IS NULL THEN
      RETURN NEW;
    END IF;
    -- Co-review tasks and plan-materialised tasks: system principal only (a member cannot forge a co-review task).
    IF (NEW.orchestration_role = 'co_orchestrator' OR NEW.plan_id IS NOT NULL) AND NOT jinxed.caller_is_system() THEN
      RAISE EXCEPTION 'orchestration tasks are created by the orchestration service only' USING ERRCODE = '42501';
    END IF;
    IF NEW.agent_instance_id IS NOT NULL THEN
      SELECT i.role, i.status INTO inst FROM jinxed.agent_instances i
        WHERE i.organization_id = NEW.organization_id AND i.project_id = NEW.project_id
          AND i.id = NEW.agent_instance_id;
      IF NOT FOUND OR inst.status <> 'ACTIVE' OR inst.role IS DISTINCT FROM NEW.orchestration_role THEN
        RAISE EXCEPTION 'task role does not match an active agent instance of the project' USING ERRCODE = 'JX409';
      END IF;
    END IF;
    IF NEW.orchestration_role = 'primary_orchestrator' THEN
      IF NEW.parent_task_id IS NOT NULL OR NEW.zone <> 'A_EXECUTION' OR NEW.plan_id IS NOT NULL
         OR NEW.profile_revision IS NULL THEN
        RAISE EXCEPTION 'invalid primary orchestration request task' USING ERRCODE = 'JX409';
      END IF;
    ELSIF NEW.orchestration_role = 'co_orchestrator' THEN
      -- Blind zone on the request task: the database refuses the co-review lease to any worker principal that ran
      -- the planning attempt (and vice versa), see jinxed.principal_zone_conflict (0014).
      SELECT t.orchestration_role INTO subj FROM jinxed.tasks t
        WHERE t.organization_id = NEW.organization_id AND t.project_id = NEW.project_id
          AND t.id = NEW.verification_subject_id;
      IF NEW.parent_task_id IS NOT NULL OR NEW.zone <> 'B_BLIND' OR NOT FOUND
         OR subj.orchestration_role IS DISTINCT FROM 'primary_orchestrator' THEN
        RAISE EXCEPTION 'invalid co-orchestrator review task' USING ERRCODE = 'JX409';
      END IF;
    ELSIF NEW.plan_id IS NOT NULL AND NEW.orchestration_role IS NULL THEN
      RAISE EXCEPTION 'plan tasks carry their routed role' USING ERRCODE = 'JX409';
    END IF;
    RETURN NEW;
  END $$;
CREATE TRIGGER tasks_orchestration_guard BEFORE INSERT ON jinxed.tasks
  FOR EACH ROW EXECUTE FUNCTION jinxed.tasks_orchestration_guard();

CREATE FUNCTION jinxed.orchestration_plans_guard() RETURNS trigger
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
    IF OLD.status = 'UNDER_REVIEW' AND NEW.status IN ('APPROVED', 'VETOED') THEN
      -- Only the bound Co verdict moves a plan out of review (no approval around the Co, no forged verdict).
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
      -- Escalations are decided by a human project owner/admin only (orchestration_plan_decide).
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
CREATE TRIGGER orchestration_plans_guard BEFORE UPDATE ON jinxed.orchestration_plans
  FOR EACH ROW EXECUTE FUNCTION jinxed.orchestration_plans_guard();

-- A review is accepted only for the plan's own co-review task, run by its Co instance in its Co session, from a
-- SUCCEEDED attempt of a worker principal that never held an attempt of the planning (request) task.
CREATE FUNCTION jinxed.plan_reviews_bind() RETURNS trigger
  LANGUAGE plpgsql SET search_path = jinxed, pg_temp AS $$
  DECLARE p record; a record;
  BEGIN
    IF NOT jinxed.caller_is_system() THEN
      RAISE EXCEPTION 'reviews are recorded by the orchestration service only' USING ERRCODE = '42501';
    END IF;
    SELECT pl.status, pl.plan_hash, pl.co_task_id, pl.co_instance_id, pl.co_session_id, pl.request_task_id
      INTO p FROM jinxed.orchestration_plans pl
      WHERE pl.organization_id = NEW.organization_id AND pl.project_id = NEW.project_id AND pl.id = NEW.plan_id
      FOR UPDATE;
    IF NOT FOUND OR p.status <> 'UNDER_REVIEW' OR p.plan_hash <> NEW.plan_hash OR p.co_task_id <> NEW.co_task_id
       OR p.co_instance_id <> NEW.reviewer_instance_id OR p.co_session_id <> NEW.reviewer_session_id THEN
      RAISE EXCEPTION 'review is not bound to the plan under review' USING ERRCODE = 'JX409';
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
CREATE TRIGGER plan_reviews_bind BEFORE INSERT ON jinxed.plan_reviews
  FOR EACH ROW EXECUTE FUNCTION jinxed.plan_reviews_bind();

CREATE FUNCTION jinxed.orchestration_questions_guard() RETURNS trigger
  LANGUAGE plpgsql SET search_path = jinxed, pg_temp AS $$
  BEGIN
    IF NEW.version <> OLD.version + 1 OR NEW.id <> OLD.id OR NEW.organization_id <> OLD.organization_id
       OR NEW.project_id <> OLD.project_id OR NEW.plan_id <> OLD.plan_id OR NEW.request_task_id <> OLD.request_task_id
       OR NEW.key <> OLD.key OR NEW.text <> OLD.text OR NEW.created_at <> OLD.created_at THEN
      RAISE EXCEPTION 'immutable question column changed' USING ERRCODE = 'JX409';
    END IF;
    IF OLD.status <> 'OPEN' THEN
      RAISE EXCEPTION 'question is closed' USING ERRCODE = 'JX409';
    END IF;
    IF NEW.status = 'ANSWERED' THEN
      IF NOT jinxed.caller_is_human() OR NEW.answered_by IS DISTINCT FROM jinxed.current_principal_id() THEN
        RAISE EXCEPTION 'questions are answered by a human task writer' USING ERRCODE = '42501';
      END IF;
    ELSIF NEW.status = 'CANCELLED' THEN
      IF NOT jinxed.caller_is_system() OR NEW.answer IS NOT NULL THEN
        RAISE EXCEPTION 'questions are cancelled by the orchestration service' USING ERRCODE = '42501';
      END IF;
    ELSE
      RAISE EXCEPTION 'invalid question transition' USING ERRCODE = 'JX409';
    END IF;
    RETURN NEW;
  END $$;
CREATE TRIGGER orchestration_questions_guard BEFORE UPDATE ON jinxed.orchestration_questions
  FOR EACH ROW EXECUTE FUNCTION jinxed.orchestration_questions_guard();

-- ---------------------------------------------------------------------------------------------------------------
-- Events (SSE feed) from the row changes (definer; payloads carry ids/status only, never plan or question text)
CREATE FUNCTION jinxed.orchestration_feed_event(p_org uuid, p_project uuid, p_type text, p_aggregate uuid,
                                                p_version int, p_payload jsonb) RETURNS void
  LANGUAGE plpgsql VOLATILE SET search_path = jinxed, pg_temp AS $$
  DECLARE corr text := current_setting('jinxed.correlation_id', true);
  BEGIN
    IF corr IS NULL OR corr !~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' THEN
      corr := gen_random_uuid()::text;
    END IF;
    INSERT INTO jinxed.project_events (organization_id, project_id, type, actor_id, aggregate_id, aggregate_version,
                                       correlation_id, payload)
    VALUES (p_org, p_project, p_type, jinxed.current_principal_id(), p_aggregate, p_version, corr, p_payload);
  END $$;

CREATE FUNCTION jinxed.orchestration_plans_history() RETURNS trigger
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = jinxed, pg_temp AS $$
  BEGIN
    PERFORM jinxed.orchestration_feed_event(NEW.organization_id, NEW.project_id,
      'orchestration.plan_' || lower(NEW.status), NEW.id, NEW.version,
      jsonb_build_object('planId', NEW.id, 'requestTaskId', NEW.request_task_id, 'round', NEW.round,
                         'status', NEW.status, 'kind', NEW.kind, 'planHash', NEW.plan_hash,
                         'reasonCodes', to_jsonb(NEW.reason_codes)));
    RETURN NULL;
  END $$;
CREATE TRIGGER orchestration_plans_history AFTER INSERT OR UPDATE ON jinxed.orchestration_plans
  FOR EACH ROW EXECUTE FUNCTION jinxed.orchestration_plans_history();

CREATE FUNCTION jinxed.plan_reviews_history() RETURNS trigger
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = jinxed, pg_temp AS $$
  BEGIN
    PERFORM jinxed.orchestration_feed_event(NEW.organization_id, NEW.project_id, 'orchestration.co_reviewed',
      NEW.plan_id, 0, jsonb_build_object('planId', NEW.plan_id, 'decision', NEW.decision,
                                         'reasonCodes', to_jsonb(NEW.reason_codes)));
    RETURN NULL;
  END $$;
CREATE TRIGGER plan_reviews_history AFTER INSERT ON jinxed.plan_reviews
  FOR EACH ROW EXECUTE FUNCTION jinxed.plan_reviews_history();

CREATE FUNCTION jinxed.orchestration_questions_history() RETURNS trigger
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = jinxed, pg_temp AS $$
  BEGIN
    PERFORM jinxed.orchestration_feed_event(NEW.organization_id, NEW.project_id,
      CASE WHEN TG_OP = 'INSERT' THEN 'orchestration.question_asked'
           WHEN NEW.status = 'ANSWERED' THEN 'orchestration.question_answered'
           ELSE 'orchestration.question_cancelled' END,
      NEW.id, NEW.version,
      jsonb_build_object('questionId', NEW.id, 'planId', NEW.plan_id, 'requestTaskId', NEW.request_task_id,
                         'key', NEW.key, 'status', NEW.status));
    RETURN NULL;
  END $$;
CREATE TRIGGER orchestration_questions_history AFTER INSERT OR UPDATE ON jinxed.orchestration_questions
  FOR EACH ROW EXECUTE FUNCTION jinxed.orchestration_questions_history();

CREATE FUNCTION jinxed.agent_sessions_history() RETURNS trigger
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = jinxed, pg_temp AS $$
  BEGIN
    PERFORM jinxed.orchestration_feed_event(NEW.organization_id, NEW.project_id, 'session.started', NEW.id, 1,
      jsonb_build_object('sessionId', NEW.id, 'instanceId', NEW.instance_id, 'taskId', NEW.task_id,
                         'zone', NEW.zone));
    RETURN NULL;
  END $$;
CREATE TRIGGER agent_sessions_history AFTER INSERT ON jinxed.agent_sessions
  FOR EACH ROW EXECUTE FUNCTION jinxed.agent_sessions_history();

-- The runtime role can no longer forge orchestration/session feed events (engine types stay excluded as in 0012).
DROP POLICY project_events_insert ON jinxed.project_events;
CREATE POLICY project_events_insert ON jinxed.project_events FOR INSERT TO jinxed_app
  WITH CHECK (jinxed.project_in_scope(organization_id, project_id) AND actor_id = jinxed.current_principal_id()
              AND type NOT IN ('task.state_changed', 'delegation.created', 'message.delivery_changed',
                               'budget.exceeded', 'session.started')
              AND type NOT LIKE 'orchestration.plan\_%' AND type NOT LIKE 'orchestration.question\_%'
              AND type <> 'orchestration.co_reviewed');

-- ---------------------------------------------------------------------------------------------------------------
-- Definer entry points

-- Ensures the ACTIVE Primary and Co instances for the CURRENT valid profile revision (retiring instances of older
-- revisions). Everything is derived from the stored profile and assignments; the caller supplies nothing else.
CREATE FUNCTION jinxed.orchestration_instances_ensure(p_org uuid, p_project uuid)
  RETURNS TABLE (o_role text, o_instance_id uuid, o_principal_id uuid, o_profile_revision int)
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = jinxed, pg_temp AS $$
  DECLARE prof record; r text; b jsonb; asg record; def record; def_id uuid; asg_mode text; cur record; iid uuid;
          pid uuid; independent boolean; n int;
  BEGIN
    IF NOT jinxed.project_in_scope(p_org, p_project) THEN
      RAISE EXCEPTION 'not found' USING ERRCODE = 'JX404';
    END IF;
    IF NOT (jinxed.caller_is_system() OR (jinxed.caller_is_human() AND jinxed.caller_is_task_writer(p_org, p_project))) THEN
      RAISE EXCEPTION 'orchestration instances require the system principal or a task writer' USING ERRCODE = '42501';
    END IF;
    PERFORM pg_advisory_xact_lock(hashtextextended('orchestration-instances:' || p_project::text, 0));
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
      SELECT i.id, i.principal_id, i.profile_revision INTO cur FROM jinxed.agent_instances i
        WHERE i.organization_id = p_org AND i.project_id = p_project AND i.role = r AND i.status = 'ACTIVE'
        FOR UPDATE;
      IF FOUND AND cur.profile_revision = prof.revision THEN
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
        IF def.model_family <> b ->> 'modelFamily' THEN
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

-- Org-wide usage of agent definitions for dynamic allocation quotas (counts/flags only, no project identities).
CREATE FUNCTION jinxed.agent_definition_usage(p_org uuid, p_project uuid)
  RETURNS TABLE (o_definition_id uuid, o_active_instances int, o_bound_elsewhere boolean,
                 o_dedicated_elsewhere boolean)
  LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = jinxed, pg_temp AS $$
  BEGIN
    IF NOT jinxed.caller_is_system() OR NOT jinxed.project_in_scope(p_org, p_project) THEN
      RAISE EXCEPTION 'system principal required' USING ERRCODE = '42501';
    END IF;
    RETURN QUERY
      SELECT d.id, (SELECT count(*)::int FROM jinxed.agent_instances i WHERE i.agent_definition_id = d.id
                      AND i.status = 'ACTIVE'),
             EXISTS (SELECT 1 FROM jinxed.agent_instances i WHERE i.agent_definition_id = d.id AND i.status = 'ACTIVE'
                       AND (i.organization_id, i.project_id) <> (p_org, p_project)),
             EXISTS (SELECT 1 FROM jinxed.agent_instances i WHERE i.agent_definition_id = d.id AND i.status = 'ACTIVE'
                       AND i.assignment_mode = 'DEDICATED' AND (i.organization_id, i.project_id) <> (p_org, p_project))
      FROM jinxed.agent_definitions d WHERE d.organization_id = p_org AND d.status = 'ACTIVE';
  END $$;

-- Instance for a routed plan step (system only). Re-checks the instance quota and DEDICATED exclusivity in the DB.
CREATE FUNCTION jinxed.agent_instance_allocate(p_org uuid, p_project uuid, p_role text, p_definition uuid,
                                               p_mode text, p_profile_revision int) RETURNS uuid
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = jinxed, pg_temp AS $$
  DECLARE def record; iid uuid; pid uuid; n int;
  BEGIN
    IF NOT jinxed.caller_is_system() OR NOT jinxed.project_in_scope(p_org, p_project) THEN
      RAISE EXCEPTION 'system principal required' USING ERRCODE = '42501';
    END IF;
    IF p_role IN ('primary_orchestrator', 'co_orchestrator') OR p_mode NOT IN ('SHARED_TEMPLATE', 'DEDICATED', 'DYNAMIC') THEN
      RAISE EXCEPTION 'invalid allocation' USING ERRCODE = '22023';
    END IF;
    PERFORM pg_advisory_xact_lock(hashtextextended('agent-definition:' || p_definition::text, 0));
    SELECT i.id INTO iid FROM jinxed.agent_instances i
      WHERE i.organization_id = p_org AND i.project_id = p_project AND i.role = p_role
        AND i.agent_definition_id = p_definition AND i.status = 'ACTIVE';
    IF FOUND THEN RETURN iid; END IF;
    SELECT d.id, d.harness, d.model_family, d.max_instances INTO def FROM jinxed.agent_definitions d
      WHERE d.organization_id = p_org AND d.id = p_definition AND d.status = 'ACTIVE';
    IF NOT FOUND THEN
      RAISE EXCEPTION 'agent definition unavailable' USING ERRCODE = 'JX409';
    END IF;
    SELECT count(*) INTO n FROM jinxed.agent_instances i WHERE i.agent_definition_id = def.id AND i.status = 'ACTIVE';
    IF n >= def.max_instances THEN
      RAISE EXCEPTION 'agent definition instance quota exhausted' USING ERRCODE = 'JX409';
    END IF;
    -- DEDICATED = exclusive to one project: neither side may share it (any mode).
    IF EXISTS (
         SELECT 1 FROM jinxed.agent_instances i WHERE i.agent_definition_id = def.id AND i.status = 'ACTIVE'
           AND (i.organization_id, i.project_id) <> (p_org, p_project)
           AND (p_mode = 'DEDICATED' OR i.assignment_mode = 'DEDICATED')) THEN
      RAISE EXCEPTION 'dedicated agent definition is bound to another project' USING ERRCODE = 'JX409';
    END IF;
    iid := gen_random_uuid();
    pid := gen_random_uuid();
    INSERT INTO jinxed.users (id, external_subject, issuer, display_name, kind)
      VALUES (pid, 'instance:' || iid::text, 'jinxed:agent-instance', p_role || ' instance', 'agent');
    INSERT INTO jinxed.agent_instances (id, organization_id, project_id, role, assignment_mode, agent_definition_id,
                                        principal_id, harness, model_family, profile_revision)
      VALUES (iid, p_org, p_project, p_role, p_mode, def.id, pid, def.harness, def.model_family, p_profile_revision);
    RETURN iid;
  END $$;

-- Opens the session (with its own context namespace) of an orchestration task's instance. Idempotent.
CREATE FUNCTION jinxed.agent_session_open(p_org uuid, p_project uuid, p_task uuid) RETURNS uuid
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = jinxed, pg_temp AS $$
  DECLARE t record; sid uuid; cid uuid;
  BEGIN
    IF NOT jinxed.project_in_scope(p_org, p_project) THEN
      RAISE EXCEPTION 'not found' USING ERRCODE = 'JX404';
    END IF;
    IF NOT (jinxed.caller_is_system() OR (jinxed.caller_is_human() AND jinxed.caller_is_task_writer(p_org, p_project))) THEN
      RAISE EXCEPTION 'sessions are opened by the system principal or a task writer' USING ERRCODE = '42501';
    END IF;
    SELECT x.id INTO sid FROM jinxed.agent_sessions x
      WHERE x.organization_id = p_org AND x.project_id = p_project AND x.task_id = p_task;
    IF FOUND THEN RETURN sid; END IF;
    SELECT tk.agent_instance_id, tk.zone, tk.orchestration_role, tk.created_by INTO t FROM jinxed.tasks tk
      WHERE tk.organization_id = p_org AND tk.project_id = p_project AND tk.id = p_task;
    IF NOT FOUND OR t.agent_instance_id IS NULL OR t.orchestration_role IS NULL THEN
      RAISE EXCEPTION 'not an orchestration task' USING ERRCODE = 'JX409';
    END IF;
    IF NOT jinxed.caller_is_system() AND t.created_by <> jinxed.current_principal_id() THEN
      RAISE EXCEPTION 'sessions are opened by the system principal or the task creator' USING ERRCODE = '42501';
    END IF;
    sid := gen_random_uuid();
    cid := gen_random_uuid();
    INSERT INTO jinxed.contexts (id, organization_id, project_id, agent_instance_id, session_id, zone, name, created_by,
                                 task_id)
      VALUES (cid, p_org, p_project, 'instance:' || t.agent_instance_id::text, sid, t.zone, 'orchestration',
              jinxed.current_principal_id(), p_task);
    INSERT INTO jinxed.agent_sessions (id, organization_id, project_id, instance_id, task_id, context_id, zone,
                                       created_by)
      VALUES (sid, p_org, p_project, t.agent_instance_id, p_task, cid, t.zone, jinxed.current_principal_id());
    RETURN sid;
  END $$;

-- Human decision on an ESCALATED plan (project owner/admin; the Co never escalates a VETO into an approval path).
CREATE FUNCTION jinxed.orchestration_plan_decide(p_org uuid, p_project uuid, p_plan uuid, p_approve boolean,
                                                 p_expected_version int) RETURNS int
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = jinxed, pg_temp AS $$
  DECLARE p record; v int;
  BEGIN
    IF NOT jinxed.project_in_scope(p_org, p_project) THEN
      RAISE EXCEPTION 'not found' USING ERRCODE = 'JX404';
    END IF;
    IF NOT jinxed.caller_is_human() OR NOT (jinxed.caller_project_roles(p_org, p_project)
                                            && ARRAY['project_owner', 'project_admin']) THEN
      RAISE EXCEPTION 'escalated plans are decided by a human project owner/admin' USING ERRCODE = '42501';
    END IF;
    SELECT pl.status, pl.version INTO p FROM jinxed.orchestration_plans pl
      WHERE pl.organization_id = p_org AND pl.project_id = p_project AND pl.id = p_plan FOR UPDATE;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'not found' USING ERRCODE = 'JX404';
    END IF;
    IF p.version <> p_expected_version THEN
      RAISE EXCEPTION 'stale plan version' USING ERRCODE = 'JX409';
    END IF;
    IF p.status <> 'ESCALATED' THEN
      RAISE EXCEPTION 'only escalated plans can be decided' USING ERRCODE = 'JX409';
    END IF;
    UPDATE jinxed.orchestration_plans
      SET status = CASE WHEN p_approve THEN 'APPROVED' ELSE 'VETOED' END, decided_by = jinxed.current_principal_id(),
          decided_at = now(), version = version + 1,
          reason_codes = reason_codes || ARRAY[CASE WHEN p_approve THEN 'HUMAN_APPROVED' ELSE 'HUMAN_REJECTED' END]
      WHERE organization_id = p_org AND project_id = p_project AND id = p_plan
      RETURNING version INTO v;
    RETURN v;
  END $$;

-- Global Supervisor (REQ-020): per-project orchestration METADATA only (counts, lifecycle, kill switch) — never
-- names, goals, plans, questions or results. System principal only.
CREATE FUNCTION jinxed.supervisor_project_overview()
  RETURNS TABLE (o_organization_id uuid, o_project_id uuid, o_lifecycle text, o_kill_switch boolean,
                 o_open_requests int, o_plans_under_review int, o_plans_escalated int, o_plans_needs_input int,
                 o_active_instances int)
  LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = jinxed, pg_temp AS $$
  BEGIN
    IF NOT jinxed.caller_is_system() THEN
      RAISE EXCEPTION 'system principal required' USING ERRCODE = 'JX403';
    END IF;
    RETURN QUERY
      SELECT p.organization_id, p.id, p.lifecycle,
             COALESCE(jinxed.kill_switch_engaged_internal(p.organization_id, p.id), true),
             (SELECT count(*)::int FROM jinxed.tasks t WHERE t.organization_id = p.organization_id
                AND t.project_id = p.id AND t.orchestration_role = 'primary_orchestrator'
                AND t.state NOT IN ('COMPLETED', 'CANCELLED', 'FAILED', 'TIMED_OUT')),
             (SELECT count(*)::int FROM jinxed.orchestration_plans x WHERE x.organization_id = p.organization_id
                AND x.project_id = p.id AND x.status = 'UNDER_REVIEW'),
             (SELECT count(*)::int FROM jinxed.orchestration_plans x WHERE x.organization_id = p.organization_id
                AND x.project_id = p.id AND x.status = 'ESCALATED'),
             (SELECT count(*)::int FROM jinxed.orchestration_plans x WHERE x.organization_id = p.organization_id
                AND x.project_id = p.id AND x.status = 'NEEDS_INPUT'),
             (SELECT count(*)::int FROM jinxed.agent_instances i WHERE i.organization_id = p.organization_id
                AND i.project_id = p.id AND i.status = 'ACTIVE')
      FROM jinxed.projects p
      WHERE p.lifecycle NOT IN ('DELETING', 'DELETED')
      ORDER BY p.organization_id, p.id;
  END $$;

-- Projects with orchestration work (a request task waiting for plan validation / Co review / decision / answers):
-- ids only, ACTIVE projects without an engaged kill switch. System principal only.
CREATE FUNCTION jinxed.orchestration_due_projects(p_limit int)
  RETURNS TABLE (o_organization_id uuid, o_project_id uuid)
  LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = jinxed, pg_temp AS $$
  BEGIN
    IF NOT jinxed.caller_is_system() THEN
      RAISE EXCEPTION 'system principal required' USING ERRCODE = 'JX403';
    END IF;
    RETURN QUERY
      SELECT DISTINCT t.organization_id, t.project_id FROM jinxed.tasks t JOIN jinxed.projects p
          ON p.organization_id = t.organization_id AND p.id = t.project_id
        WHERE t.orchestration_role = 'primary_orchestrator' AND t.state = 'VERIFYING' AND p.lifecycle = 'ACTIVE'
          AND NOT COALESCE(jinxed.kill_switch_engaged_internal(t.organization_id, t.project_id), true)
        ORDER BY 1, 2
        LIMIT GREATEST(1, LEAST(p_limit, 1000));
  END $$;

RESET ROLE;

-- ---------------------------------------------------------------------------------------------------------------
-- Definer rights (narrow; every function re-checks its caller)
GRANT SELECT ON jinxed.orchestration_profiles, jinxed.agent_assignments, jinxed.agent_definitions,
  jinxed.orchestration_plans, jinxed.agent_sessions TO jinxed_definer;
GRANT SELECT, INSERT, UPDATE (status, retired_at, version) ON jinxed.agent_instances TO jinxed_definer;
GRANT INSERT ON jinxed.agent_sessions TO jinxed_definer;
GRANT UPDATE (status, decided_by, decided_at, version, reason_codes, updated_at) ON jinxed.orchestration_plans
  TO jinxed_definer;
CREATE POLICY orchestration_profiles_definer_read ON jinxed.orchestration_profiles FOR SELECT TO jinxed_definer
  USING (jinxed.project_in_scope(organization_id, project_id));
CREATE POLICY agent_assignments_definer_read ON jinxed.agent_assignments FOR SELECT TO jinxed_definer
  USING (jinxed.project_in_scope(organization_id, project_id));
CREATE POLICY agent_definitions_definer_read ON jinxed.agent_definitions FOR SELECT TO jinxed_definer
  USING (organization_id = jinxed.current_org_id());
-- Instance quotas / DEDICATED exclusivity are org-wide: the definer functions read all instances (counts only).
CREATE POLICY agent_instances_definer ON jinxed.agent_instances FOR ALL TO jinxed_definer
  USING (true) WITH CHECK (jinxed.project_in_scope(organization_id, project_id));
CREATE POLICY agent_sessions_definer_read ON jinxed.agent_sessions FOR SELECT TO jinxed_definer
  USING (jinxed.project_in_scope(organization_id, project_id));
CREATE POLICY agent_sessions_definer_insert ON jinxed.agent_sessions FOR INSERT TO jinxed_definer
  WITH CHECK (jinxed.project_in_scope(organization_id, project_id) AND created_by = jinxed.current_principal_id());
CREATE POLICY orchestration_plans_definer ON jinxed.orchestration_plans FOR SELECT TO jinxed_definer
  USING (jinxed.project_in_scope(organization_id, project_id) OR jinxed.caller_is_system());
CREATE POLICY orchestration_plans_definer_update ON jinxed.orchestration_plans FOR UPDATE TO jinxed_definer
  USING (jinxed.project_in_scope(organization_id, project_id))
  WITH CHECK (jinxed.project_in_scope(organization_id, project_id));
CREATE POLICY users_definer_instance_insert ON jinxed.users FOR INSERT TO jinxed_definer
  WITH CHECK (kind = 'agent' AND issuer = 'jinxed:agent-instance' AND external_subject ~ '^instance:[0-9a-f-]{36}$');
CREATE POLICY contexts_definer_session_insert ON jinxed.contexts FOR INSERT TO jinxed_definer
  WITH CHECK (jinxed.project_in_scope(organization_id, project_id) AND created_by = jinxed.current_principal_id()
              AND agent_instance_id ~ '^instance:[0-9a-f-]{36}$' AND task_id IS NOT NULL AND attempt_id IS NULL);
-- Supervisor overview (system only): project rows across orgs.
GRANT SELECT ON jinxed.projects TO jinxed_definer;
CREATE POLICY projects_definer_supervisor ON jinxed.projects FOR SELECT TO jinxed_definer
  USING (jinxed.caller_is_system());
CREATE POLICY agent_instances_supervisor_read ON jinxed.agent_instances FOR SELECT TO jinxed_definer
  USING (jinxed.caller_is_system());

ALTER FUNCTION jinxed.orchestration_plans_history() OWNER TO jinxed_definer;
ALTER FUNCTION jinxed.plan_reviews_history() OWNER TO jinxed_definer;
ALTER FUNCTION jinxed.orchestration_questions_history() OWNER TO jinxed_definer;
ALTER FUNCTION jinxed.agent_sessions_history() OWNER TO jinxed_definer;
ALTER FUNCTION jinxed.orchestration_instances_ensure(uuid, uuid) OWNER TO jinxed_definer;
ALTER FUNCTION jinxed.agent_definition_usage(uuid, uuid) OWNER TO jinxed_definer;
ALTER FUNCTION jinxed.agent_instance_allocate(uuid, uuid, text, uuid, text, int) OWNER TO jinxed_definer;
ALTER FUNCTION jinxed.agent_session_open(uuid, uuid, uuid) OWNER TO jinxed_definer;
ALTER FUNCTION jinxed.orchestration_plan_decide(uuid, uuid, uuid, boolean, int) OWNER TO jinxed_definer;
ALTER FUNCTION jinxed.supervisor_project_overview() OWNER TO jinxed_definer;
ALTER FUNCTION jinxed.orchestration_due_projects(int) OWNER TO jinxed_definer;

REVOKE EXECUTE ON FUNCTION jinxed.tasks_orchestration_guard(), jinxed.orchestration_plans_guard(),
  jinxed.plan_reviews_bind(), jinxed.orchestration_questions_guard(),
  jinxed.orchestration_feed_event(uuid, uuid, text, uuid, int, jsonb), jinxed.orchestration_plans_history(),
  jinxed.plan_reviews_history(), jinxed.orchestration_questions_history(), jinxed.agent_sessions_history(),
  jinxed.orchestration_instances_ensure(uuid, uuid), jinxed.agent_definition_usage(uuid, uuid),
  jinxed.agent_instance_allocate(uuid, uuid, text, uuid, text, int), jinxed.agent_session_open(uuid, uuid, uuid),
  jinxed.orchestration_plan_decide(uuid, uuid, uuid, boolean, int), jinxed.supervisor_project_overview(),
  jinxed.orchestration_due_projects(int) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION jinxed.orchestration_feed_event(uuid, uuid, text, uuid, int, jsonb),
  jinxed.kill_switch_engaged_internal(uuid, uuid) TO jinxed_definer;
GRANT EXECUTE ON FUNCTION jinxed.orchestration_instances_ensure(uuid, uuid), jinxed.agent_definition_usage(uuid, uuid),
  jinxed.agent_instance_allocate(uuid, uuid, text, uuid, text, int), jinxed.agent_session_open(uuid, uuid, uuid),
  jinxed.orchestration_plan_decide(uuid, uuid, uuid, boolean, int), jinxed.supervisor_project_overview(),
  jinxed.orchestration_due_projects(int) TO jinxed_app;

-- Runtime grants
GRANT SELECT, INSERT ON jinxed.agent_definitions, jinxed.orchestration_plans, jinxed.plan_reviews,
  jinxed.orchestration_questions TO jinxed_app;
GRANT SELECT ON jinxed.agent_instances, jinxed.agent_sessions TO jinxed_app;
GRANT UPDATE (status, reason_codes, version, updated_at) ON jinxed.orchestration_plans TO jinxed_app;
GRANT UPDATE (status, answer, answered_by, answered_at, version) ON jinxed.orchestration_questions TO jinxed_app;
