-- 0013 (WP-04 review round 2). Spec refs: §7.1, §7.2, §13; ADR-0004, ADR-0015, ADR-0019.
--
-- MAJOR 1 (a lease holder could block lease-taking in its project indefinitely): a holder moved its task
--   ASSIGNED -> RECOVERING -> QUEUED while its attempt stayed ACTIVE and kept extending it; lease_acquire then kept
--   picking that task (23505 on task_attempts_one_active) and the tick never cleaned it up. RUNNING -> VERIFYING
--   without finishing the attempt left an ACTIVE attempt on a COMPLETED task, occupying a max_parallel slot forever.
--   Now:
--   * a task leaving ASSIGNED/RUNNING ends its ACTIVE attempt IN THE DATABASE (tasks_after_state, definer trigger):
--     VERIFYING/WAITING -> SUCCEEDED (result copied), CANCELLED -> CANCELLED, TIMED_OUT -> TIMED_OUT, fenced (epoch
--     moved on) -> LOST, otherwise FAILED with the task's failure kind;
--   * attempts stay ACTIVE only while their task is ASSIGNED/RUNNING; a non-engine caller cannot end an unfenced
--     attempt of a running task by itself (it ends with the task transition), cannot touch an attempt of a task that
--     is no longer ASSIGNED/RUNNING, and cannot extend a lease past attempt start + task timeout or the deadline
--     (total lifetime cap, in addition to the 1 h per-extension cap of 0012);
--   * the holder's RECOVERING -> QUEUED edge exists only in the SAME transaction that ended its attempt (the engine's
--     failure report); afterwards the holder has no lease and no edge;
--   * lease_acquire skips tasks that already have an ACTIVE attempt and counts max_parallel only over attempts of
--     ASSIGNED/RUNNING tasks; the scheduler sees orphaned ACTIVE attempts as due work (the tick ends them LOST).
-- MINOR 2: entering a settled state (COMPLETED/CANCELLED/FAILED/TIMED_OUT) settles the subtree from the same trigger,
--   whoever made the change (a direct DB cancel no longer leaks children or budgets); CANCELLED/TIMED_OUT always
--   bump the fencing epoch.
-- MINOR 3: tasks_guard enforces the retry rules (manually retryable failure kind, attempt limit, deadline) on every
--   FAILED/TIMED_OUT/BLOCKED -> READY change, not only the engine.

SET ROLE jinxed_owner;
SET search_path = jinxed;

