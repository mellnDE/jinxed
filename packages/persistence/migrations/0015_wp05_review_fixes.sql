-- 0015 (WP-05 review round 1): kill switch on worker writes, enrollment token list/revoke + issuer re-check at
-- redemption, server-side harness provenance. Spec refs: §7.2, §8.1, §13, §15; ADR-0020. 0014 is not edited.
--
-- * MAJOR 3: while a project's kill switch is engaged no lease is extended and no worker registers an artifact (DB
--   triggers, in addition to the gateway refusal), and ENGAGING the switch fences every unfenced ACTIVE attempt of the
--   project immediately (lease expired → the worker's next heartbeat is refused → it kills its sandbox; the tick then
--   recovers the task, and lease_acquire already refuses new leases while engaged).
-- * MAJOR 4: enrollment tokens are listable and revocable by project owners/admins (definer functions; the hash never
--   leaves the database), carry a version for If-Match, and `worker_enroll` re-checks at REDEMPTION time that the
--   issuer still holds project_owner/project_admin on every project of the token (and is still an org member).
-- * MAJOR 2: the harness a worker may run is granted by the token (admin decision; only `fake` exists in WP-05) and
--   recorded on the worker; the gateway stamps result provenance from this record, never from the worker's report.

SET ROLE jinxed_owner;
SET search_path = jinxed;

-- ---------------------------------------------------------------------------------------------------------------
-- Kill switch on the execution plane

-- The guards below must see the switch whatever scope the writing session has (a trigger may fire in any session),
-- so definer code may read every kill-switch row; the unscoped reader is NOT executable by the app role.
CREATE POLICY project_kill_switch_guard_read ON jinxed.project_kill_switch FOR SELECT TO jinxed_definer
  USING (true);
CREATE FUNCTION jinxed.kill_switch_engaged_internal(p_org uuid, p_project uuid) RETURNS boolean
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = jinxed, pg_temp AS $$
    SELECT COALESCE((SELECT k.engaged FROM jinxed.project_kill_switch k
                     WHERE k.organization_id = p_org AND k.project_id = p_project
                     ORDER BY k.revision DESC LIMIT 1), false)
  $$;
-- App-callable: only for the project in scope; NULL (callers treat it as engaged: fail closed) otherwise.
CREATE FUNCTION jinxed.kill_switch_engaged(p_org uuid, p_project uuid) RETURNS boolean
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = jinxed, pg_temp AS $$
    SELECT CASE WHEN jinxed.project_in_scope(p_org, p_project)
                THEN jinxed.kill_switch_engaged_internal(p_org, p_project) END
  $$;

-- No lease extension while engaged (heartbeat / renew), whoever holds the lease.
CREATE FUNCTION jinxed.task_attempts_kill_switch_guard() RETURNS trigger
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = jinxed, pg_temp AS $$
  BEGIN
    IF NEW.lease_expires_at > OLD.lease_expires_at
       AND jinxed.kill_switch_engaged_internal(NEW.organization_id, NEW.project_id) THEN
      RAISE EXCEPTION 'kill switch engaged: lease cannot be extended' USING ERRCODE = 'JX409';
    END IF;
    RETURN NEW;
  END $$;
CREATE TRIGGER task_attempts_kill_switch_guard BEFORE UPDATE OF lease_expires_at ON jinxed.task_attempts
  FOR EACH ROW EXECUTE FUNCTION jinxed.task_attempts_kill_switch_guard();

-- No worker output while engaged (artifact registration and new versions by worker principals).
CREATE FUNCTION jinxed.worker_output_kill_switch_guard() RETURNS trigger
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = jinxed, pg_temp AS $$
  BEGIN
    IF jinxed.caller_is_registered_worker()
       AND jinxed.kill_switch_engaged_internal(NEW.organization_id, NEW.project_id) THEN
      RAISE EXCEPTION 'kill switch engaged: worker output refused' USING ERRCODE = 'JX409';
    END IF;
    RETURN NEW;
  END $$;
CREATE TRIGGER artifacts_kill_switch_guard BEFORE INSERT ON jinxed.artifacts
  FOR EACH ROW EXECUTE FUNCTION jinxed.worker_output_kill_switch_guard();
CREATE TRIGGER artifact_versions_kill_switch_guard BEFORE INSERT ON jinxed.artifact_versions
  FOR EACH ROW EXECUTE FUNCTION jinxed.worker_output_kill_switch_guard();

