-- 0002: fix review finding WP-00 #1 (self-enrollment via implicit WITH CHECK) and tighten grants.
-- SELECT may see own memberships; INSERT/UPDATE are allowed ONLY inside the active trusted scope.
SET ROLE jinxed_owner;
SET search_path = jinxed;

DROP POLICY org_memberships_self ON jinxed.org_memberships;
CREATE POLICY org_memberships_read ON jinxed.org_memberships FOR SELECT
  USING (user_id = jinxed.current_principal_id() OR organization_id = jinxed.current_org_id());
CREATE POLICY org_memberships_insert ON jinxed.org_memberships FOR INSERT
  WITH CHECK (organization_id = jinxed.current_org_id());
CREATE POLICY org_memberships_update ON jinxed.org_memberships FOR UPDATE
  USING (organization_id = jinxed.current_org_id())
  WITH CHECK (organization_id = jinxed.current_org_id());

DROP POLICY project_memberships_scope ON jinxed.project_memberships;
CREATE POLICY project_memberships_read ON jinxed.project_memberships FOR SELECT
  USING (user_id = jinxed.current_principal_id() OR jinxed.project_in_scope(organization_id, project_id));
CREATE POLICY project_memberships_insert ON jinxed.project_memberships FOR INSERT
  WITH CHECK (jinxed.project_in_scope(organization_id, project_id));
CREATE POLICY project_memberships_update ON jinxed.project_memberships FOR UPDATE
  USING (jinxed.project_in_scope(organization_id, project_id))
  WITH CHECK (jinxed.project_in_scope(organization_id, project_id));

-- organizations: members may read; writes only for the org in active scope.
DROP POLICY organizations_member ON jinxed.organizations;
CREATE POLICY organizations_read ON jinxed.organizations FOR SELECT
  USING (id = jinxed.current_org_id()
         OR EXISTS (SELECT 1 FROM jinxed.org_memberships m
                    WHERE m.organization_id = organizations.id AND m.user_id = jinxed.current_principal_id()));
CREATE POLICY organizations_write ON jinxed.organizations FOR INSERT WITH CHECK (id = jinxed.current_org_id());
CREATE POLICY organizations_update ON jinxed.organizations FOR UPDATE
  USING (id = jinxed.current_org_id()) WITH CHECK (id = jinxed.current_org_id());

-- users: read self + org co-members; writes only for the principal's own row.
DROP POLICY users_visible ON jinxed.users;
CREATE POLICY users_read ON jinxed.users FOR SELECT
  USING (id = jinxed.current_principal_id()
         OR EXISTS (SELECT 1 FROM jinxed.org_memberships m
                    WHERE m.user_id = users.id AND m.organization_id = jinxed.current_org_id()));
CREATE POLICY users_insert ON jinxed.users FOR INSERT WITH CHECK (id = jinxed.current_principal_id());
CREATE POLICY users_update ON jinxed.users FOR UPDATE
  USING (id = jinxed.current_principal_id()) WITH CHECK (id = jinxed.current_principal_id());

-- Function EXECUTE must not be PUBLIC; future objects get no implicit PUBLIC grants.
REVOKE EXECUTE ON ALL FUNCTIONS IN SCHEMA jinxed FROM PUBLIC;
GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA jinxed TO jinxed_app;
ALTER DEFAULT PRIVILEGES FOR ROLE jinxed_owner IN SCHEMA jinxed REVOKE EXECUTE ON FUNCTIONS FROM PUBLIC;
ALTER DEFAULT PRIVILEGES FOR ROLE jinxed_owner IN SCHEMA jinxed GRANT EXECUTE ON FUNCTIONS TO jinxed_app;
-- Memberships are never hard-deleted by the runtime (soft lifecycle / audit); no DELETE grant exists.
RESET ROLE;