-- ---------------------------------------------------------------------------------------------------------------
-- tasks guard (replaces 0012): unchanged checks + same-transaction requeue edge, retry rules, fence on cancel/timeout.
CREATE OR REPLACE FUNCTION jinxed.tasks_guard() RETURNS trigger
  LANGUAGE plpgsql SET search_path = jinxed, pg_temp AS $$
  DECLARE ob record; nb record;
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
       OR NEW.classification <> OLD.classification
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
    -- MINOR 3: retry eligibility (mirrors @jinxed/domain MANUALLY_RETRYABLE and TaskEngine.retry) for every caller.
    IF OLD.state IN ('FAILED', 'TIMED_OUT', 'BLOCKED') AND NEW.state = 'READY'
       AND NOT ((OLD.failure_kind IS NULL
                 OR OLD.failure_kind IN ('TRANSIENT', 'TIMEOUT', 'LEASE_LOST', 'DEPENDENCY_FAILED', 'INTERNAL'))
                AND OLD.attempt_count <= OLD.max_retries AND OLD.deadline_at > now()
                AND NEW.failure_kind IS NULL) THEN
      RAISE EXCEPTION 'task is not eligible for a retry' USING ERRCODE = 'JX409';
    END IF;
    IF NEW.budget_id <> OLD.budget_id THEN
      SELECT b.status, b.parent_budget_id INTO ob FROM jinxed.budgets b
        WHERE b.organization_id = OLD.organization_id AND b.project_id = OLD.project_id AND b.id = OLD.budget_id;
      SELECT b.status, b.parent_budget_id INTO nb FROM jinxed.budgets b
        WHERE b.organization_id = NEW.organization_id AND b.project_id = NEW.project_id AND b.id = NEW.budget_id;
      IF NOT (OLD.state IN ('FAILED', 'TIMED_OUT') AND NEW.state = 'READY' AND ob.status = 'CLOSED'
              AND nb.status = 'OPEN' AND nb.parent_budget_id IS NOT DISTINCT FROM ob.parent_budget_id) THEN
        RAISE EXCEPTION 'task budget can only be replaced by a fresh budget on retry' USING ERRCODE = 'JX409';
      END IF;
    END IF;
    IF current_user = 'jinxed_definer' OR jinxed.caller_is_system() THEN
      NULL; -- engine / system path (all guarded above)
    ELSIF jinxed.caller_holds_lease(OLD.organization_id, OLD.project_id, OLD.id) THEN
      -- the current lease holder: only its own attempt's outcome, never fencing/accounting columns. Every edge
      -- leaves ASSIGNED/RUNNING, so the attempt ends with it (tasks_after_state).
      IF NEW.lease_epoch <> OLD.lease_epoch OR NEW.attempt_count <> OLD.attempt_count
         OR NEW.budget_id <> OLD.budget_id OR NEW.policy_revision IS DISTINCT FROM OLD.policy_revision
         OR NEW.result_refs <> OLD.result_refs OR NEW.next_eligible_at < OLD.next_eligible_at
         OR NOT ((OLD.state = 'ASSIGNED' AND NEW.state IN ('RUNNING', 'RECOVERING', 'FAILED'))
              OR (OLD.state = 'RUNNING' AND NEW.state IN ('VERIFYING', 'WAITING', 'RECOVERING', 'BLOCKED', 'FAILED')))
         OR (NEW.result IS DISTINCT FROM OLD.result AND NEW.state <> 'VERIFYING') THEN
        RAISE EXCEPTION 'lease holder may not make this task change' USING ERRCODE = '42501';
      END IF;
    ELSIF OLD.state = 'RECOVERING' AND NEW.state = 'QUEUED' AND EXISTS (
            -- the holder's own failure report, in the SAME transaction that ended its (unfenced) attempt
            SELECT 1 FROM jinxed.task_attempts a
            WHERE a.organization_id = OLD.organization_id AND a.project_id = OLD.project_id AND a.task_id = OLD.id
              AND a.attempt_no = OLD.attempt_count AND a.holder_id = jinxed.current_principal_id()
              AND a.fencing_token = OLD.lease_epoch AND a.status = 'FAILED' AND a.finished_at = now()) THEN
      IF NEW.lease_epoch <> OLD.lease_epoch OR NEW.attempt_count <> OLD.attempt_count
         OR NEW.budget_id <> OLD.budget_id OR NEW.policy_revision IS DISTINCT FROM OLD.policy_revision
         OR NEW.result_refs <> OLD.result_refs OR NEW.result IS DISTINCT FROM OLD.result
         OR NEW.next_eligible_at < OLD.next_eligible_at
         OR NEW.failure_kind IS DISTINCT FROM OLD.failure_kind THEN
        RAISE EXCEPTION 'lease holder may not make this task change' USING ERRCODE = '42501';
      END IF;
    ELSIF jinxed.caller_is_task_writer(OLD.organization_id, OLD.project_id) THEN
      -- human control plane: submit, cancel (with epoch bump), retry
      IF NEW.attempt_count <> OLD.attempt_count OR NEW.result IS DISTINCT FROM OLD.result
         OR NEW.result_refs <> OLD.result_refs OR NEW.next_eligible_at <> OLD.next_eligible_at
         OR NEW.policy_revision IS DISTINCT FROM OLD.policy_revision
         OR (NEW.lease_epoch <> OLD.lease_epoch AND NEW.state <> 'CANCELLED')
         OR (NEW.failure_kind IS NOT NULL AND NEW.failure_kind IS DISTINCT FROM OLD.failure_kind)
         OR NOT ((OLD.state = 'DRAFT' AND NEW.state = 'READY') OR NEW.state = 'CANCELLED'
              OR (OLD.state IN ('FAILED', 'TIMED_OUT', 'BLOCKED') AND NEW.state = 'READY')) THEN
        RAISE EXCEPTION 'task writers may only submit, cancel or retry' USING ERRCODE = '42501';
      END IF;
    ELSE
      RAISE EXCEPTION 'task update requires the engine, a valid lease or a task writer role'
        USING ERRCODE = '42501';
    END IF;
    -- MINOR 2: cancelling or timing out always fences the current holder, whoever made the change.
    IF NEW.state IN ('CANCELLED', 'TIMED_OUT') AND OLD.state <> NEW.state AND NEW.lease_epoch = OLD.lease_epoch THEN
      NEW.lease_epoch := OLD.lease_epoch + 1;
    END IF;
    NEW.updated_at := now();
    RETURN NEW;
  END $$;

