-- 0011 (WP-04): durable task engine, budgets, leases/fencing, transactional outbox/inbox, agent messages.
-- Spec refs: §7.1, §7.2, §13, §14 ("child budget <= Parent-Reservation", "task dependency same project",
-- "stale version/fencing rejection"), §15 (events, outbox); ADR-0003, ADR-0004, ADR-0019.
--
-- * PostgreSQL stays canonical (ADR-0004). Every published fact is written to jinxed.outbox in the SAME transaction
--   as the state change; the scheduler relays it to NATS JetStream (Nats-Msg-Id = outbox.id).
-- * Task state changes are only possible along jinxed.task_state_transitions (trigger, defence in depth behind
--   @jinxed/domain TASK_TRANSITIONS) with version = version + 1 (optimistic lock); terminal tasks are immutable.
-- * Budget accounting is DB-owned: the runtime role cannot write reserved/consumed counters. A SECURITY DEFINER
--   trigger on budget_reservations applies the deltas with a guarded UPDATE under the budget row lock; the CHECK
--   constraints make overspend impossible even under concurrency (hard stop, fail closed).
-- * Leases: one ACTIVE attempt per task; the fencing token is tasks.lease_epoch (monotonic, bumped on every
--   acquire/cancel/expiry). A holder whose token differs from the current epoch is stale.
-- * The scheduler is the system principal (users.kind = 'service', fixed id). It works per project scope; the only
--   cross-project read is jinxed.scheduler_due_projects() (SECURITY DEFINER, system principal only, ids only).

GRANT CREATE ON SCHEMA jinxed TO jinxed_definer;
SET ROLE jinxed_owner;
SET search_path = jinxed;

CREATE FUNCTION jinxed.system_principal_id() RETURNS uuid
  LANGUAGE sql IMMUTABLE AS $$ SELECT '00000000-0000-4000-8000-00000000f001'::uuid $$;
CREATE FUNCTION jinxed.caller_is_system() RETURNS boolean
  LANGUAGE sql STABLE SET search_path = jinxed, pg_temp AS $$
    SELECT COALESCE(jinxed.current_principal_id() = jinxed.system_principal_id(), false)
  $$;
-- A non-human worker principal (agent/service) that EXISTS; unknown principals are never workers (fail closed).
CREATE FUNCTION jinxed.caller_is_worker() RETURNS boolean
  LANGUAGE sql STABLE SET search_path = jinxed, pg_temp AS $$
    SELECT COALESCE((SELECT u.kind IN ('agent', 'service') FROM jinxed.users u
                     WHERE u.id = jinxed.current_principal_id()), false)
  $$;

-- ---------------------------------------------------------------------------------------------------------------
-- Allowed task transitions (mirror of @jinxed/domain TASK_TRANSITIONS; a unit test keeps both identical).
CREATE TABLE jinxed.task_state_transitions (
  from_state text NOT NULL,
  to_state text NOT NULL,
  PRIMARY KEY (from_state, to_state)
);
INSERT INTO jinxed.task_state_transitions (from_state, to_state) VALUES
  ('DRAFT', 'READY'), ('DRAFT', 'CANCELLED'),
  ('READY', 'QUEUED'), ('READY', 'BLOCKED'), ('READY', 'TIMED_OUT'), ('READY', 'CANCELLED'),
  ('QUEUED', 'ASSIGNED'), ('QUEUED', 'BLOCKED'), ('QUEUED', 'TIMED_OUT'), ('QUEUED', 'FAILED'),
  ('QUEUED', 'CANCELLED'),
  ('ASSIGNED', 'RUNNING'), ('ASSIGNED', 'RECOVERING'), ('ASSIGNED', 'TIMED_OUT'), ('ASSIGNED', 'FAILED'),
  ('ASSIGNED', 'CANCELLED'),
  ('RUNNING', 'VERIFYING'), ('RUNNING', 'WAITING'), ('RUNNING', 'RECOVERING'), ('RUNNING', 'BLOCKED'),
  ('RUNNING', 'TIMED_OUT'), ('RUNNING', 'FAILED'), ('RUNNING', 'CANCELLED'),
  ('WAITING', 'QUEUED'), ('WAITING', 'TIMED_OUT'), ('WAITING', 'FAILED'), ('WAITING', 'CANCELLED'),
  ('RECOVERING', 'QUEUED'), ('RECOVERING', 'TIMED_OUT'), ('RECOVERING', 'FAILED'), ('RECOVERING', 'CANCELLED'),
  ('VERIFYING', 'ACCEPTED'), ('VERIFYING', 'CHANGES_REQUESTED'), ('VERIFYING', 'BLOCKED'),
  ('VERIFYING', 'TIMED_OUT'), ('VERIFYING', 'FAILED'), ('VERIFYING', 'CANCELLED'),
  ('CHANGES_REQUESTED', 'READY'), ('CHANGES_REQUESTED', 'FAILED'), ('CHANGES_REQUESTED', 'CANCELLED'),
  ('ACCEPTED', 'COMPLETED'), ('ACCEPTED', 'APPROVAL_REQUIRED'), ('ACCEPTED', 'BLOCKED'),
  ('ACCEPTED', 'CANCELLED'),
  ('APPROVAL_REQUIRED', 'COMPLETED'), ('APPROVAL_REQUIRED', 'BLOCKED'), ('APPROVAL_REQUIRED', 'FAILED'),
  ('APPROVAL_REQUIRED', 'CANCELLED'),
  ('BLOCKED', 'READY'), ('BLOCKED', 'FAILED'), ('BLOCKED', 'CANCELLED'),
  ('TIMED_OUT', 'READY'), ('TIMED_OUT', 'CANCELLED'),
  ('FAILED', 'READY'), ('FAILED', 'CANCELLED');
ALTER TABLE jinxed.task_state_transitions ENABLE ROW LEVEL SECURITY;
ALTER TABLE jinxed.task_state_transitions FORCE ROW LEVEL SECURITY;
CREATE POLICY task_state_transitions_read ON jinxed.task_state_transitions FOR SELECT TO jinxed_app USING (true);