-- Engaging the switch fences the project's running attempts at once (unfenced, unexpired ACTIVE attempts only).
CREATE FUNCTION jinxed.kill_switch_fence_attempts() RETURNS trigger
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = jinxed, pg_temp AS $$
  BEGIN
    IF NEW.engaged THEN
      UPDATE jinxed.task_attempts a SET lease_expires_at = now(), version = a.version + 1
        FROM jinxed.tasks t
        WHERE t.organization_id = a.organization_id AND t.project_id = a.project_id AND t.id = a.task_id
          AND a.fencing_token = t.lease_epoch
          AND a.organization_id = NEW.organization_id AND a.project_id = NEW.project_id
          AND a.status = 'ACTIVE' AND a.lease_expires_at > now();
    END IF;
    RETURN NULL;
  END $$;
CREATE TRIGGER project_kill_switch_fence AFTER INSERT ON jinxed.project_kill_switch
  FOR EACH ROW EXECUTE FUNCTION jinxed.kill_switch_fence_attempts();

-- ---------------------------------------------------------------------------------------------------------------
-- Enrollment tokens: harness grant, version, revocation metadata; workers: granted harness

ALTER TABLE jinxed.worker_enrollment_tokens
  ADD COLUMN harness text NOT NULL DEFAULT 'fake' CHECK (harness IN ('fake')),
  ADD COLUMN version int NOT NULL DEFAULT 1,
  ADD COLUMN revoked_by uuid REFERENCES jinxed.users(id);
ALTER TABLE jinxed.workers
  ADD COLUMN harness text NOT NULL DEFAULT 'fake' CHECK (harness IN ('fake'));

-- Lists the tokens covering one project (metadata only — never the hash). Project owner/admin or org owner/admin.
CREATE FUNCTION jinxed.worker_enrollment_token_list(p_org uuid, p_project uuid)
  RETURNS TABLE (o_id uuid, o_project_ids uuid[], o_sandbox_tier text, o_harness text, o_created_by uuid,
                 o_created_at timestamptz, o_expires_at timestamptz, o_used_at timestamptz, o_used_by_worker uuid,
                 o_revoked_at timestamptz, o_revoked_by uuid, o_version int)
  LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = jinxed, pg_temp AS $$
  BEGIN
    IF NOT jinxed.project_in_scope(p_org, p_project) THEN
      RAISE EXCEPTION 'not found' USING ERRCODE = 'JX404';
    END IF;
    IF NOT (jinxed.caller_is_human()
            AND (jinxed.caller_project_roles(p_org, p_project) && ARRAY['project_owner', 'project_admin']
                 OR jinxed.caller_org_roles(p_org) && ARRAY['org_owner', 'org_admin'])) THEN
      RAISE EXCEPTION 'listing enrollment tokens requires project_owner or project_admin' USING ERRCODE = 'JX403';
    END IF;
    RETURN QUERY
      SELECT t.id, t.project_ids, t.sandbox_tier, t.harness, t.created_by, t.created_at, t.expires_at, t.used_at,
             t.used_by_worker, t.revoked_at, t.revoked_by, t.version
      FROM jinxed.worker_enrollment_tokens t
      WHERE t.organization_id = p_org AND p_project = ANY (t.project_ids)
      ORDER BY t.created_at DESC, t.id
      LIMIT 200;
  END $$;

-- Revokes an unused token covering the project (If-Match version). Returns the new version.
CREATE FUNCTION jinxed.worker_enrollment_token_revoke(p_org uuid, p_project uuid, p_token uuid,
                                                      p_expected_version int) RETURNS int
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = jinxed, pg_temp AS $$
  DECLARE tok record;
  BEGIN
    IF NOT jinxed.project_in_scope(p_org, p_project) THEN
      RAISE EXCEPTION 'not found' USING ERRCODE = 'JX404';
    END IF;
    IF NOT (jinxed.caller_is_human()
            AND jinxed.caller_project_roles(p_org, p_project) && ARRAY['project_owner', 'project_admin']) THEN
      RAISE EXCEPTION 'revoking an enrollment token requires project_owner or project_admin' USING ERRCODE = 'JX403';
    END IF;
    SELECT * INTO tok FROM jinxed.worker_enrollment_tokens t
      WHERE t.organization_id = p_org AND t.id = p_token AND p_project = ANY (t.project_ids) FOR UPDATE;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'not found' USING ERRCODE = 'JX404';
    END IF;
    IF p_expected_version IS NULL OR tok.version <> p_expected_version THEN
      RAISE EXCEPTION 'stale enrollment token version' USING ERRCODE = 'JX409';
    END IF;
    IF tok.revoked_at IS NOT NULL OR tok.used_at IS NOT NULL THEN
      RAISE EXCEPTION 'enrollment token already used or revoked' USING ERRCODE = 'JX409';
    END IF;
    UPDATE jinxed.worker_enrollment_tokens
      SET revoked_at = now(), revoked_by = jinxed.current_principal_id(), version = version + 1
      WHERE id = tok.id;
    RETURN tok.version + 1;
  END $$;