-- attempts guard (replaces 0012): ACTIVE only while the task runs; total lease lifetime capped.
CREATE OR REPLACE FUNCTION jinxed.task_attempts_guard() RETURNS trigger
  LANGUAGE plpgsql SET search_path = jinxed, pg_temp AS $$
  DECLARE t record;
  BEGIN
    IF OLD.status <> 'ACTIVE' THEN
      RAISE EXCEPTION 'attempt is finished' USING ERRCODE = 'JX409';
    END IF;
    IF NEW.version <> OLD.version + 1 OR NEW.fencing_token <> OLD.fencing_token OR NEW.holder_id <> OLD.holder_id
       OR NEW.task_id <> OLD.task_id OR NEW.attempt_no <> OLD.attempt_no
       OR NEW.granted_actions <> OLD.granted_actions OR NEW.created_at <> OLD.created_at THEN
      RAISE EXCEPTION 'immutable attempt column changed' USING ERRCODE = 'JX409';
    END IF;
    SELECT x.lease_epoch, x.state, x.timeout_seconds, x.deadline_at INTO t FROM jinxed.tasks x
      WHERE x.organization_id = NEW.organization_id AND x.project_id = NEW.project_id AND x.id = NEW.task_id;
    IF NEW.status NOT IN ('LOST', 'CANCELLED', 'TIMED_OUT') AND t.lease_epoch IS DISTINCT FROM OLD.fencing_token THEN
      RAISE EXCEPTION 'stale fencing token' USING ERRCODE = 'JX409';
    END IF;
    IF current_user <> 'jinxed_definer' AND NOT jinxed.caller_is_system() THEN
      IF OLD.holder_id IS DISTINCT FROM jinxed.current_principal_id()
         AND (NEW.status NOT IN ('LOST', 'CANCELLED', 'TIMED_OUT') OR t.lease_epoch IS NOT DISTINCT FROM OLD.fencing_token) THEN
        RAISE EXCEPTION 'only the holder writes an attempt; others may only close a fenced one'
          USING ERRCODE = '42501';
      END IF;
      IF t.state IS DISTINCT FROM 'ASSIGNED' AND t.state IS DISTINCT FROM 'RUNNING'
         AND t.lease_epoch IS NOT DISTINCT FROM OLD.fencing_token THEN
        RAISE EXCEPTION 'attempt of a task that is no longer running' USING ERRCODE = 'JX409';
      END IF;
      IF NEW.status <> 'ACTIVE' AND t.lease_epoch IS NOT DISTINCT FROM OLD.fencing_token THEN
        RAISE EXCEPTION 'an unfenced attempt ends only with its task transition' USING ERRCODE = 'JX409';
      END IF;
      IF NEW.lease_expires_at > now() + interval '3600 seconds' THEN
        RAISE EXCEPTION 'lease extension too long' USING ERRCODE = 'JX409';
      END IF;
      IF NEW.lease_expires_at > OLD.lease_expires_at
         AND (NEW.lease_expires_at > OLD.created_at + make_interval(secs => t.timeout_seconds)
              OR NEW.lease_expires_at > t.deadline_at) THEN
        RAISE EXCEPTION 'lease lifetime exceeds the task timeout or deadline' USING ERRCODE = 'JX409';
      END IF;
    END IF;
    RETURN NEW;
  END $$;

