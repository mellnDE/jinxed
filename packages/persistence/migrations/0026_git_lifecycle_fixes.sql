-- 0026 (WP-10): fixes found by the G10a integration suite. 0001–0025 are not edited (frozen); functions are
-- replaced here.
--
-- 1. git_registry_guard referenced NEW.external_id while guarding git_repositories (plpgsql resolves the field even
--    behind `TG_TABLE_NAME = … AND`): every repository UPDATE failed. Table-specific checks are now nested.
-- 2. A reconciliation stamp (last_reconciled_at) or a provider-side mirror change (default branch, visibility) no
--    longer bumps the repository version: the version is the optimistic-concurrency token of the operator-owned
--    settings and status (If-Match), not of polling.
-- 3. action_executions.executor admitted only `internal.*` / `fake.*` executors (WP-03); the injected WP-10 provider
--    executors record as `git.provider.*` (which provider served it is in the execution result: `fake: true|false`).

SET ROLE jinxed_owner;
SET search_path = jinxed;

CREATE OR REPLACE FUNCTION jinxed.git_registry_guard() RETURNS trigger
  LANGUAGE plpgsql SET search_path = jinxed, pg_temp AS $$
  BEGIN
    IF TG_OP = 'UPDATE' THEN
      IF NEW.organization_id <> OLD.organization_id OR NEW.project_id <> OLD.project_id
         OR NEW.provider <> OLD.provider OR NEW.created_by <> OLD.created_by OR NEW.created_at <> OLD.created_at THEN
        RAISE EXCEPTION 'immutable registry column' USING ERRCODE = 'JX409';
      END IF;
      IF TG_TABLE_NAME = 'git_installations' THEN
        IF NEW.external_id <> OLD.external_id THEN
          RAISE EXCEPTION 'immutable registry column' USING ERRCODE = 'JX409';
        END IF;
      ELSIF TG_TABLE_NAME = 'git_repositories' THEN
        IF NEW.provider_repo_id <> OLD.provider_repo_id OR NEW.installation_id <> OLD.installation_id THEN
          RAISE EXCEPTION 'immutable registry column' USING ERRCODE = 'JX409';
        END IF;
      END IF;
      IF OLD.status = 'revoked' AND NEW.status <> 'revoked' THEN
        RAISE EXCEPTION 'a revoked registry entry stays revoked (register again)' USING ERRCODE = 'JX409';
      END IF;
      IF TG_TABLE_NAME = 'git_repositories' THEN
        IF (to_jsonb(NEW) - ARRAY['last_reconciled_at', 'default_branch', 'visibility', 'version', 'updated_at'])
           IS DISTINCT FROM
           (to_jsonb(OLD) - ARRAY['last_reconciled_at', 'default_branch', 'visibility', 'version', 'updated_at']) THEN
          NEW.version := OLD.version + 1;
        ELSE
          NEW.version := OLD.version;
        END IF;
      ELSE
        NEW.version := OLD.version + 1;
      END IF;
      NEW.updated_at := now();
    END IF;
    RETURN NEW;
  END $$;

ALTER TABLE jinxed.action_executions DROP CONSTRAINT action_executions_executor_check;
ALTER TABLE jinxed.action_executions ADD CONSTRAINT action_executions_executor_check
  CHECK (executor ~ '^(internal|fake|git\.provider)\.[a-z0-9_.]+$');

RESET ROLE;