-- ---------------------------------------------------------------------------------------------------------------
-- Budgets: one root budget per project (limits set explicitly by owner/admin, §7.2) and one child budget per task,
-- funded by a CHILD_BUDGET reservation on the parent (child limit = parent reservation).
CREATE TABLE jinxed.budgets (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL,
  project_id uuid NOT NULL,
  parent_budget_id uuid,
  limit_tokens bigint NOT NULL CHECK (limit_tokens >= 0),
  limit_cost_micros bigint NOT NULL CHECK (limit_cost_micros >= 0),
  reserved_tokens bigint NOT NULL DEFAULT 0 CHECK (reserved_tokens >= 0),
  reserved_cost_micros bigint NOT NULL DEFAULT 0 CHECK (reserved_cost_micros >= 0),
  consumed_tokens bigint NOT NULL DEFAULT 0 CHECK (consumed_tokens >= 0),
  consumed_cost_micros bigint NOT NULL DEFAULT 0 CHECK (consumed_cost_micros >= 0),
  status text NOT NULL DEFAULT 'OPEN' CHECK (status IN ('OPEN', 'EXHAUSTED', 'CLOSED')),
  max_delegation_depth int NOT NULL DEFAULT 3 CHECK (max_delegation_depth BETWEEN 0 AND 10),
  max_subtasks int NOT NULL DEFAULT 5 CHECK (max_subtasks BETWEEN 0 AND 100),
  max_parallel int NOT NULL DEFAULT 4 CHECK (max_parallel BETWEEN 1 AND 64),
  max_retries int NOT NULL DEFAULT 2 CHECK (max_retries BETWEEN 0 AND 10),
  max_runtime_seconds int NOT NULL DEFAULT 1800 CHECK (max_runtime_seconds BETWEEN 1 AND 86400),
  version int NOT NULL DEFAULT 1,
  created_by uuid NOT NULL REFERENCES jinxed.users(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  -- HARD LIMIT: holds for every committed row version, whatever the concurrency.
  CONSTRAINT budgets_tokens_within_limit CHECK (reserved_tokens + consumed_tokens <= limit_tokens),
  CONSTRAINT budgets_cost_within_limit CHECK (reserved_cost_micros + consumed_cost_micros <= limit_cost_micros),
  UNIQUE (organization_id, project_id, id),
  FOREIGN KEY (organization_id, project_id) REFERENCES jinxed.projects(organization_id, id),
  FOREIGN KEY (organization_id, project_id, parent_budget_id) REFERENCES jinxed.budgets(organization_id, project_id, id)
);
CREATE UNIQUE INDEX budgets_one_root_per_project ON jinxed.budgets (organization_id, project_id)
  WHERE parent_budget_id IS NULL;
ALTER TABLE jinxed.budgets ENABLE ROW LEVEL SECURITY;
ALTER TABLE jinxed.budgets FORCE ROW LEVEL SECURITY;
CREATE POLICY budgets_read ON jinxed.budgets FOR SELECT TO jinxed_app
  USING (jinxed.project_in_scope(organization_id, project_id));
-- Root budgets: human project owner/admin only. Child budgets: created by the task engine for tasks of the scope;
-- a child must be funded by a matching CHILD_BUDGET reservation (trigger budgets_child_guard).
CREATE POLICY budgets_insert ON jinxed.budgets FOR INSERT TO jinxed_app
  WITH CHECK (jinxed.project_in_scope(organization_id, project_id) AND created_by = jinxed.current_principal_id()
              AND reserved_tokens = 0 AND reserved_cost_micros = 0 AND consumed_tokens = 0
              AND consumed_cost_micros = 0 AND status = 'OPEN' AND version = 1
              AND ((parent_budget_id IS NULL AND jinxed.caller_is_human()
                    AND jinxed.caller_project_roles(organization_id, project_id) && ARRAY['project_owner','project_admin'])
                OR (parent_budget_id IS NOT NULL
                    AND (jinxed.caller_is_system()
                         OR jinxed.caller_project_roles(organization_id, project_id)
                            && ARRAY['project_owner','project_admin','operator','contributor']))));
CREATE POLICY budgets_update ON jinxed.budgets FOR UPDATE TO jinxed_app
  USING (jinxed.project_in_scope(organization_id, project_id))
  WITH CHECK (jinxed.project_in_scope(organization_id, project_id));

CREATE TABLE jinxed.budget_reservations (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL,
  project_id uuid NOT NULL,
  budget_id uuid NOT NULL,
  kind text NOT NULL CHECK (kind IN ('CHILD_BUDGET', 'USAGE')),
  child_budget_id uuid UNIQUE,
  task_id uuid,
  attempt_id uuid,
  tokens bigint NOT NULL CHECK (tokens >= 0),
  cost_micros bigint NOT NULL CHECK (cost_micros >= 0),
  status text NOT NULL DEFAULT 'RESERVED' CHECK (status IN ('RESERVED', 'COMMITTED', 'RELEASED')),
  actual_tokens bigint CHECK (actual_tokens >= 0),
  actual_cost_micros bigint CHECK (actual_cost_micros >= 0),
  usage_known boolean,
  idempotency_key text CHECK (idempotency_key ~ '^[A-Za-z0-9._:-]{8,200}$'),
  version int NOT NULL DEFAULT 1,
  created_by uuid NOT NULL REFERENCES jinxed.users(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  settled_at timestamptz,
  CHECK ((kind = 'CHILD_BUDGET') = (child_budget_id IS NOT NULL)),
  CHECK ((status = 'COMMITTED') = (actual_tokens IS NOT NULL AND actual_cost_micros IS NOT NULL
                                    AND usage_known IS NOT NULL)),
  UNIQUE (organization_id, project_id, id),
  UNIQUE (organization_id, project_id, budget_id, idempotency_key),
  FOREIGN KEY (organization_id, project_id, budget_id) REFERENCES jinxed.budgets(organization_id, project_id, id),
  FOREIGN KEY (organization_id, project_id, child_budget_id)
    REFERENCES jinxed.budgets(organization_id, project_id, id) DEFERRABLE INITIALLY DEFERRED
);
CREATE INDEX budget_reservations_budget_idx ON jinxed.budget_reservations (organization_id, project_id, budget_id, status);
ALTER TABLE jinxed.budget_reservations ENABLE ROW LEVEL SECURITY;
ALTER TABLE jinxed.budget_reservations FORCE ROW LEVEL SECURITY;
CREATE POLICY budget_reservations_read ON jinxed.budget_reservations FOR SELECT TO jinxed_app
  USING (jinxed.project_in_scope(organization_id, project_id));
CREATE POLICY budget_reservations_insert ON jinxed.budget_reservations FOR INSERT TO jinxed_app
  WITH CHECK (jinxed.project_in_scope(organization_id, project_id) AND created_by = jinxed.current_principal_id()
              AND status = 'RESERVED' AND actual_tokens IS NULL AND actual_cost_micros IS NULL
              AND usage_known IS NULL AND version = 1 AND settled_at IS NULL);
CREATE POLICY budget_reservations_update ON jinxed.budget_reservations FOR UPDATE TO jinxed_app
  USING (jinxed.project_in_scope(organization_id, project_id))
  WITH CHECK (jinxed.project_in_scope(organization_id, project_id));

-- Usage records: estimated vs actual, append-only (§7.2 "Tatsächliche Usage vs. Schätzung getrennt").
CREATE TABLE jinxed.usage_records (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL,
  project_id uuid NOT NULL,
  reservation_id uuid NOT NULL,
  task_id uuid,
  attempt_id uuid,
  source text NOT NULL CHECK (source ~ '^[a-z][a-z0-9_.-]{1,62}$'),
  estimated_tokens bigint NOT NULL CHECK (estimated_tokens >= 0),
  estimated_cost_micros bigint NOT NULL CHECK (estimated_cost_micros >= 0),
  actual_tokens bigint CHECK (actual_tokens >= 0),
  actual_cost_micros bigint CHECK (actual_cost_micros >= 0),
  usage_known boolean NOT NULL,
  charged_tokens bigint NOT NULL CHECK (charged_tokens >= 0),
  charged_cost_micros bigint NOT NULL CHECK (charged_cost_micros >= 0),
  overrun boolean NOT NULL DEFAULT false,
  created_by uuid NOT NULL REFERENCES jinxed.users(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  CHECK (usage_known = (actual_tokens IS NOT NULL AND actual_cost_micros IS NOT NULL)),
  FOREIGN KEY (organization_id, project_id, reservation_id)
    REFERENCES jinxed.budget_reservations(organization_id, project_id, id)
);
ALTER TABLE jinxed.usage_records ENABLE ROW LEVEL SECURITY;
ALTER TABLE jinxed.usage_records FORCE ROW LEVEL SECURITY;
CREATE POLICY usage_records_read ON jinxed.usage_records FOR SELECT TO jinxed_app
  USING (jinxed.project_in_scope(organization_id, project_id));
CREATE POLICY usage_records_insert ON jinxed.usage_records FOR INSERT TO jinxed_app
  WITH CHECK (jinxed.project_in_scope(organization_id, project_id) AND created_by = jinxed.current_principal_id());

-- ---------------------------------------------------------------------------------------------------------------
-- Tasks (§7.1).
CREATE TABLE jinxed.tasks (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL,
  project_id uuid NOT NULL,
  parent_task_id uuid,
  root_task_id uuid NOT NULL,
  depth int NOT NULL DEFAULT 0 CHECK (depth BETWEEN 0 AND 10),
  origin text NOT NULL CHECK (origin IN ('user', 'issue', 'pr', 'security', 'scheduler', 'api')),
  title text NOT NULL CHECK (length(title) BETWEEN 1 AND 300),
  kind text NOT NULL CHECK (kind IN ('general', 'software')),
  input jsonb NOT NULL CHECK (jsonb_typeof(input) = 'object' AND pg_column_size(input) <= 262144),
  input_version int NOT NULL DEFAULT 1 CHECK (input_version >= 1),
  input_hash text NOT NULL CHECK (input_hash ~ '^[0-9a-f]{64}$'),
  acceptance_criteria jsonb NOT NULL
    CHECK (jsonb_typeof(acceptance_criteria) = 'array' AND jsonb_array_length(acceptance_criteria) BETWEEN 1 AND 50
           AND pg_column_size(acceptance_criteria) <= 131072),
  requested_capabilities text[] NOT NULL DEFAULT '{}' CHECK (cardinality(requested_capabilities) <= 50),
  priority int NOT NULL DEFAULT 50 CHECK (priority BETWEEN 0 AND 100),
  risk_class text NOT NULL DEFAULT 'low' CHECK (risk_class IN ('low', 'medium', 'high', 'critical')),
  classification text NOT NULL DEFAULT 'internal'
    CHECK (classification IN ('public', 'internal', 'confidential', 'restricted')),
  verification_profile text CHECK (length(verification_profile) <= 100),
  budget_id uuid NOT NULL,
  required boolean NOT NULL DEFAULT true,
  state text NOT NULL DEFAULT 'DRAFT' CHECK (state IN ('DRAFT', 'READY', 'QUEUED', 'ASSIGNED', 'RUNNING', 'WAITING',
    'RECOVERING', 'VERIFYING', 'CHANGES_REQUESTED', 'ACCEPTED', 'APPROVAL_REQUIRED', 'COMPLETED', 'BLOCKED',
    'TIMED_OUT', 'FAILED', 'CANCELLED')),
  failure_kind text CHECK (failure_kind IN ('TRANSIENT', 'TIMEOUT', 'PERMISSION_DENIED', 'POLICY_DENIED',
    'BUSINESS_ERROR', 'LEASE_LOST', 'RETRY_LIMIT_EXCEEDED', 'BUDGET_EXCEEDED', 'DEPENDENCY_FAILED',
    'VERIFICATION_FAILED', 'INTERNAL')),
  failure_detail text CHECK (length(failure_detail) <= 500),
  attempt_count int NOT NULL DEFAULT 0 CHECK (attempt_count >= 0),
  max_retries int NOT NULL CHECK (max_retries BETWEEN 0 AND 10),
  lease_epoch bigint NOT NULL DEFAULT 0 CHECK (lease_epoch >= 0),
  next_eligible_at timestamptz NOT NULL DEFAULT now(),
  timeout_seconds int NOT NULL CHECK (timeout_seconds BETWEEN 1 AND 86400),
  deadline_at timestamptz NOT NULL,
  result jsonb CHECK (result IS NULL OR pg_column_size(result) <= 65536),
  result_refs text[] NOT NULL DEFAULT '{}' CHECK (cardinality(result_refs) <= 64),
  policy_revision text CHECK (length(policy_revision) <= 200),
  version int NOT NULL DEFAULT 1,
  schema_version int NOT NULL DEFAULT 1,
  created_by uuid NOT NULL REFERENCES jinxed.users(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CHECK ((parent_task_id IS NULL) = (depth = 0)),
  CHECK (parent_task_id IS NOT NULL OR root_task_id = id),
  UNIQUE (organization_id, project_id, id),
  FOREIGN KEY (organization_id, project_id) REFERENCES jinxed.projects(organization_id, id),
  FOREIGN KEY (organization_id, project_id, parent_task_id) REFERENCES jinxed.tasks(organization_id, project_id, id),
  FOREIGN KEY (organization_id, project_id, root_task_id) REFERENCES jinxed.tasks(organization_id, project_id, id),
  FOREIGN KEY (organization_id, project_id, budget_id) REFERENCES jinxed.budgets(organization_id, project_id, id)
);
CREATE UNIQUE INDEX tasks_budget_unique ON jinxed.tasks (budget_id);
CREATE INDEX tasks_queue_idx ON jinxed.tasks (organization_id, project_id, state, priority DESC, created_at);
CREATE INDEX tasks_parent_idx ON jinxed.tasks (organization_id, project_id, parent_task_id);
ALTER TABLE jinxed.tasks ENABLE ROW LEVEL SECURITY;
ALTER TABLE jinxed.tasks FORCE ROW LEVEL SECURITY;
CREATE POLICY tasks_read ON jinxed.tasks FOR SELECT TO jinxed_app
  USING (jinxed.project_in_scope(organization_id, project_id));
CREATE POLICY tasks_insert ON jinxed.tasks FOR INSERT TO jinxed_app
  WITH CHECK (jinxed.project_in_scope(organization_id, project_id) AND created_by = jinxed.current_principal_id()
              AND state = 'DRAFT' AND version = 1 AND attempt_count = 0 AND lease_epoch = 0 AND result IS NULL
              AND (jinxed.caller_is_system()
                   OR jinxed.caller_project_roles(organization_id, project_id)
                      && ARRAY['project_owner','project_admin','operator','contributor']));
-- Task mutators (DB re-check of the authz matrix): the scheduler, a human task writer, or a non-human worker
-- principal (lease holders; the agent ↔ project binding itself is WP-05). Viewers/reviewers/auditors cannot write.
CREATE POLICY tasks_update ON jinxed.tasks FOR UPDATE TO jinxed_app
  USING (jinxed.project_in_scope(organization_id, project_id) AND (jinxed.caller_is_system() OR jinxed.caller_is_worker()
                   OR jinxed.caller_project_roles(organization_id, project_id)
                      && ARRAY['project_owner','project_admin','operator','contributor']))
  WITH CHECK (jinxed.project_in_scope(organization_id, project_id));

-- No free status updates (§7.1): guarded transitions, optimistic version, immutable identity/input, terminal = frozen.
CREATE FUNCTION jinxed.tasks_guard() RETURNS trigger
  LANGUAGE plpgsql SET search_path = jinxed, pg_temp AS $$
  BEGIN
    IF OLD.state IN ('COMPLETED', 'CANCELLED') THEN
      RAISE EXCEPTION 'task is in a terminal state' USING ERRCODE = 'JX409';
    END IF;
    IF NEW.version <> OLD.version + 1 THEN
      RAISE EXCEPTION 'task version must increase by one' USING ERRCODE = 'JX409';
    END IF;
    IF NEW.id <> OLD.id OR NEW.organization_id <> OLD.organization_id OR NEW.project_id <> OLD.project_id
       OR NEW.parent_task_id IS DISTINCT FROM OLD.parent_task_id OR NEW.root_task_id <> OLD.root_task_id
       OR NEW.depth <> OLD.depth OR NEW.origin <> OLD.origin OR NEW.title <> OLD.title OR NEW.kind <> OLD.kind
       OR NEW.input <> OLD.input OR NEW.input_hash <> OLD.input_hash OR NEW.input_version <> OLD.input_version
       OR NEW.acceptance_criteria <> OLD.acceptance_criteria
       OR NEW.requested_capabilities <> OLD.requested_capabilities OR NEW.risk_class <> OLD.risk_class
       OR NEW.classification <> OLD.classification OR NEW.budget_id <> OLD.budget_id
       OR NEW.max_retries <> OLD.max_retries OR NEW.deadline_at <> OLD.deadline_at
       OR NEW.timeout_seconds <> OLD.timeout_seconds OR NEW.required <> OLD.required
       OR NEW.created_by <> OLD.created_by OR NEW.created_at <> OLD.created_at THEN
      RAISE EXCEPTION 'immutable task column changed' USING ERRCODE = 'JX409';
    END IF;
    IF NEW.lease_epoch < OLD.lease_epoch OR NEW.attempt_count < OLD.attempt_count THEN
      RAISE EXCEPTION 'fencing epoch and attempt counter are monotonic' USING ERRCODE = 'JX409';
    END IF;
    IF NEW.state <> OLD.state AND NOT EXISTS (
         SELECT 1 FROM jinxed.task_state_transitions t WHERE t.from_state = OLD.state AND t.to_state = NEW.state) THEN
      RAISE EXCEPTION 'task transition % -> % is not allowed', OLD.state, NEW.state USING ERRCODE = 'JX409';
    END IF;
    NEW.updated_at := now();
    RETURN NEW;
  END $$;
CREATE TRIGGER tasks_guard BEFORE UPDATE ON jinxed.tasks FOR EACH ROW EXECUTE FUNCTION jinxed.tasks_guard();

-- Task graph (DAG of dependencies), same project only, cycles rejected under a per-project lock.
CREATE TABLE jinxed.task_dependencies (
  organization_id uuid NOT NULL,
  project_id uuid NOT NULL,
  task_id uuid NOT NULL,
  depends_on_task_id uuid NOT NULL,
  created_by uuid NOT NULL REFERENCES jinxed.users(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (organization_id, project_id, task_id, depends_on_task_id),
  CHECK (task_id <> depends_on_task_id),
  FOREIGN KEY (organization_id, project_id, task_id) REFERENCES jinxed.tasks(organization_id, project_id, id),
  FOREIGN KEY (organization_id, project_id, depends_on_task_id) REFERENCES jinxed.tasks(organization_id, project_id, id)
);
CREATE INDEX task_dependencies_rev_idx ON jinxed.task_dependencies (organization_id, project_id, depends_on_task_id);
ALTER TABLE jinxed.task_dependencies ENABLE ROW LEVEL SECURITY;
ALTER TABLE jinxed.task_dependencies FORCE ROW LEVEL SECURITY;
CREATE POLICY task_dependencies_read ON jinxed.task_dependencies FOR SELECT TO jinxed_app
  USING (jinxed.project_in_scope(organization_id, project_id));
CREATE POLICY task_dependencies_insert ON jinxed.task_dependencies FOR INSERT TO jinxed_app
  WITH CHECK (jinxed.project_in_scope(organization_id, project_id) AND created_by = jinxed.current_principal_id()
              AND (jinxed.caller_is_system() OR jinxed.caller_is_worker()
                   OR jinxed.caller_project_roles(organization_id, project_id)
                      && ARRAY['project_owner','project_admin','operator','contributor']));

CREATE FUNCTION jinxed.task_dependencies_acyclic() RETURNS trigger
  LANGUAGE plpgsql SET search_path = jinxed, pg_temp AS $$
  BEGIN
    PERFORM pg_advisory_xact_lock(hashtextextended('taskdag:' || NEW.project_id::text, 0));
    IF EXISTS (
      WITH RECURSIVE reach(id) AS (
        SELECT d.depends_on_task_id FROM jinxed.task_dependencies d
          WHERE d.organization_id = NEW.organization_id AND d.project_id = NEW.project_id
            AND d.task_id = NEW.depends_on_task_id
        UNION
        SELECT d.depends_on_task_id FROM jinxed.task_dependencies d JOIN reach r ON d.task_id = r.id
          WHERE d.organization_id = NEW.organization_id AND d.project_id = NEW.project_id)
      SELECT 1 FROM reach WHERE id = NEW.task_id) THEN
      RAISE EXCEPTION 'task dependency would create a cycle' USING ERRCODE = 'JX409';
    END IF;
    RETURN NEW;
  END $$;
CREATE TRIGGER task_dependencies_acyclic BEFORE INSERT ON jinxed.task_dependencies
  FOR EACH ROW EXECUTE FUNCTION jinxed.task_dependencies_acyclic();

-- Delegation graph (persisted separately from the dependency DAG, §7.1).
CREATE TABLE jinxed.delegations (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL,
  project_id uuid NOT NULL,
  parent_task_id uuid NOT NULL,
  child_task_id uuid NOT NULL UNIQUE,
  root_task_id uuid NOT NULL,
  depth int NOT NULL CHECK (depth BETWEEN 1 AND 10),
  delegated_by uuid NOT NULL REFERENCES jinxed.users(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (organization_id, project_id, id),
  FOREIGN KEY (organization_id, project_id, parent_task_id) REFERENCES jinxed.tasks(organization_id, project_id, id),
  FOREIGN KEY (organization_id, project_id, child_task_id) REFERENCES jinxed.tasks(organization_id, project_id, id),
  FOREIGN KEY (organization_id, project_id, root_task_id) REFERENCES jinxed.tasks(organization_id, project_id, id)
);
CREATE INDEX delegations_root_idx ON jinxed.delegations (organization_id, project_id, root_task_id);
ALTER TABLE jinxed.delegations ENABLE ROW LEVEL SECURITY;
ALTER TABLE jinxed.delegations FORCE ROW LEVEL SECURITY;
CREATE POLICY delegations_read ON jinxed.delegations FOR SELECT TO jinxed_app
  USING (jinxed.project_in_scope(organization_id, project_id));
CREATE POLICY delegations_insert ON jinxed.delegations FOR INSERT TO jinxed_app
  WITH CHECK (jinxed.project_in_scope(organization_id, project_id) AND delegated_by = jinxed.current_principal_id()
              AND (jinxed.caller_is_system() OR jinxed.caller_is_worker()
                   OR jinxed.caller_project_roles(organization_id, project_id)
                      && ARRAY['project_owner','project_admin','operator','contributor']));

-- Max delegation depth / subtasks per root are re-checked in the DB (the engine checks first, under the root lock).
CREATE FUNCTION jinxed.delegations_guard() RETURNS trigger
  LANGUAGE plpgsql SET search_path = jinxed, pg_temp AS $$
  DECLARE child record; root_budget record; n int;
  BEGIN
    SELECT t.parent_task_id, t.root_task_id, t.depth INTO child FROM jinxed.tasks t
      WHERE t.organization_id = NEW.organization_id AND t.project_id = NEW.project_id AND t.id = NEW.child_task_id;
    IF NOT FOUND OR child.parent_task_id IS DISTINCT FROM NEW.parent_task_id OR child.root_task_id <> NEW.root_task_id
       OR child.depth <> NEW.depth THEN
      RAISE EXCEPTION 'delegation does not match the child task' USING ERRCODE = 'JX409';
    END IF;
    SELECT b.max_delegation_depth, b.max_subtasks INTO root_budget FROM jinxed.budgets b
      WHERE b.organization_id = NEW.organization_id AND b.project_id = NEW.project_id AND b.parent_budget_id IS NULL;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'project budget unavailable' USING ERRCODE = 'JX409';
    END IF;
    IF NEW.depth > root_budget.max_delegation_depth THEN
      RAISE EXCEPTION 'max delegation depth exceeded' USING ERRCODE = 'JX409';
    END IF;
    PERFORM pg_advisory_xact_lock(hashtextextended('delegation:' || NEW.root_task_id::text, 0));
    SELECT count(*) INTO n FROM jinxed.delegations d
      WHERE d.organization_id = NEW.organization_id AND d.project_id = NEW.project_id
        AND d.root_task_id = NEW.root_task_id;
    IF n + 1 > root_budget.max_subtasks THEN
      RAISE EXCEPTION 'max subtasks per root task exceeded' USING ERRCODE = 'JX409';
    END IF;
    RETURN NEW;
  END $$;
CREATE TRIGGER delegations_guard BEFORE INSERT ON jinxed.delegations
  FOR EACH ROW EXECUTE FUNCTION jinxed.delegations_guard();

-- Attempts carry the lease (holder, fencing token = task lease_epoch at acquire, expiry, heartbeat, grants).
CREATE TABLE jinxed.task_attempts (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL,
  project_id uuid NOT NULL,
  task_id uuid NOT NULL,
  attempt_no int NOT NULL CHECK (attempt_no >= 1),
  holder_id uuid NOT NULL REFERENCES jinxed.users(id),
  fencing_token bigint NOT NULL CHECK (fencing_token >= 1),
  status text NOT NULL DEFAULT 'ACTIVE'
    CHECK (status IN ('ACTIVE', 'SUCCEEDED', 'FAILED', 'LOST', 'CANCELLED', 'TIMED_OUT')),
  granted_actions text[] NOT NULL DEFAULT '{}' CHECK (cardinality(granted_actions) <= 50),
  lease_expires_at timestamptz NOT NULL,
  heartbeat_at timestamptz,
  started_at timestamptz,
  finished_at timestamptz,
  failure_kind text CHECK (failure_kind IN ('TRANSIENT', 'TIMEOUT', 'PERMISSION_DENIED', 'POLICY_DENIED',
    'BUSINESS_ERROR', 'LEASE_LOST', 'RETRY_LIMIT_EXCEEDED', 'BUDGET_EXCEEDED', 'DEPENDENCY_FAILED',
    'VERIFICATION_FAILED', 'INTERNAL')),
  result jsonb CHECK (result IS NULL OR pg_column_size(result) <= 65536),
  version int NOT NULL DEFAULT 1,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (organization_id, project_id, id),
  UNIQUE (task_id, attempt_no),
  UNIQUE (task_id, fencing_token),
  FOREIGN KEY (organization_id, project_id, task_id) REFERENCES jinxed.tasks(organization_id, project_id, id)
);
CREATE UNIQUE INDEX task_attempts_one_active ON jinxed.task_attempts (task_id) WHERE status = 'ACTIVE';
CREATE INDEX task_attempts_expiry_idx ON jinxed.task_attempts (lease_expires_at) WHERE status = 'ACTIVE';
ALTER TABLE jinxed.task_attempts ENABLE ROW LEVEL SECURITY;
ALTER TABLE jinxed.task_attempts FORCE ROW LEVEL SECURITY;
CREATE POLICY task_attempts_read ON jinxed.task_attempts FOR SELECT TO jinxed_app
  USING (jinxed.project_in_scope(organization_id, project_id));
CREATE POLICY task_attempts_insert ON jinxed.task_attempts FOR INSERT TO jinxed_app
  WITH CHECK (jinxed.project_in_scope(organization_id, project_id) AND status = 'ACTIVE' AND version = 1
              AND result IS NULL
              AND (holder_id = jinxed.current_principal_id() OR jinxed.caller_is_system()));
CREATE POLICY task_attempts_update ON jinxed.task_attempts FOR UPDATE TO jinxed_app
  USING (jinxed.project_in_scope(organization_id, project_id)
         AND (holder_id = jinxed.current_principal_id() OR jinxed.caller_is_system()
              OR jinxed.caller_project_roles(organization_id, project_id)
                 && ARRAY['project_owner','project_admin','operator','contributor']))
  WITH CHECK (jinxed.project_in_scope(organization_id, project_id));

-- An attempt is written only while ACTIVE and only with the CURRENT fencing token of its task (stale holders can
-- never write, even if application code forgot the check). Finished attempts are frozen.
CREATE FUNCTION jinxed.task_attempts_guard() RETURNS trigger
  LANGUAGE plpgsql SET search_path = jinxed, pg_temp AS $$
  DECLARE epoch bigint;
  BEGIN
    IF OLD.status <> 'ACTIVE' THEN
      RAISE EXCEPTION 'attempt is finished' USING ERRCODE = 'JX409';
    END IF;
    IF NEW.version <> OLD.version + 1 OR NEW.fencing_token <> OLD.fencing_token OR NEW.holder_id <> OLD.holder_id
       OR NEW.task_id <> OLD.task_id OR NEW.attempt_no <> OLD.attempt_no
       OR NEW.granted_actions <> OLD.granted_actions THEN
      RAISE EXCEPTION 'immutable attempt column changed' USING ERRCODE = 'JX409';
    END IF;
    SELECT t.lease_epoch INTO epoch FROM jinxed.tasks t
      WHERE t.organization_id = NEW.organization_id AND t.project_id = NEW.project_id AND t.id = NEW.task_id;
    -- Leaving ACTIVE (LOST/CANCELLED/TIMED_OUT) is allowed for the control plane after the epoch was bumped; every
    -- other write (heartbeat, result, success/failure report) requires the current token.
    IF NEW.status NOT IN ('LOST', 'CANCELLED', 'TIMED_OUT') AND epoch IS DISTINCT FROM OLD.fencing_token THEN
      RAISE EXCEPTION 'stale fencing token' USING ERRCODE = 'JX409';
    END IF;
    RETURN NEW;
  END $$;
CREATE TRIGGER task_attempts_guard BEFORE UPDATE ON jinxed.task_attempts
  FOR EACH ROW EXECUTE FUNCTION jinxed.task_attempts_guard();

-- Results presented with a stale/invalid lease are quarantined, never applied (§7.2, §13).
CREATE TABLE jinxed.quarantined_results (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL,
  project_id uuid NOT NULL,
  task_id uuid NOT NULL,
  attempt_id uuid,
  holder_id uuid NOT NULL REFERENCES jinxed.users(id),
  presented_token bigint,
  current_token bigint NOT NULL,
  reason text NOT NULL CHECK (reason ~ '^[A-Z][A-Z0-9_]{1,63}$'),
  result_digest text NOT NULL CHECK (result_digest ~ '^[0-9a-f]{64}$'),
  result jsonb CHECK (result IS NULL OR pg_column_size(result) <= 65536),
  created_at timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (organization_id, project_id, task_id) REFERENCES jinxed.tasks(organization_id, project_id, id)
);
ALTER TABLE jinxed.quarantined_results ENABLE ROW LEVEL SECURITY;
ALTER TABLE jinxed.quarantined_results FORCE ROW LEVEL SECURITY;
CREATE POLICY quarantined_results_read ON jinxed.quarantined_results FOR SELECT TO jinxed_app
  USING (jinxed.project_in_scope(organization_id, project_id));
CREATE POLICY quarantined_results_insert ON jinxed.quarantined_results FOR INSERT TO jinxed_app
  WITH CHECK (jinxed.project_in_scope(organization_id, project_id));

-- Transition history (append-only).
CREATE TABLE jinxed.task_transitions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL,
  project_id uuid NOT NULL,
  task_id uuid NOT NULL,
  from_state text,
  to_state text NOT NULL,
  task_version int NOT NULL,
  reason text NOT NULL CHECK (reason ~ '^[A-Z][A-Z0-9_]{1,63}$'),
  actor_id uuid NOT NULL REFERENCES jinxed.users(id),
  correlation_id uuid,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (task_id, task_version),
  FOREIGN KEY (organization_id, project_id, task_id) REFERENCES jinxed.tasks(organization_id, project_id, id)
);
ALTER TABLE jinxed.task_transitions ENABLE ROW LEVEL SECURITY;
ALTER TABLE jinxed.task_transitions FORCE ROW LEVEL SECURITY;
CREATE POLICY task_transitions_read ON jinxed.task_transitions FOR SELECT TO jinxed_app
  USING (jinxed.project_in_scope(organization_id, project_id));
CREATE POLICY task_transitions_insert ON jinxed.task_transitions FOR INSERT TO jinxed_app
  WITH CHECK (jinxed.project_in_scope(organization_id, project_id) AND actor_id = jinxed.current_principal_id());

-- ---------------------------------------------------------------------------------------------------------------
-- Transactional outbox (ADR-0004). The subject is derived from the row's own scope (CHECK), so a row can never
-- target another project's subject.
CREATE TABLE jinxed.outbox (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL,
  project_id uuid NOT NULL,
  stream text NOT NULL CHECK (stream IN ('task', 'message', 'budget', 'delegation')),
  subject text NOT NULL,
  event_type text NOT NULL CHECK (event_type ~ '^[a-z][a-z_]*(\.[a-z_]+)+$' AND length(event_type) <= 100),
  envelope jsonb NOT NULL CHECK (jsonb_typeof(envelope) = 'object' AND pg_column_size(envelope) <= 65536),
  status text NOT NULL DEFAULT 'PENDING' CHECK (status IN ('PENDING', 'PUBLISHED', 'DEAD')),
  attempts int NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  next_attempt_at timestamptz NOT NULL DEFAULT now(),
  last_error text CHECK (length(last_error) <= 500),
  created_at timestamptz NOT NULL DEFAULT now(),
  published_at timestamptz,
  CHECK (subject = 'jinxed.' || organization_id::text || '.' || project_id::text || '.' || stream),
  CHECK ((envelope ->> 'eventId') = id::text AND (envelope ->> 'organizationId') = organization_id::text
         AND (envelope ->> 'projectId') = project_id::text AND (envelope ->> 'type') = event_type),
  UNIQUE (organization_id, project_id, id),
  FOREIGN KEY (organization_id, project_id) REFERENCES jinxed.projects(organization_id, id)
);
CREATE INDEX outbox_pending_idx ON jinxed.outbox (next_attempt_at, created_at) WHERE status = 'PENDING';
ALTER TABLE jinxed.outbox ENABLE ROW LEVEL SECURITY;
ALTER TABLE jinxed.outbox FORCE ROW LEVEL SECURITY;
CREATE POLICY outbox_read ON jinxed.outbox FOR SELECT TO jinxed_app
  USING (jinxed.project_in_scope(organization_id, project_id));
CREATE POLICY outbox_insert ON jinxed.outbox FOR INSERT TO jinxed_app
  WITH CHECK (jinxed.project_in_scope(organization_id, project_id) AND status = 'PENDING' AND attempts = 0
              AND published_at IS NULL);
-- Only the relay (system principal) changes delivery state; a project owner/admin may only requeue a DEAD row.
CREATE POLICY outbox_update ON jinxed.outbox FOR UPDATE TO jinxed_app
  USING (jinxed.project_in_scope(organization_id, project_id)
         AND (jinxed.caller_is_system()
              OR (status = 'DEAD' AND jinxed.caller_project_roles(organization_id, project_id)
                                      && ARRAY['project_owner','project_admin'])))
  WITH CHECK (jinxed.project_in_scope(organization_id, project_id)
              AND (jinxed.caller_is_system() OR (status = 'PENDING' AND attempts = 0 AND published_at IS NULL)));

-- Idempotent consumers: one row per (consumer, message) written in the same transaction as the effect.
CREATE TABLE jinxed.inbox_dedup (
  consumer text NOT NULL CHECK (consumer ~ '^[a-z][a-z0-9-]{1,62}$'),
  message_id uuid NOT NULL,
  organization_id uuid NOT NULL,
  project_id uuid NOT NULL,
  processed_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (consumer, message_id),
  FOREIGN KEY (organization_id, project_id) REFERENCES jinxed.projects(organization_id, id)
);
ALTER TABLE jinxed.inbox_dedup ENABLE ROW LEVEL SECURITY;
ALTER TABLE jinxed.inbox_dedup FORCE ROW LEVEL SECURITY;
CREATE POLICY inbox_dedup_read ON jinxed.inbox_dedup FOR SELECT TO jinxed_app
  USING (jinxed.project_in_scope(organization_id, project_id));
-- System only: a member pre-inserting a message id would suppress that event's effect.
CREATE POLICY inbox_dedup_insert ON jinxed.inbox_dedup FOR INSERT TO jinxed_app
  WITH CHECK (jinxed.project_in_scope(organization_id, project_id) AND jinxed.caller_is_system());

-- Dead letters (relay give-ups and poison/forged messages); canonical record for the DLQ runbook.
CREATE TABLE jinxed.dead_letters (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL,
  project_id uuid NOT NULL,
  source text NOT NULL CHECK (source IN ('relay', 'consumer')),
  consumer text CHECK (consumer ~ '^[a-z][a-z0-9-]{1,62}$'),
  message_id uuid,
  subject text NOT NULL CHECK (length(subject) <= 300),
  reason text NOT NULL CHECK (reason ~ '^[A-Z][A-Z0-9_]{1,63}$'),
  deliveries int NOT NULL DEFAULT 0 CHECK (deliveries >= 0),
  envelope_digest text CHECK (envelope_digest ~ '^[0-9a-f]{64}$'),
  created_at timestamptz NOT NULL DEFAULT now(),
  resolved_at timestamptz,
  resolved_by uuid REFERENCES jinxed.users(id),
  FOREIGN KEY (organization_id, project_id) REFERENCES jinxed.projects(organization_id, id)
);
CREATE UNIQUE INDEX dead_letters_dedup ON jinxed.dead_letters (source, COALESCE(consumer, ''), message_id)
  WHERE message_id IS NOT NULL;
ALTER TABLE jinxed.dead_letters ENABLE ROW LEVEL SECURITY;
ALTER TABLE jinxed.dead_letters FORCE ROW LEVEL SECURITY;
CREATE POLICY dead_letters_read ON jinxed.dead_letters FOR SELECT TO jinxed_app
  USING (jinxed.project_in_scope(organization_id, project_id));
CREATE POLICY dead_letters_insert ON jinxed.dead_letters FOR INSERT TO jinxed_app
  WITH CHECK (jinxed.project_in_scope(organization_id, project_id) AND resolved_at IS NULL
              AND jinxed.caller_is_system());
CREATE POLICY dead_letters_update ON jinxed.dead_letters FOR UPDATE TO jinxed_app
  USING (jinxed.project_in_scope(organization_id, project_id) AND resolved_at IS NULL
         AND jinxed.caller_project_roles(organization_id, project_id) && ARRAY['project_owner','project_admin'])
  WITH CHECK (jinxed.project_in_scope(organization_id, project_id) AND resolved_by = jinxed.current_principal_id());

-- Read model fed by the task-projection consumer (a non-idempotent increment: the inbox makes it exactly-once
-- in effect).
CREATE TABLE jinxed.task_state_counts (
  organization_id uuid NOT NULL,
  project_id uuid NOT NULL,
  state text NOT NULL,
  n bigint NOT NULL DEFAULT 0,
  PRIMARY KEY (organization_id, project_id, state),
  FOREIGN KEY (organization_id, project_id) REFERENCES jinxed.projects(organization_id, id)
);
ALTER TABLE jinxed.task_state_counts ENABLE ROW LEVEL SECURITY;
ALTER TABLE jinxed.task_state_counts FORCE ROW LEVEL SECURITY;
CREATE POLICY task_state_counts_read ON jinxed.task_state_counts FOR SELECT TO jinxed_app
  USING (jinxed.project_in_scope(organization_id, project_id));
CREATE POLICY task_state_counts_insert ON jinxed.task_state_counts FOR INSERT TO jinxed_app
  WITH CHECK (jinxed.project_in_scope(organization_id, project_id) AND jinxed.caller_is_system());
CREATE POLICY task_state_counts_update ON jinxed.task_state_counts FOR UPDATE TO jinxed_app
  USING (jinxed.project_in_scope(organization_id, project_id) AND jinxed.caller_is_system())
  WITH CHECK (jinxed.project_in_scope(organization_id, project_id) AND jinxed.caller_is_system());

-- ---------------------------------------------------------------------------------------------------------------
-- Agent messages (§6.3): identity fields come from the authenticated lease/session, never from the draft.
CREATE TABLE jinxed.agent_messages (
  id uuid PRIMARY KEY,
  organization_id uuid NOT NULL,
  project_id uuid NOT NULL,
  task_id uuid NOT NULL,
  attempt_id uuid NOT NULL,
  sender_id text NOT NULL CHECK (sender_id ~ '^[A-Za-z0-9._:/@-]{1,200}$'),
  sender_session_id uuid NOT NULL,
  recipient_id text NOT NULL CHECK (recipient_id ~ '^[A-Za-z0-9._:/@-]{1,200}$'),
  recipient_task_id uuid NOT NULL,
  type text NOT NULL CHECK (type IN ('task', 'result', 'review', 'question', 'approval', 'notification', 'status',
                                     'cancel')),
  correlation_id uuid NOT NULL,
  causation_id uuid,
  idempotency_key text NOT NULL CHECK (idempotency_key ~ '^[A-Za-z0-9._:-]{8,200}$'),
  classification text NOT NULL CHECK (classification IN ('public', 'internal', 'confidential', 'restricted')),
  payload jsonb NOT NULL CHECK (pg_column_size(payload) <= 70000),
  artifact_refs text[] NOT NULL DEFAULT '{}' CHECK (cardinality(artifact_refs) <= 64),
  delivery_status text NOT NULL DEFAULT 'QUEUED'
    CHECK (delivery_status IN ('PERSISTED', 'QUEUED', 'DELIVERED', 'NATIVE_ACCEPTED', 'ACKNOWLEDGED', 'EXPIRED',
                               'FAILED')),
  delivered_session_id uuid,
  expires_at timestamptz NOT NULL,
  version int NOT NULL DEFAULT 1,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (organization_id, project_id, id),
  UNIQUE (organization_id, project_id, task_id, sender_id, idempotency_key),
  FOREIGN KEY (organization_id, project_id, task_id) REFERENCES jinxed.tasks(organization_id, project_id, id),
  FOREIGN KEY (organization_id, project_id, recipient_task_id) REFERENCES jinxed.tasks(organization_id, project_id, id),
  FOREIGN KEY (organization_id, project_id, attempt_id) REFERENCES jinxed.task_attempts(organization_id, project_id, id)
);
CREATE INDEX agent_messages_recipient_idx ON jinxed.agent_messages (organization_id, project_id, recipient_task_id,
  delivery_status);
ALTER TABLE jinxed.agent_messages ENABLE ROW LEVEL SECURITY;
ALTER TABLE jinxed.agent_messages FORCE ROW LEVEL SECURITY;
CREATE POLICY agent_messages_read ON jinxed.agent_messages FOR SELECT TO jinxed_app
  USING (jinxed.project_in_scope(organization_id, project_id));
CREATE POLICY agent_messages_insert ON jinxed.agent_messages FOR INSERT TO jinxed_app
  WITH CHECK (jinxed.project_in_scope(organization_id, project_id) AND delivery_status = 'QUEUED' AND version = 1);
CREATE POLICY agent_messages_update ON jinxed.agent_messages FOR UPDATE TO jinxed_app
  USING (jinxed.project_in_scope(organization_id, project_id))
  WITH CHECK (jinxed.project_in_scope(organization_id, project_id));

CREATE FUNCTION jinxed.agent_messages_guard() RETURNS trigger
  LANGUAGE plpgsql SET search_path = jinxed, pg_temp AS $$
  BEGIN
    IF NEW.version <> OLD.version + 1 THEN
      RAISE EXCEPTION 'message version must increase by one' USING ERRCODE = 'JX409';
    END IF;
    IF NOT ((OLD.delivery_status = 'QUEUED' AND NEW.delivery_status IN ('DELIVERED', 'EXPIRED', 'FAILED'))
         OR (OLD.delivery_status = 'DELIVERED' AND NEW.delivery_status IN ('NATIVE_ACCEPTED', 'ACKNOWLEDGED', 'EXPIRED',
                                                                         'FAILED'))
         OR (OLD.delivery_status = 'NATIVE_ACCEPTED' AND NEW.delivery_status IN ('ACKNOWLEDGED', 'EXPIRED', 'FAILED'))) THEN
      RAISE EXCEPTION 'message delivery transition % -> % is not allowed', OLD.delivery_status, NEW.delivery_status
        USING ERRCODE = 'JX409';
    END IF;
    NEW.updated_at := now();
    RETURN NEW;
  END $$;
CREATE TRIGGER agent_messages_guard BEFORE UPDATE ON jinxed.agent_messages
  FOR EACH ROW EXECUTE FUNCTION jinxed.agent_messages_guard();

CREATE TABLE jinxed.message_receipts (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL,
  project_id uuid NOT NULL,
  message_id uuid NOT NULL,
  status text NOT NULL CHECK (status IN ('PERSISTED', 'QUEUED', 'DELIVERED', 'NATIVE_ACCEPTED', 'ACKNOWLEDGED',
                                         'EXPIRED', 'FAILED')),
  actor_id uuid NOT NULL REFERENCES jinxed.users(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (message_id, status),
  FOREIGN KEY (organization_id, project_id, message_id) REFERENCES jinxed.agent_messages(organization_id, project_id, id)
);
ALTER TABLE jinxed.message_receipts ENABLE ROW LEVEL SECURITY;
ALTER TABLE jinxed.message_receipts FORCE ROW LEVEL SECURITY;
CREATE POLICY message_receipts_read ON jinxed.message_receipts FOR SELECT TO jinxed_app
  USING (jinxed.project_in_scope(organization_id, project_id));
CREATE POLICY message_receipts_insert ON jinxed.message_receipts FOR INSERT TO jinxed_app
  WITH CHECK (jinxed.project_in_scope(organization_id, project_id) AND actor_id = jinxed.current_principal_id());

-- ---------------------------------------------------------------------------------------------------------------
-- DB-owned budget accounting (SECURITY DEFINER; the runtime role has no UPDATE on the counters).
CREATE FUNCTION jinxed.budget_reservations_apply() RETURNS trigger
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = jinxed, pg_temp AS $$
  DECLARE n int;
  BEGIN
    IF TG_OP = 'INSERT' THEN
      -- Guarded atomic reservation: the WHERE clause is re-evaluated on the locked, latest row version.
      UPDATE jinxed.budgets b
        SET reserved_tokens = b.reserved_tokens + NEW.tokens,
            reserved_cost_micros = b.reserved_cost_micros + NEW.cost_micros, updated_at = now()
        WHERE b.organization_id = NEW.organization_id AND b.project_id = NEW.project_id AND b.id = NEW.budget_id
          AND b.status = 'OPEN'
          AND b.reserved_tokens + b.consumed_tokens + NEW.tokens <= b.limit_tokens
          AND b.reserved_cost_micros + b.consumed_cost_micros + NEW.cost_micros <= b.limit_cost_micros;
      GET DIAGNOSTICS n = ROW_COUNT;
      IF n = 0 THEN
        RAISE EXCEPTION 'budget exceeded or not open' USING ERRCODE = 'JX402';
      END IF;
      RETURN NEW;
    END IF;
    -- UPDATE: only RESERVED -> COMMITTED | RELEASED, amounts immutable.
    IF OLD.status <> 'RESERVED' OR NEW.status NOT IN ('COMMITTED', 'RELEASED') OR NEW.tokens <> OLD.tokens
       OR NEW.cost_micros <> OLD.cost_micros OR NEW.budget_id <> OLD.budget_id OR NEW.kind <> OLD.kind
       OR NEW.child_budget_id IS DISTINCT FROM OLD.child_budget_id OR NEW.version <> OLD.version + 1 THEN
      RAISE EXCEPTION 'invalid reservation settlement' USING ERRCODE = 'JX409';
    END IF;
    IF NEW.status = 'COMMITTED' THEN
      UPDATE jinxed.budgets b
        SET reserved_tokens = b.reserved_tokens - OLD.tokens,
            reserved_cost_micros = b.reserved_cost_micros - OLD.cost_micros,
            consumed_tokens = b.consumed_tokens + NEW.actual_tokens,
            consumed_cost_micros = b.consumed_cost_micros + NEW.actual_cost_micros, updated_at = now()
        WHERE b.organization_id = NEW.organization_id AND b.project_id = NEW.project_id AND b.id = NEW.budget_id
          AND b.reserved_tokens - OLD.tokens + b.consumed_tokens + NEW.actual_tokens <= b.limit_tokens
          AND b.reserved_cost_micros - OLD.cost_micros + b.consumed_cost_micros + NEW.actual_cost_micros
              <= b.limit_cost_micros;
      GET DIAGNOSTICS n = ROW_COUNT;
      IF n = 0 THEN
        RAISE EXCEPTION 'budget exceeded by actual usage' USING ERRCODE = 'JX402';
      END IF;
    ELSE
      UPDATE jinxed.budgets b
        SET reserved_tokens = b.reserved_tokens - OLD.tokens,
            reserved_cost_micros = b.reserved_cost_micros - OLD.cost_micros, updated_at = now()
        WHERE b.organization_id = NEW.organization_id AND b.project_id = NEW.project_id AND b.id = NEW.budget_id;
    END IF;
    NEW.settled_at := now();
    RETURN NEW;
  END $$;
CREATE TRIGGER budget_reservations_apply_insert AFTER INSERT ON jinxed.budget_reservations
  FOR EACH ROW EXECUTE FUNCTION jinxed.budget_reservations_apply();
CREATE TRIGGER budget_reservations_apply_update BEFORE UPDATE ON jinxed.budget_reservations
  FOR EACH ROW EXECUTE FUNCTION jinxed.budget_reservations_apply();

-- A child budget must be funded by a CHILD_BUDGET reservation of exactly its limit on its parent (child <= parent
-- reservation, §14). Limits of child budgets are immutable; root limits/quotas change only by owner/admin.
CREATE FUNCTION jinxed.budgets_guard() RETURNS trigger
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = jinxed, pg_temp AS $$
  BEGIN
    IF TG_OP = 'INSERT' THEN
      IF NEW.parent_budget_id IS NOT NULL AND NOT EXISTS (
           SELECT 1 FROM jinxed.budget_reservations r
           WHERE r.organization_id = NEW.organization_id AND r.project_id = NEW.project_id
             AND r.budget_id = NEW.parent_budget_id AND r.kind = 'CHILD_BUDGET' AND r.child_budget_id = NEW.id
             AND r.status = 'RESERVED' AND r.tokens = NEW.limit_tokens AND r.cost_micros = NEW.limit_cost_micros) THEN
        RAISE EXCEPTION 'child budget is not funded by a parent reservation' USING ERRCODE = 'JX409';
      END IF;
      RETURN NEW;
    END IF;
    IF NEW.id <> OLD.id OR NEW.organization_id <> OLD.organization_id OR NEW.project_id <> OLD.project_id
       OR NEW.parent_budget_id IS DISTINCT FROM OLD.parent_budget_id OR NEW.created_by <> OLD.created_by THEN
      RAISE EXCEPTION 'immutable budget column changed' USING ERRCODE = 'JX409';
    END IF;
    IF OLD.status = 'CLOSED' AND (NEW.status <> 'CLOSED' OR NEW.limit_tokens <> OLD.limit_tokens
                                  OR NEW.limit_cost_micros <> OLD.limit_cost_micros) THEN
      RAISE EXCEPTION 'budget is closed' USING ERRCODE = 'JX409';
    END IF;
    IF NEW.limit_tokens <> OLD.limit_tokens OR NEW.limit_cost_micros <> OLD.limit_cost_micros
       OR NEW.max_delegation_depth <> OLD.max_delegation_depth OR NEW.max_subtasks <> OLD.max_subtasks
       OR NEW.max_parallel <> OLD.max_parallel OR NEW.max_retries <> OLD.max_retries
       OR NEW.max_runtime_seconds <> OLD.max_runtime_seconds THEN
      IF OLD.parent_budget_id IS NOT NULL THEN
        RAISE EXCEPTION 'child budget limits are immutable' USING ERRCODE = 'JX409';
      END IF;
      IF NOT jinxed.caller_is_human()
         OR NOT (jinxed.caller_project_roles(NEW.organization_id, NEW.project_id) && ARRAY['project_owner','project_admin']) THEN
        RAISE EXCEPTION 'changing budget limits requires project_owner or project_admin' USING ERRCODE = 'JX403';
      END IF;
    END IF;
    RETURN NEW;
  END $$;
CREATE TRIGGER budgets_guard_insert BEFORE INSERT ON jinxed.budgets
  FOR EACH ROW EXECUTE FUNCTION jinxed.budgets_guard();
CREATE TRIGGER budgets_guard_update BEFORE UPDATE ON jinxed.budgets
  FOR EACH ROW EXECUTE FUNCTION jinxed.budgets_guard();

-- ---------------------------------------------------------------------------------------------------------------
-- Scheduler work discovery: the ONLY cross-project read of the runtime. System principal only; returns ids of
-- projects with due work, nothing else. All work is then done per project under its own RLS scope.
CREATE FUNCTION jinxed.scheduler_due_projects(p_limit int)
  RETURNS TABLE (o_organization_id uuid, o_project_id uuid)
  LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = jinxed, pg_temp AS $$
  BEGIN
    IF NOT jinxed.caller_is_system() THEN
      RAISE EXCEPTION 'system principal required' USING ERRCODE = 'JX403';
    END IF;
    RETURN QUERY
      SELECT d.org, d.proj FROM (
        SELECT o.organization_id AS org, o.project_id AS proj FROM jinxed.outbox o
          WHERE o.status = 'PENDING' AND o.next_attempt_at <= now()
        UNION
        SELECT t.organization_id, t.project_id FROM jinxed.tasks t
          WHERE t.state IN ('READY', 'RECOVERING')
             OR (t.state NOT IN ('COMPLETED', 'CANCELLED', 'FAILED', 'TIMED_OUT') AND t.deadline_at <= now())
             -- deterministic acceptance / completion, only once no mandatory child still blocks it
             OR (t.state IN ('VERIFYING', 'ACCEPTED') AND NOT EXISTS (
                   SELECT 1 FROM jinxed.tasks c
                   WHERE c.organization_id = t.organization_id AND c.project_id = t.project_id
                     AND c.parent_task_id = t.id AND c.required
                     AND c.state <> ALL (CASE WHEN t.state = 'VERIFYING' THEN ARRAY['ACCEPTED', 'COMPLETED']
                                              ELSE ARRAY['COMPLETED'] END)))
        UNION
        SELECT a.organization_id, a.project_id FROM jinxed.task_attempts a
          WHERE a.status = 'ACTIVE' AND a.lease_expires_at <= now()
        UNION
        SELECT m.organization_id, m.project_id FROM jinxed.agent_messages m
          WHERE m.delivery_status IN ('QUEUED', 'DELIVERED', 'NATIVE_ACCEPTED') AND m.expires_at <= now()
      ) d
      ORDER BY 1, 2
      LIMIT GREATEST(1, LEAST(p_limit, 1000));
  END $$;

RESET ROLE;

-- System scheduler principal (service, no memberships; never usable through the user-facing API: authz denies
-- non-human principals and dev/OIDC issuers never resolve to issuer 'jinxed:system').
INSERT INTO jinxed.users (id, external_subject, issuer, display_name, kind)
VALUES ('00000000-0000-4000-8000-00000000f001', 'scheduler', 'jinxed:system', 'jinxed scheduler (system)', 'service')
ON CONFLICT (issuer, external_subject) DO NOTHING;

-- Definer-owned functions and the definer's (narrow) read/write rights.
GRANT SELECT, UPDATE ON jinxed.budgets TO jinxed_definer;
GRANT SELECT ON jinxed.budget_reservations, jinxed.outbox, jinxed.tasks, jinxed.task_attempts,
  jinxed.agent_messages TO jinxed_definer;
CREATE POLICY budgets_definer ON jinxed.budgets FOR ALL TO jinxed_definer
  USING (jinxed.project_in_scope(organization_id, project_id))
  WITH CHECK (jinxed.project_in_scope(organization_id, project_id));
CREATE POLICY budget_reservations_definer_read ON jinxed.budget_reservations FOR SELECT TO jinxed_definer
  USING (jinxed.project_in_scope(organization_id, project_id));
CREATE POLICY outbox_definer_due ON jinxed.outbox FOR SELECT TO jinxed_definer USING (jinxed.caller_is_system());
CREATE POLICY tasks_definer_due ON jinxed.tasks FOR SELECT TO jinxed_definer USING (jinxed.caller_is_system());
CREATE POLICY task_attempts_definer_due ON jinxed.task_attempts FOR SELECT TO jinxed_definer
  USING (jinxed.caller_is_system());
CREATE POLICY agent_messages_definer_due ON jinxed.agent_messages FOR SELECT TO jinxed_definer
  USING (jinxed.caller_is_system());

ALTER FUNCTION jinxed.budget_reservations_apply() OWNER TO jinxed_definer;
ALTER FUNCTION jinxed.budgets_guard() OWNER TO jinxed_definer;
ALTER FUNCTION jinxed.scheduler_due_projects(int) OWNER TO jinxed_definer;
REVOKE CREATE ON SCHEMA jinxed FROM jinxed_definer;

REVOKE EXECUTE ON FUNCTION jinxed.budget_reservations_apply(), jinxed.budgets_guard(),
  jinxed.scheduler_due_projects(int), jinxed.tasks_guard(), jinxed.task_dependencies_acyclic(),
  jinxed.delegations_guard(), jinxed.task_attempts_guard(), jinxed.agent_messages_guard() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION jinxed.system_principal_id(), jinxed.caller_is_system(), jinxed.caller_is_worker()
  TO jinxed_app, jinxed_definer;
GRANT EXECUTE ON FUNCTION jinxed.scheduler_due_projects(int) TO jinxed_app;

-- Runtime grants (column-restricted UPDATE; append-only tables SELECT/INSERT only).
GRANT SELECT ON jinxed.task_state_transitions TO jinxed_app;
GRANT SELECT, INSERT ON jinxed.budgets, jinxed.budget_reservations, jinxed.usage_records, jinxed.tasks,
  jinxed.task_dependencies, jinxed.delegations, jinxed.task_attempts, jinxed.quarantined_results,
  jinxed.task_transitions, jinxed.outbox, jinxed.inbox_dedup, jinxed.dead_letters, jinxed.task_state_counts,
  jinxed.agent_messages, jinxed.message_receipts TO jinxed_app;
GRANT UPDATE (limit_tokens, limit_cost_micros, status, max_delegation_depth, max_subtasks, max_parallel, max_retries,
  max_runtime_seconds, version, updated_at) ON jinxed.budgets TO jinxed_app;
GRANT UPDATE (status, actual_tokens, actual_cost_micros, usage_known, settled_at, version)
  ON jinxed.budget_reservations TO jinxed_app;
GRANT UPDATE (state, failure_kind, failure_detail, attempt_count, lease_epoch, next_eligible_at, result, result_refs,
  policy_revision, version, updated_at) ON jinxed.tasks TO jinxed_app;
GRANT UPDATE (status, lease_expires_at, heartbeat_at, started_at, finished_at, failure_kind, result, version)
  ON jinxed.task_attempts TO jinxed_app;
GRANT UPDATE (status, attempts, next_attempt_at, last_error, published_at) ON jinxed.outbox TO jinxed_app;
GRANT UPDATE (resolved_at, resolved_by) ON jinxed.dead_letters TO jinxed_app;
GRANT UPDATE (n) ON jinxed.task_state_counts TO jinxed_app;
GRANT UPDATE (delivery_status, delivered_session_id, version, updated_at) ON jinxed.agent_messages TO jinxed_app;
