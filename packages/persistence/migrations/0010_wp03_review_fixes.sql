-- 0010 (WP-03 review round 1). Spec refs: §8.3, §9.1, §14; ADR-0016, ADR-0018.
--
-- MAJOR 1: an approval must bind everything the decision at execution time depends on. Approvals now persist the
--   request classification and the approver role their obligations require (derived, not writable). Consumption
--   receives the CURRENT effective risk, classification and obligations and refuses when risk or classification
--   increased, when the current obligations are not a subset of the approved ones, or when the approver does not
--   (any longer) hold the role the current obligations require.
-- Finding 5: a principal may not hold context permissions in both the execution zone (A_EXECUTION) and the blind
--   review zone (B_BLIND) of the same project (DB-enforced; concurrent grants serialize on an advisory lock).

GRANT CREATE ON SCHEMA jinxed TO jinxed_definer;
SET ROLE jinxed_owner;
SET search_path = jinxed;

ALTER TABLE jinxed.approvals
  ADD COLUMN classification text
    CHECK (classification IN ('public', 'internal', 'confidential', 'restricted')),
  ADD COLUMN required_approver_roles text[] GENERATED ALWAYS AS (
    CASE WHEN 'EXTERNAL_APPROVAL' = ANY(obligations) THEN ARRAY['project_owner', 'project_admin']
         ELSE ARRAY['project_owner', 'project_admin', 'reviewer'] END) STORED;

-- New approvals must record their classification (rows created before 0010 keep NULL and can no longer be consumed
-- for any classified request: NULL is treated as "unknown" → fail closed in approval_consume).
DROP POLICY approvals_insert ON jinxed.approvals;
CREATE POLICY approvals_insert ON jinxed.approvals FOR INSERT TO jinxed_app
  WITH CHECK (jinxed.project_in_scope(organization_id, project_id)
              AND requested_by = jinxed.current_principal_id()
              AND status = 'requested' AND decided_by IS NULL AND revoked_by IS NULL AND consumed_at IS NULL
              AND version = 1 AND expires_at <= now() + interval '1 day'
              AND classification IS NOT NULL);

-- Roles of an arbitrary principal in a project (definer-internal helper; not executable by jinxed_app).
CREATE FUNCTION jinxed.principal_project_roles(p_org uuid, p_project uuid, p_principal uuid) RETURNS text[]
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = jinxed, pg_temp AS $$
    SELECT COALESCE((SELECT m.roles FROM jinxed.project_memberships m
                     WHERE m.organization_id = p_org AND m.project_id = p_project
                       AND m.user_id = p_principal AND m.revoked_at IS NULL), '{}'::text[])
  $$;

