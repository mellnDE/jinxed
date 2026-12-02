-- 0005 (WP-02 review fixes). Append-only follow-up to 0004.
-- 1. Membership operations serialize per project (last-owner rule safe under concurrency).
-- 2. The projects trigger mirrors the authz matrix per target lifecycle and per content column and enforces the
--    activation preconditions (valid orchestration profile + active owner) in the DB.
-- 3. EXECUTE grants are per function (explicit allowlist) instead of "ALL FUNCTIONS" + targeted revokes, and the
--    default privilege that auto-granted EXECUTE on future functions to jinxed_app is removed.

SET ROLE jinxed_owner;
SET search_path = jinxed;

-- 2. Lifecycle / role guard on projects (replaces the 0004 body; the trigger itself is unchanged).
CREATE OR REPLACE FUNCTION jinxed.projects_lifecycle_guard() RETURNS trigger
  LANGUAGE plpgsql SET search_path = jinxed, pg_temp AS $$
  DECLARE
    caller_roles text[];
  BEGIN
    IF NEW.lifecycle IS DISTINCT FROM OLD.lifecycle AND NOT (
         (OLD.lifecycle, NEW.lifecycle) IN (('DRAFT','CONFIGURED'), ('CONFIGURED','DRAFT'),
                                            ('CONFIGURED','ACTIVE'), ('ACTIVE','PAUSED'), ('PAUSED','ACTIVE'),
                                            ('DRAFT','ARCHIVED'), ('CONFIGURED','ARCHIVED'), ('PAUSED','ARCHIVED'))) THEN
      RAISE EXCEPTION 'invalid project lifecycle transition % -> %', OLD.lifecycle, NEW.lifecycle
        USING ERRCODE = 'JX409';
    END IF;
    IF OLD.lifecycle = 'ARCHIVED' THEN
      RAISE EXCEPTION 'archived project is read-only' USING ERRCODE = 'JX409';
    END IF;
    IF NEW.version <> OLD.version + 1 THEN
      RAISE EXCEPTION 'project version must increase by exactly one' USING ERRCODE = 'JX409';
    END IF;

    -- Role checks mirror ACTION_MATRIX in packages/authz (project.update / activate / resume / pause / archive /
    -- orchestration.update for configure+unconfigure).
    caller_roles := jinxed.caller_project_roles(OLD.organization_id, OLD.id);
    IF (NEW.name IS DISTINCT FROM OLD.name OR NEW.goal IS DISTINCT FROM OLD.goal)
       AND NOT caller_roles && ARRAY['project_owner','project_admin'] THEN
      RAISE EXCEPTION 'changing project content requires project_owner or project_admin' USING ERRCODE = 'JX403';
    END IF;
    IF NEW.lifecycle IS DISTINCT FROM OLD.lifecycle THEN
      IF NEW.lifecycle = 'ARCHIVED' AND NOT caller_roles && ARRAY['project_owner'] THEN
        RAISE EXCEPTION 'archiving requires project_owner' USING ERRCODE = 'JX403';
      ELSIF NEW.lifecycle = 'PAUSED'
            AND NOT caller_roles && ARRAY['project_owner','project_admin','operator'] THEN
        RAISE EXCEPTION 'pausing requires project_owner, project_admin or operator' USING ERRCODE = 'JX403';
      ELSIF NEW.lifecycle IN ('ACTIVE', 'CONFIGURED', 'DRAFT')
            AND NOT caller_roles && ARRAY['project_owner','project_admin'] THEN
        RAISE EXCEPTION 'this transition requires project_owner or project_admin' USING ERRCODE = 'JX403';
      END IF;
      -- Preconditions (spec §5.2): configure/activate/resume need a valid current profile; activate/resume also an
      -- active owner.
      IF NEW.lifecycle IN ('CONFIGURED', 'ACTIVE') AND NOT COALESCE((
           SELECT op.valid FROM jinxed.orchestration_profiles op
           WHERE op.organization_id = OLD.organization_id AND op.project_id = OLD.id
           ORDER BY op.revision DESC LIMIT 1), false) THEN
        RAISE EXCEPTION 'a valid orchestration profile is required' USING ERRCODE = 'JX409';
      END IF;
      IF NEW.lifecycle = 'ACTIVE' AND NOT EXISTS (
           SELECT 1 FROM jinxed.project_memberships m
           WHERE m.organization_id = OLD.organization_id AND m.project_id = OLD.id
             AND m.revoked_at IS NULL AND m.roles && ARRAY['project_owner']) THEN
        RAISE EXCEPTION 'an active project owner is required' USING ERRCODE = 'JX409';
      END IF;
    END IF;
    RETURN NEW;
  END $$;

