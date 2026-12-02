-- 0003: review re-verification finding #1 (residual). The runtime role may not change membership roles or
-- identity-binding user columns directly. Role changes become an explicit, authorized operation (WP-02).
SET ROLE jinxed_owner;
SET search_path = jinxed;
REVOKE UPDATE ON jinxed.org_memberships FROM jinxed_app;
REVOKE UPDATE ON jinxed.project_memberships FROM jinxed_app;
REVOKE UPDATE ON jinxed.users FROM jinxed_app;
GRANT UPDATE (display_name, email) ON jinxed.users TO jinxed_app;
RESET ROLE;