GRANT SELECT ON jinxed.artifact_grants TO jinxed_definer;
CREATE POLICY artifact_grants_definer_read ON jinxed.artifact_grants FOR SELECT TO jinxed_definer
  USING (jinxed.project_in_scope(organization_id, project_id));
GRANT SELECT ON jinxed.artifact_versions TO jinxed_definer;
CREATE POLICY artifact_versions_definer_read ON jinxed.artifact_versions FOR SELECT TO jinxed_definer
  USING (jinxed.project_in_scope(organization_id, project_id));

-- MAJOR 2: which of the given artifact VERSION ids (refs `artifact:<version id>`) are outputs registered by the caller's OWN attempt (write grant bound to
-- the attempt session, granted to the caller). Works for a stale attempt too (its late result is quarantined, but
-- may still only reference its own outputs). Grants are not readable by the runtime role, hence a definer function.
CREATE FUNCTION jinxed.attempt_output_artifacts(p_org uuid, p_project uuid, p_attempt uuid, p_ids uuid[])
  RETURNS uuid[]
  LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = jinxed, pg_temp AS $$
  BEGIN
    IF NOT jinxed.project_in_scope(p_org, p_project) THEN
      RAISE EXCEPTION 'not found' USING ERRCODE = 'JX404';
    END IF;
    IF NOT EXISTS (SELECT 1 FROM jinxed.task_attempts a
                   WHERE a.organization_id = p_org AND a.project_id = p_project AND a.id = p_attempt
                     AND a.holder_id = jinxed.current_principal_id()) THEN
      RETURN '{}'::uuid[];
    END IF;
    RETURN COALESCE((SELECT array_agg(DISTINCT v.id) FROM jinxed.artifact_versions v
                     JOIN jinxed.artifact_grants g
                       ON g.organization_id = v.organization_id AND g.project_id = v.project_id
                      AND g.artifact_id = v.artifact_id
                     WHERE v.organization_id = p_org AND v.project_id = p_project AND v.id = ANY (p_ids)
                       AND g.session_id = p_attempt AND g.principal_id = jinxed.current_principal_id()
                       AND g.access = 'write'),
                    '{}'::uuid[]);
  END $$;

RESET ROLE;