RESET ROLE;

-- ---------------------------------------------------------------------------------------------------------------
-- MAJOR 1 + MINOR 2: after every state change (definer; owned by jinxed_definer below).
CREATE FUNCTION jinxed.tasks_after_state() RETURNS trigger
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = jinxed, pg_temp AS $$
  BEGIN
    IF NEW.state = OLD.state THEN RETURN NULL; END IF;
    IF OLD.state IN ('ASSIGNED', 'RUNNING') AND NEW.state NOT IN ('ASSIGNED', 'RUNNING') THEN
      UPDATE jinxed.task_attempts a
        SET status = CASE WHEN NEW.state = 'CANCELLED' THEN 'CANCELLED'
                          WHEN NEW.state = 'TIMED_OUT' THEN 'TIMED_OUT'
                          WHEN a.fencing_token <> NEW.lease_epoch THEN 'LOST'
                          WHEN NEW.state IN ('VERIFYING', 'WAITING') THEN 'SUCCEEDED'
                          ELSE 'FAILED' END,
            failure_kind = CASE WHEN NEW.state = 'CANCELLED' THEN NULL
                                WHEN NEW.state = 'TIMED_OUT' THEN 'TIMEOUT'
                                WHEN a.fencing_token <> NEW.lease_epoch THEN 'LEASE_LOST'
                                WHEN NEW.state IN ('VERIFYING', 'WAITING') THEN NULL
                                ELSE NEW.failure_kind END,
            result = CASE WHEN NEW.state = 'VERIFYING' AND a.fencing_token = NEW.lease_epoch THEN NEW.result
                          ELSE a.result END,
            finished_at = now(), version = a.version + 1
        WHERE a.organization_id = NEW.organization_id AND a.project_id = NEW.project_id AND a.task_id = NEW.id
          AND a.status = 'ACTIVE';
    END IF;
    IF NEW.state IN ('COMPLETED', 'CANCELLED', 'FAILED', 'TIMED_OUT') THEN
      PERFORM jinxed.task_close_subtree(NEW.organization_id, NEW.project_id, NEW.id);
    END IF;
    RETURN NULL;
  END $$;
-- named after tasks_history so the parent's transition event precedes its children's (AFTER triggers fire by name)
CREATE TRIGGER tasks_settle_after AFTER UPDATE OF state ON jinxed.tasks
  FOR EACH ROW EXECUTE FUNCTION jinxed.tasks_after_state();