CREATE FUNCTION jinxed.approval_consume(p_org uuid, p_project uuid, p_id uuid, p_action text, p_resource_id text,
                                        p_resource_version text, p_payload_hash text, p_policy_revision text,
                                        p_risk_class text, p_classification text, p_obligations text[])
  RETURNS text
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = jinxed, pg_temp AS $$
  DECLARE
    a record;
    risks constant text[] := ARRAY['low', 'medium', 'high', 'critical'];
    classes constant text[] := ARRAY['public', 'internal', 'confidential', 'restricted'];
    required text[];
    approver_roles text[];
  BEGIN
    IF NOT jinxed.project_in_scope(p_org, p_project) THEN
      RETURN 'APPROVAL_NOT_FOUND';
    END IF;
    SELECT * INTO a FROM jinxed.approvals x
      WHERE x.organization_id = p_org AND x.project_id = p_project AND x.id = p_id FOR UPDATE;
    IF NOT FOUND THEN
      RETURN 'APPROVAL_NOT_FOUND';
    END IF;
    IF a.requested_by <> jinxed.current_principal_id() THEN
      RETURN 'APPROVAL_PRINCIPAL_MISMATCH';
    END IF;
    IF a.status = 'consumed' THEN
      RETURN 'APPROVAL_ALREADY_USED';
    END IF;
    IF a.status = 'revoked' THEN
      RETURN 'APPROVAL_REVOKED';
    END IF;
    IF a.status = 'denied' THEN
      RETURN 'APPROVAL_DENIED';
    END IF;
    IF a.expires_at <= now() THEN
      RETURN 'APPROVAL_EXPIRED';
    END IF;
    IF a.status <> 'approved' THEN
      RETURN 'APPROVAL_NOT_GRANTED';
    END IF;
    IF a.decided_by = jinxed.current_principal_id() THEN
      RETURN 'APPROVAL_SELF_EXECUTION';
    END IF;
    IF a.action <> p_action OR a.resource_id <> p_resource_id
       OR a.resource_version IS DISTINCT FROM p_resource_version THEN
      RETURN 'APPROVAL_RESOURCE_MISMATCH';
    END IF;
    IF a.payload_hash <> p_payload_hash THEN
      RETURN 'APPROVAL_PAYLOAD_MISMATCH';
    END IF;
    IF a.policy_revision <> p_policy_revision THEN
      RETURN 'APPROVAL_POLICY_REVISION_CHANGED';
    END IF;
    -- Unknown values fail closed (array_position NULL → comparison NULL → treated as increased).
    IF array_position(risks, p_risk_class) IS NULL
       OR array_position(risks, p_risk_class) > array_position(risks, a.risk_class) THEN
      RETURN 'APPROVAL_RISK_INCREASED';
    END IF;
    IF a.classification IS NULL OR array_position(classes, p_classification) IS NULL
       OR array_position(classes, p_classification) > array_position(classes, a.classification) THEN
      RETURN 'APPROVAL_CLASSIFICATION_INCREASED';
    END IF;
    IF p_obligations IS NULL OR NOT (p_obligations <@ a.obligations) THEN
      RETURN 'APPROVAL_OBLIGATIONS_CHANGED';
    END IF;
    required := CASE WHEN 'EXTERNAL_APPROVAL' = ANY(p_obligations) THEN ARRAY['project_owner', 'project_admin']
                     ELSE ARRAY['project_owner', 'project_admin', 'reviewer'] END;
    approver_roles := jinxed.principal_project_roles(p_org, p_project, a.decided_by);
    IF NOT (approver_roles && required) OR NOT (approver_roles && a.required_approver_roles) THEN
      RETURN 'APPROVAL_APPROVER_ROLE_INSUFFICIENT';
    END IF;
    UPDATE jinxed.approvals x SET status = 'consumed', consumed_at = now(), version = x.version + 1
      WHERE x.organization_id = p_org AND x.project_id = p_project AND x.id = p_id;
    RETURN 'OK';
  END $$;

-- ---------------------------------------------------------------------------------------------------------------
-- Finding 5: A_EXECUTION / B_BLIND exclusivity per (project, principal).
CREATE FUNCTION jinxed.context_permission_zone_guard() RETURNS trigger
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = jinxed, pg_temp AS $$
  DECLARE z text; opposite text;
  BEGIN
    SELECT c.zone INTO z FROM jinxed.contexts c
      WHERE c.organization_id = NEW.organization_id AND c.project_id = NEW.project_id AND c.id = NEW.context_id;
    IF z IS NULL THEN
      RAISE EXCEPTION 'not found' USING ERRCODE = 'JX404';
    END IF;
    opposite := CASE z WHEN 'A_EXECUTION' THEN 'B_BLIND' WHEN 'B_BLIND' THEN 'A_EXECUTION' END;
    IF opposite IS NULL THEN
      RETURN NEW;
    END IF;
    PERFORM pg_advisory_xact_lock(hashtextextended(
      'ctxzone:' || NEW.organization_id::text || ':' || NEW.project_id::text || ':' || NEW.principal_id::text, 0));
    IF EXISTS (
      SELECT 1 FROM jinxed.context_permissions p JOIN jinxed.contexts c
        ON c.organization_id = p.organization_id AND c.project_id = p.project_id AND c.id = p.context_id
      WHERE p.organization_id = NEW.organization_id AND p.project_id = NEW.project_id
        AND p.principal_id = NEW.principal_id AND p.revoked_at IS NULL
        AND (p.expires_at IS NULL OR p.expires_at > now()) AND c.zone = opposite) THEN
      RAISE EXCEPTION 'principal already holds a permission in zone % of this project', opposite
        USING ERRCODE = 'JX409';
    END IF;
    RETURN NEW;
  END $$;

CREATE TRIGGER context_permissions_zone_guard BEFORE INSERT ON jinxed.context_permissions
  FOR EACH ROW EXECUTE FUNCTION jinxed.context_permission_zone_guard();

