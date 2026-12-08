-- 0035 (Track M2.5, append-only RLS fix):
-- 1. Allow jinxed_definer to read provider_connections during worker_enroll (when caller_is_worker_gateway() is true
--    and jinxed.org_id has not been set yet).
-- 2. Add jinxed.worker_proxy_lease_check SECURITY DEFINER helper so /api/v1/worker/llm/proxy/* can validate active
--    worker leases without hitting jinxed_app RLS on jinxed.workers under WORKER_GATEWAY_PRINCIPAL_ID.

SET ROLE jinxed_owner;
SET search_path = jinxed;

DROP POLICY provider_connections_definer_read ON jinxed.provider_connections;
CREATE POLICY provider_connections_definer_read ON jinxed.provider_connections FOR SELECT TO jinxed_definer
  USING (jinxed.caller_is_worker_gateway() OR organization_id = jinxed.current_org_id());

RESET ROLE;
SET ROLE jinxed_definer;
SET search_path = jinxed;

CREATE FUNCTION jinxed.worker_proxy_lease_check(
  p_org uuid,
  p_project uuid,
  p_worker uuid,
  p_task uuid,
  p_attempt uuid,
  p_fencing bigint
) RETURNS boolean
  LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = jinxed, pg_temp AS $$
  BEGIN
    IF NOT jinxed.caller_is_worker_gateway() THEN
      RAISE EXCEPTION 'worker gateway principal required' USING ERRCODE = '42501';
    END IF;
    IF NOT jinxed.project_in_scope(p_org, p_project) THEN
      RETURN false;
    END IF;
    IF jinxed.kill_switch_engaged_internal(p_org, p_project) THEN
      RETURN false;
    END IF;
    RETURN EXISTS (
      SELECT 1
      FROM jinxed.task_attempts a
      JOIN jinxed.tasks t
        ON t.organization_id = a.organization_id AND t.project_id = a.project_id AND t.id = a.task_id
      JOIN jinxed.workers w
        ON w.organization_id = a.organization_id AND w.id = a.worker_id
      WHERE a.organization_id = p_org
        AND a.project_id = p_project
        AND a.id = p_attempt
        AND a.task_id = p_task
        AND a.fencing_token = p_fencing
        AND t.lease_epoch = a.fencing_token
        AND a.status = 'ACTIVE'
        AND a.lease_expires_at > now()
        AND t.state IN ('ASSIGNED', 'RUNNING')
        AND w.id = p_worker
        AND w.status = 'ACTIVE'
    );
  END $$;

REVOKE ALL ON FUNCTION jinxed.worker_proxy_lease_check(uuid, uuid, uuid, uuid, uuid, bigint) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION jinxed.worker_proxy_lease_check(uuid, uuid, uuid, uuid, uuid, bigint) TO jinxed_app;

RESET ROLE;