-- d. lease claim (replaces 0012): skips tasks with an ACTIVE attempt; max_parallel counts running attempts only.
CREATE OR REPLACE FUNCTION jinxed.lease_acquire(p_org uuid, p_project uuid, p_task uuid, p_ttl_seconds int)
  RETURNS TABLE (o_task_id uuid, o_attempt_id uuid, o_attempt_no int, o_fencing_token bigint,
                 o_expires_at timestamptz, o_granted_actions text[])
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = jinxed, pg_temp AS $$
  DECLARE root record; n int; cand uuid; t record; a record; engaged boolean;
  BEGIN
    IF NOT jinxed.project_in_scope(p_org, p_project) THEN
      RAISE EXCEPTION 'not found' USING ERRCODE = 'JX404';
    END IF;
    IF NOT (jinxed.caller_is_worker() OR jinxed.caller_is_system()) THEN
      RAISE EXCEPTION 'lease acquisition requires a worker or the system principal' USING ERRCODE = '42501';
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
        AND b.status = 'OPEN' AND b.limit_tokens - b.reserved_tokens - b.consumed_tokens > 0
        AND (b.limit_cost_micros = 0 OR b.limit_cost_micros - b.reserved_cost_micros - b.consumed_cost_micros > 0)
        AND NOT EXISTS (SELECT 1 FROM jinxed.task_attempts z
                        WHERE z.organization_id = x.organization_id AND z.project_id = x.project_id
                          AND z.task_id = x.id AND z.status = 'ACTIVE')
      ORDER BY x.priority DESC, x.created_at, x.id LIMIT 1 FOR UPDATE OF x SKIP LOCKED;
    IF cand IS NULL THEN RETURN; END IF;
    UPDATE jinxed.tasks SET state = 'ASSIGNED', transition_reason = 'LEASE_ACQUIRED', lease_epoch = lease_epoch + 1,
                            attempt_count = attempt_count + 1, version = version + 1
      WHERE organization_id = p_org AND project_id = p_project AND id = cand
      RETURNING id, lease_epoch, attempt_count, requested_capabilities INTO t;
    INSERT INTO jinxed.task_attempts (organization_id, project_id, task_id, attempt_no, holder_id, fencing_token,
                                      granted_actions, lease_expires_at)
    VALUES (p_org, p_project, t.id, t.attempt_count, jinxed.current_principal_id(), t.lease_epoch,
            t.requested_capabilities, now() + make_interval(secs => p_ttl_seconds))
    RETURNING id, lease_expires_at INTO a;
    RETURN QUERY SELECT t.id, a.id, t.attempt_count, t.lease_epoch, a.lease_expires_at, t.requested_capabilities;
  END $$;

-- Due work also includes ACTIVE attempts orphaned on tasks that no longer run or whose epoch moved on.
CREATE OR REPLACE FUNCTION jinxed.scheduler_due_projects(p_limit int)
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
             OR (t.state IN ('VERIFYING', 'ACCEPTED') AND NOT EXISTS (
                   SELECT 1 FROM jinxed.tasks c
                   WHERE c.organization_id = t.organization_id AND c.project_id = t.project_id
                     AND c.parent_task_id = t.id AND c.required
                     AND c.state <> ALL (CASE WHEN t.state = 'VERIFYING' THEN ARRAY['ACCEPTED', 'COMPLETED']
                                              ELSE ARRAY['COMPLETED'] END)))
             OR (t.state = 'QUEUED' AND EXISTS (
                   SELECT 1 FROM jinxed.budgets b
                   WHERE b.organization_id = t.organization_id AND b.project_id = t.project_id AND b.id = t.budget_id
                     AND (b.status <> 'OPEN' OR b.limit_tokens - b.reserved_tokens - b.consumed_tokens <= 0
                          OR (b.limit_cost_micros > 0
                              AND b.limit_cost_micros - b.reserved_cost_micros - b.consumed_cost_micros <= 0))))
        UNION
        SELECT a.organization_id, a.project_id FROM jinxed.task_attempts a JOIN jinxed.tasks t
            ON t.organization_id = a.organization_id AND t.project_id = a.project_id AND t.id = a.task_id
          WHERE a.status = 'ACTIVE'
            AND (a.lease_expires_at <= now() OR t.state NOT IN ('ASSIGNED', 'RUNNING')
                 OR a.fencing_token <> t.lease_epoch)
        UNION
        SELECT m.organization_id, m.project_id FROM jinxed.agent_messages m
          WHERE m.delivery_status IN ('QUEUED', 'DELIVERED', 'NATIVE_ACCEPTED') AND m.expires_at <= now()
      ) d
      ORDER BY 1, 2
      LIMIT GREATEST(1, LEAST(p_limit, 1000));
  END $$;

-- ---------------------------------------------------------------------------------------------------------------
-- Definer rights for ending attempts with their outcome.
GRANT UPDATE (failure_kind, result) ON jinxed.task_attempts TO jinxed_definer;
GRANT CREATE ON SCHEMA jinxed TO jinxed_definer;
ALTER FUNCTION jinxed.tasks_after_state() OWNER TO jinxed_definer;
REVOKE CREATE ON SCHEMA jinxed FROM jinxed_definer;
REVOKE EXECUTE ON FUNCTION jinxed.tasks_after_state() FROM PUBLIC;