-- Redemption (replaces 0014; replaced as the migration owner so the definer ownership is kept): additionally re-checks the ISSUER at redemption time — still an org member and still
-- project_owner/project_admin (unrevoked membership) of EVERY project of the token — and records the granted harness.
-- Every refusal stays the same generic JX403.
CREATE OR REPLACE FUNCTION jinxed.worker_enroll(p_token_hash text, p_name text, p_capabilities jsonb,
                                                p_session_hash text, p_session_ttl int)
  RETURNS TABLE (o_worker_id uuid, o_principal_id uuid, o_organization_id uuid, o_session_id uuid,
                 o_session_expires_at timestamptz, o_project_ids uuid[], o_sandbox_tier text)
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = jinxed, pg_temp AS $$
  DECLARE tok record; wid uuid := gen_random_uuid(); pid uuid := gen_random_uuid(); sid uuid; sexp timestamptz;
          projects uuid[];
  BEGIN
    IF NOT jinxed.caller_is_worker_gateway() THEN
      RAISE EXCEPTION 'worker gateway principal required' USING ERRCODE = '42501';
    END IF;
    IF p_name IS NULL OR p_name !~ '^[a-z0-9][a-z0-9._-]{0,62}$'
       OR p_capabilities IS NULL OR jsonb_typeof(p_capabilities) <> 'object' OR pg_column_size(p_capabilities) > 4096
       OR p_session_hash IS NULL OR p_session_hash !~ '^[0-9a-f]{64}$'
       OR p_session_ttl IS NULL OR p_session_ttl < 60 OR p_session_ttl > 86400 THEN
      RAISE EXCEPTION 'invalid enrollment request' USING ERRCODE = 'JX422';
    END IF;
    SELECT * INTO tok FROM jinxed.worker_enrollment_tokens t WHERE t.token_hash = p_token_hash FOR UPDATE;
    IF NOT FOUND OR tok.used_at IS NOT NULL OR tok.revoked_at IS NOT NULL OR tok.expires_at <= now() THEN
      RAISE EXCEPTION 'enrollment refused' USING ERRCODE = 'JX403';
    END IF;
    -- Review round 1 (MAJOR 4): the issuer's authority is re-checked now, not only at issuance.
    IF NOT EXISTS (SELECT 1 FROM jinxed.org_memberships om
                   WHERE om.organization_id = tok.organization_id AND om.user_id = tok.created_by)
       OR EXISTS (SELECT 1 FROM unnest(tok.project_ids) x
                  WHERE NOT EXISTS (SELECT 1 FROM jinxed.project_memberships pm
                                    WHERE pm.organization_id = tok.organization_id AND pm.project_id = x
                                      AND pm.user_id = tok.created_by AND pm.revoked_at IS NULL
                                      AND pm.roles && ARRAY['project_owner', 'project_admin'])) THEN
      RAISE EXCEPTION 'enrollment refused' USING ERRCODE = 'JX403';
    END IF;
    SELECT array_agg(p.id ORDER BY p.id) INTO projects FROM jinxed.projects p
      WHERE p.organization_id = tok.organization_id AND p.id = ANY (tok.project_ids)
        AND p.lifecycle NOT IN ('DELETING', 'DELETED');
    IF projects IS NULL THEN
      RAISE EXCEPTION 'enrollment refused' USING ERRCODE = 'JX403';
    END IF;
    INSERT INTO jinxed.users (id, external_subject, issuer, display_name, kind)
      VALUES (pid, 'worker:' || wid::text, 'jinxed:worker', 'worker ' || p_name, 'service');
    INSERT INTO jinxed.workers (id, organization_id, principal_id, name, sandbox_tier, harness, capabilities,
                                enrolled_by, last_heartbeat_at)
      VALUES (wid, tok.organization_id, pid, p_name, tok.sandbox_tier, tok.harness, p_capabilities, tok.created_by,
              now());
    INSERT INTO jinxed.worker_project_enrollments (organization_id, project_id, worker_id, created_by)
      SELECT tok.organization_id, x, wid, tok.created_by FROM unnest(projects) x;
    sexp := now() + make_interval(secs => p_session_ttl);
    INSERT INTO jinxed.worker_sessions (organization_id, worker_id, token_hash, expires_at, last_seen_at)
      VALUES (tok.organization_id, wid, p_session_hash, sexp, now()) RETURNING id INTO sid;
    UPDATE jinxed.worker_enrollment_tokens SET used_at = now(), used_by_worker = wid, version = version + 1
      WHERE id = tok.id;
    RETURN QUERY SELECT wid, pid, tok.organization_id, sid, sexp, projects, tok.sandbox_tier;
  END $$;

-- ---------------------------------------------------------------------------------------------------------------
-- Ownership and EXECUTE rights

ALTER FUNCTION jinxed.kill_switch_engaged_internal(uuid, uuid) OWNER TO jinxed_definer;
ALTER FUNCTION jinxed.kill_switch_engaged(uuid, uuid) OWNER TO jinxed_definer;
ALTER FUNCTION jinxed.task_attempts_kill_switch_guard() OWNER TO jinxed_definer;
ALTER FUNCTION jinxed.worker_output_kill_switch_guard() OWNER TO jinxed_definer;
ALTER FUNCTION jinxed.kill_switch_fence_attempts() OWNER TO jinxed_definer;
ALTER FUNCTION jinxed.worker_enrollment_token_list(uuid, uuid) OWNER TO jinxed_definer;
ALTER FUNCTION jinxed.worker_enrollment_token_revoke(uuid, uuid, uuid, int) OWNER TO jinxed_definer;
ALTER FUNCTION jinxed.attempt_output_artifacts(uuid, uuid, uuid, uuid[]) OWNER TO jinxed_definer;

REVOKE EXECUTE ON FUNCTION jinxed.kill_switch_engaged_internal(uuid, uuid),
  jinxed.kill_switch_engaged(uuid, uuid), jinxed.task_attempts_kill_switch_guard(),
  jinxed.worker_output_kill_switch_guard(), jinxed.kill_switch_fence_attempts(),
  jinxed.worker_enrollment_token_list(uuid, uuid), jinxed.worker_enrollment_token_revoke(uuid, uuid, uuid, int),
  jinxed.attempt_output_artifacts(uuid, uuid, uuid, uuid[]) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION jinxed.kill_switch_engaged(uuid, uuid), jinxed.worker_enrollment_token_list(uuid, uuid),
  jinxed.worker_enrollment_token_revoke(uuid, uuid, uuid, int),
  jinxed.attempt_output_artifacts(uuid, uuid, uuid, uuid[]) TO jinxed_app;
GRANT EXECUTE ON FUNCTION jinxed.kill_switch_engaged(uuid, uuid) TO jinxed_definer;