RESET ROLE;

-- 1. Per-project serialization of membership management (function owned by jinxed_definer; ownership and ACL are
--    kept by CREATE OR REPLACE). VOLATILE so that statements after the lock see concurrently committed changes.
CREATE OR REPLACE FUNCTION jinxed.assert_member_manager(p_org uuid, p_project uuid, p_user uuid) RETURNS text[]
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = jinxed, pg_temp AS $$
  DECLARE caller_roles text[];
  BEGIN
    IF NOT jinxed.project_in_scope(p_org, p_project) THEN
      RAISE EXCEPTION 'not found' USING ERRCODE = 'JX404';
    END IF;
    -- All membership changes of one project run one at a time; the checks below read post-lock state.
    PERFORM pg_advisory_xact_lock(hashtextextended('jinxed.project_memberships:' || p_project::text, 0));
    SELECT m.roles INTO caller_roles FROM jinxed.project_memberships m
      WHERE m.organization_id = p_org AND m.project_id = p_project
        AND m.user_id = jinxed.current_principal_id() AND m.revoked_at IS NULL;
    IF caller_roles IS NULL OR NOT caller_roles && ARRAY['project_owner','project_admin'] THEN
      RAISE EXCEPTION 'membership management requires project_owner or project_admin' USING ERRCODE = 'JX403';
    END IF;
    IF p_user = jinxed.current_principal_id() THEN
      RAISE EXCEPTION 'principals cannot change their own membership' USING ERRCODE = 'JX403';
    END IF;
    RETURN caller_roles;
  END $$;

-- 3. Explicit EXECUTE allowlist for the runtime role.
ALTER DEFAULT PRIVILEGES FOR ROLE jinxed_owner IN SCHEMA jinxed REVOKE EXECUTE ON FUNCTIONS FROM jinxed_app;
REVOKE EXECUTE ON ALL FUNCTIONS IN SCHEMA jinxed FROM jinxed_app;
REVOKE EXECUTE ON ALL FUNCTIONS IN SCHEMA jinxed FROM PUBLIC;
GRANT EXECUTE ON FUNCTION
  jinxed.current_principal_id(),
  jinxed.current_org_id(),
  jinxed.project_in_scope(uuid, uuid),
  jinxed.caller_org_roles(uuid),
  jinxed.caller_project_roles(uuid, uuid),
  jinxed.org_has_members(uuid),
  jinxed.project_has_members(uuid, uuid),
  jinxed.resolve_principal(text, text),
  jinxed.org_project_directory(uuid, uuid),
  jinxed.add_project_member(uuid, uuid, uuid, text[]),
  jinxed.change_project_member(uuid, uuid, uuid, text[], int)
  TO jinxed_app;

-- The definer role only needs the scope/caller helpers used by its functions and the policies they trigger.
REVOKE EXECUTE ON FUNCTION jinxed.projects_lifecycle_guard(), jinxed.project_events_assign_seq() FROM jinxed_definer;
GRANT EXECUTE ON FUNCTION
  jinxed.current_principal_id(),
  jinxed.current_org_id(),
  jinxed.project_in_scope(uuid, uuid),
  jinxed.caller_org_roles(uuid),
  jinxed.caller_project_roles(uuid, uuid)
  TO jinxed_definer;
