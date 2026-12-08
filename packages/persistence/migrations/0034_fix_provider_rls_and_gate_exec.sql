-- 0034 (Track M2.5, append-only fix):
-- 1. Remove jinxed.caller_is_worker_gateway() from invoker RLS read policies on provider_connections and
--    project_provider_grants (caller_is_worker_gateway is not executable by jinxed_app; worker gateway reads run
--    through SECURITY DEFINER jinxed.worker_provider_connection_get).
-- 2. Transfer ownership of jinxed.harness_task_eligible to jinxed_definer so SECURITY DEFINER triggers and
--    lease_acquire can invoke it while jinxed_app remains revoked.

SET ROLE jinxed_owner;
SET search_path = jinxed;

DROP POLICY provider_connections_read ON jinxed.provider_connections;
CREATE POLICY provider_connections_read ON jinxed.provider_connections FOR SELECT TO jinxed_app
  USING (organization_id = jinxed.current_org_id()
         AND (jinxed.caller_is_system()
              OR cardinality(COALESCE(jinxed.caller_org_roles(organization_id), '{}'::text[])) > 0));

DROP POLICY project_provider_grants_read ON jinxed.project_provider_grants;
CREATE POLICY project_provider_grants_read ON jinxed.project_provider_grants FOR SELECT TO jinxed_app
  USING (jinxed.project_in_scope(organization_id, project_id)
         AND (jinxed.caller_is_system()
              OR cardinality(COALESCE(jinxed.caller_project_roles(organization_id, project_id), '{}'::text[])) > 0
              OR jinxed.caller_org_roles(organization_id) && ARRAY['org_owner', 'org_admin']));

RESET ROLE;

ALTER FUNCTION jinxed.harness_task_eligible(text, boolean, text, text, text[], text, text)
  OWNER TO jinxed_definer;
REVOKE ALL ON FUNCTION jinxed.harness_task_eligible(text, boolean, text, text, text[], text, text)
  FROM PUBLIC;
REVOKE ALL ON FUNCTION jinxed.harness_task_eligible(text, boolean, text, text, text[], text, text)
  FROM jinxed_app;
GRANT EXECUTE ON FUNCTION jinxed.harness_task_eligible(text, boolean, text, text, text[], text, text)
  TO jinxed_definer;