RESET ROLE;

-- approval_decide now uses the persisted required approver roles (same rule as before, single source). Replaced as
-- the migration user because the function is owned by jinxed_definer (owner and grants are kept).
CREATE OR REPLACE FUNCTION jinxed.approval_decide(p_org uuid, p_project uuid, p_id uuid, p_approve boolean,
                                                  p_expected_version int, p_note text)
  RETURNS int
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = jinxed, pg_temp AS $$
  DECLARE a record; roles text[];
  BEGIN
    IF NOT jinxed.project_in_scope(p_org, p_project) THEN
      RAISE EXCEPTION 'not found' USING ERRCODE = 'JX404';
    END IF;
    SELECT * INTO a FROM jinxed.approvals x
      WHERE x.organization_id = p_org AND x.project_id = p_project AND x.id = p_id FOR UPDATE;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'not found' USING ERRCODE = 'JX404';
    END IF;
    IF NOT jinxed.caller_is_human() THEN
      RAISE EXCEPTION 'only human principals may decide approvals' USING ERRCODE = 'JX403';
    END IF;
    roles := jinxed.caller_project_roles(p_org, p_project);
    IF NOT roles && ARRAY['project_owner','project_admin','reviewer'] THEN
      RAISE EXCEPTION 'deciding approvals requires project_owner, project_admin or reviewer' USING ERRCODE = 'JX403';
    END IF;
    IF NOT roles && a.required_approver_roles THEN
      RAISE EXCEPTION 'external approval requires project_owner or project_admin' USING ERRCODE = 'JX403';
    END IF;
    IF a.requested_by = jinxed.current_principal_id() THEN
      RAISE EXCEPTION 'self-approval is not permitted' USING ERRCODE = 'JX403';
    END IF;
    IF a.version <> p_expected_version THEN
      RAISE EXCEPTION 'stale approval version' USING ERRCODE = 'JX409';
    END IF;
    IF a.status <> 'requested' THEN
      RAISE EXCEPTION 'approval is not pending' USING ERRCODE = 'JX409';
    END IF;
    IF a.expires_at <= now() THEN
      RAISE EXCEPTION 'approval expired' USING ERRCODE = 'JX409';
    END IF;
    UPDATE jinxed.approvals x
      SET status = CASE WHEN p_approve THEN 'approved' ELSE 'denied' END,
          decided_by = jinxed.current_principal_id(), decided_at = now(),
          decision_note = left(p_note, 500), version = x.version + 1
      WHERE x.organization_id = p_org AND x.project_id = p_project AND x.id = p_id;
    RETURN a.version + 1;
  END $$;

-- The old 8-argument consume (no risk/classification/obligation binding) is removed.
DROP FUNCTION jinxed.approval_consume(uuid, uuid, uuid, text, text, text, text, text);

GRANT SELECT ON jinxed.contexts, jinxed.context_permissions TO jinxed_definer;
CREATE POLICY contexts_definer_read ON jinxed.contexts FOR SELECT TO jinxed_definer
  USING (jinxed.project_in_scope(organization_id, project_id));
CREATE POLICY context_permissions_definer_read ON jinxed.context_permissions FOR SELECT TO jinxed_definer
  USING (jinxed.project_in_scope(organization_id, project_id));

ALTER FUNCTION jinxed.principal_project_roles(uuid, uuid, uuid) OWNER TO jinxed_definer;
ALTER FUNCTION jinxed.approval_consume(uuid, uuid, uuid, text, text, text, text, text, text, text, text[])
  OWNER TO jinxed_definer;
ALTER FUNCTION jinxed.context_permission_zone_guard() OWNER TO jinxed_definer;
REVOKE CREATE ON SCHEMA jinxed FROM jinxed_definer;

REVOKE EXECUTE ON FUNCTION jinxed.principal_project_roles(uuid, uuid, uuid) FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION jinxed.context_permission_zone_guard() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION jinxed.principal_project_roles(uuid, uuid, uuid) TO jinxed_definer;
GRANT EXECUTE ON FUNCTION
  jinxed.approval_consume(uuid, uuid, uuid, text, text, text, text, text, text, text, text[])
  TO jinxed_app;
