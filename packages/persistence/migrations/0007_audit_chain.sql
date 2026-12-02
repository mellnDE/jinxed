-- 0007 (WP-03): append-only, hash-chained audit store + signed checkpoint index (ADR-0009, ADR-0017).
-- Spec refs: §8.4 (append-only rights, canonical hash chain per stream, signed checkpoints, audit read role), §14.
--
-- * audit_events: one hash chain per stream. Streams: project:<project id>, org:<org id> (org-level mutations),
--   principal:<principal id> (denials of a principal that are not attributable to a visible project/org).
--   The runtime role jinxed_app may only INSERT and SELECT; UPDATE/DELETE/TRUNCATE are not granted AND are blocked by
--   triggers for every role (a superuser has to disable triggers to tamper, which `pnpm audit:verify` detects).
-- * event_hash = SHA-256(canonical JSON of the event without event_hash) is computed by @jinxed/audit. The database
--   enforces the linkage (sequence = head + 1, prev_hash = head hash) under a per-stream lock in a trigger, so
--   concurrent writers can never fork a chain.
-- * jinxed_auditor (NOLOGIN) is the audit read role (SELECT on audit tables, INSERT on checkpoints). Operators reach it
--   with SET ROLE from the admin connection (verify/checkpoint CLIs); jinxed_app is not a member.

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'jinxed_auditor') THEN
    CREATE ROLE jinxed_auditor NOLOGIN NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE NOINHERIT;
  END IF;
END $$;
GRANT jinxed_auditor TO CURRENT_USER;
GRANT USAGE ON SCHEMA jinxed TO jinxed_auditor;
-- Transient, so that ownership of the definer functions below can be transferred (revoked at the end).
GRANT CREATE ON SCHEMA jinxed TO jinxed_definer;

SET ROLE jinxed_owner;
SET search_path = jinxed;

CREATE TABLE jinxed.audit_events (
  id uuid PRIMARY KEY,
  stream text NOT NULL CHECK (stream ~ '^(project|org|principal):[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'),
  sequence bigint NOT NULL CHECK (sequence >= 1),
  organization_id uuid REFERENCES jinxed.organizations(id),
  project_id uuid,
  occurred_at timestamptz NOT NULL,
  actor_id uuid NOT NULL REFERENCES jinxed.users(id),
  action text NOT NULL CHECK (action ~ '^[a-z][a-z0-9_]*(\.[a-z0-9_]+)+$' AND length(action) <= 100),
  resource_id text NOT NULL CHECK (length(resource_id) BETWEEN 1 AND 300 AND resource_id ~ '^[A-Za-z0-9._:/@-]+$'),
  resource_version text CHECK (length(resource_version) BETWEEN 1 AND 200 AND resource_version ~ '^[A-Za-z0-9._:/@-]+$'),
  decision text NOT NULL
    CHECK (decision IN ('ALLOW', 'DENY', 'REQUIRE_APPROVAL', 'SUCCEEDED', 'FAILED', 'RECORDED')),
  reason_codes text[] NOT NULL DEFAULT '{}'
    CHECK (cardinality(reason_codes) <= 32
           AND array_to_string(reason_codes, ',') ~ '^([A-Z][A-Z0-9_]{0,99}(,[A-Z][A-Z0-9_]{0,99})*)?$'),
  correlation_id uuid,
  causation_id uuid,
  policy_revision text CHECK (length(policy_revision) BETWEEN 1 AND 200 AND policy_revision ~ '^[A-Za-z0-9._:/@-]+$'),
  payload_digest text CHECK (payload_digest ~ '^[0-9a-f]{64}$'),
  prev_hash text NOT NULL CHECK (prev_hash ~ '^[0-9a-f]{64}$'),
  event_hash text NOT NULL CHECK (event_hash ~ '^[0-9a-f]{64}$'),
  key_id text CHECK (key_id ~ '^[A-Za-z0-9._:-]{1,100}$'),
  schema_version int NOT NULL DEFAULT 1,
  UNIQUE (stream, sequence),
  -- The stream is derived from the scope columns; a row can never claim another stream.
  CHECK ((project_id IS NOT NULL AND organization_id IS NOT NULL AND stream = 'project:' || project_id::text)
      OR (project_id IS NULL AND organization_id IS NOT NULL AND stream = 'org:' || organization_id::text)
      OR (project_id IS NULL AND organization_id IS NULL AND stream = 'principal:' || actor_id::text)),
  FOREIGN KEY (organization_id, project_id) REFERENCES jinxed.projects(organization_id, id)
);
CREATE INDEX audit_events_scope_time_idx ON jinxed.audit_events (organization_id, project_id, occurred_at);
ALTER TABLE jinxed.audit_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE jinxed.audit_events FORCE ROW LEVEL SECURITY;

-- Runtime reads: project streams by project owners/admins/auditors, org streams by org owners/admins/auditors,
-- principal streams by the principal itself.
CREATE POLICY audit_events_read ON jinxed.audit_events FOR SELECT TO jinxed_app
  USING ((project_id IS NOT NULL AND jinxed.project_in_scope(organization_id, project_id)
          AND jinxed.caller_project_roles(organization_id, project_id) && ARRAY['project_owner','project_admin','auditor'])
      OR (project_id IS NULL AND organization_id IS NOT NULL AND organization_id = jinxed.current_org_id()
          AND jinxed.caller_org_roles(organization_id) && ARRAY['org_owner','org_admin','auditor'])
      OR (organization_id IS NULL AND actor_id = jinxed.current_principal_id()));
-- Runtime writes: only as the authenticated principal, only into a stream of the active scope.
CREATE POLICY audit_events_insert ON jinxed.audit_events FOR INSERT TO jinxed_app
  WITH CHECK (actor_id = jinxed.current_principal_id()
              AND ((project_id IS NOT NULL AND jinxed.project_in_scope(organization_id, project_id))
                OR (project_id IS NULL AND organization_id IS NOT NULL AND organization_id = jinxed.current_org_id())
                OR (organization_id IS NULL)));
CREATE POLICY audit_events_definer_read ON jinxed.audit_events FOR SELECT TO jinxed_definer USING (true);
CREATE POLICY audit_events_auditor_read ON jinxed.audit_events FOR SELECT TO jinxed_auditor USING (true);

-- Append-only for EVERY role (owner and superuser included): the only way around is disabling triggers, which is
-- exactly the insider tamper that the hash chain + external checkpoints detect.
CREATE FUNCTION jinxed.audit_append_only() RETURNS trigger
  LANGUAGE plpgsql SET search_path = jinxed, pg_temp AS $$
  BEGIN
    RAISE EXCEPTION '% is append-only', TG_TABLE_NAME USING ERRCODE = 'JX403';
  END $$;
CREATE TRIGGER audit_events_no_update BEFORE UPDATE OR DELETE ON jinxed.audit_events
  FOR EACH ROW EXECUTE FUNCTION jinxed.audit_append_only();
CREATE TRIGGER audit_events_no_truncate BEFORE TRUNCATE ON jinxed.audit_events
  FOR EACH STATEMENT EXECUTE FUNCTION jinxed.audit_append_only();

-- Checkpoint index (the authoritative copy is the signed object in the separate audit bucket). Operator table:
-- not project-scoped, no runtime grants; only the audit role may read and append.
CREATE TABLE jinxed.audit_checkpoints (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  stream text NOT NULL CHECK (stream ~ '^(project|org|principal):[0-9a-f-]{36}$'),
  sequence bigint NOT NULL CHECK (sequence >= 1),
  head_hash text NOT NULL CHECK (head_hash ~ '^[0-9a-f]{64}$'),
  key_id text NOT NULL CHECK (key_id ~ '^[A-Za-z0-9._:-]{1,100}$'),
  signature text NOT NULL CHECK (length(signature) <= 200),
  object_key text NOT NULL CHECK (length(object_key) <= 500),
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (stream, sequence)
);
ALTER TABLE jinxed.audit_checkpoints ENABLE ROW LEVEL SECURITY;
ALTER TABLE jinxed.audit_checkpoints FORCE ROW LEVEL SECURITY;
CREATE POLICY audit_checkpoints_auditor_read ON jinxed.audit_checkpoints FOR SELECT TO jinxed_auditor
  USING (true);
CREATE POLICY audit_checkpoints_auditor_insert ON jinxed.audit_checkpoints FOR INSERT TO jinxed_auditor
  WITH CHECK (true);
CREATE TRIGGER audit_checkpoints_no_update BEFORE UPDATE OR DELETE ON jinxed.audit_checkpoints
  FOR EACH ROW EXECUTE FUNCTION jinxed.audit_append_only();
CREATE TRIGGER audit_checkpoints_no_truncate BEFORE TRUNCATE ON jinxed.audit_checkpoints
  FOR EACH STATEMENT EXECUTE FUNCTION jinxed.audit_append_only();

GRANT SELECT, INSERT ON jinxed.audit_events TO jinxed_app;
GRANT SELECT ON jinxed.audit_events TO jinxed_definer, jinxed_auditor;
GRANT SELECT, INSERT ON jinxed.audit_checkpoints TO jinxed_auditor;
-- The auditor resolves stream ownership for reports only through the audit rows themselves.

-- Returns the head (sequence, hash) of a stream the caller may write to and takes the per-stream lock that the
-- linkage trigger takes again; the lock is held until the end of the caller's transaction.
CREATE FUNCTION jinxed.audit_stream_head(p_stream text) RETURNS TABLE (head_sequence bigint, head_hash text)
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = jinxed, pg_temp AS $$
  DECLARE
    v_kind text;
    v_id uuid;
  BEGIN
    IF p_stream IS NULL
       OR p_stream !~ '^(project|org|principal):[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' THEN
      RAISE EXCEPTION 'invalid audit stream' USING ERRCODE = 'JX422';
    END IF;
    v_kind := split_part(p_stream, ':', 1);
    v_id := split_part(p_stream, ':', 2)::uuid;
    IF jinxed.current_principal_id() IS NULL THEN
      RAISE EXCEPTION 'not found' USING ERRCODE = 'JX404';
    END IF;
    IF v_kind = 'project' AND NOT EXISTS (
         SELECT 1 FROM jinxed.projects p WHERE p.id = v_id AND jinxed.project_in_scope(p.organization_id, p.id)) THEN
      RAISE EXCEPTION 'not found' USING ERRCODE = 'JX404';
    ELSIF v_kind = 'org' AND v_id IS DISTINCT FROM jinxed.current_org_id() THEN
      RAISE EXCEPTION 'not found' USING ERRCODE = 'JX404';
    ELSIF v_kind = 'principal' AND v_id IS DISTINCT FROM jinxed.current_principal_id() THEN
      RAISE EXCEPTION 'not found' USING ERRCODE = 'JX404';
    END IF;
    PERFORM pg_advisory_xact_lock(hashtextextended('jinxed.audit:' || p_stream, 0));
    RETURN QUERY
      SELECT e.sequence, e.event_hash FROM jinxed.audit_events e
      WHERE e.stream = p_stream ORDER BY e.sequence DESC LIMIT 1;
  END $$;

-- Linkage guard (runs as the definer so that it sees the complete stream regardless of the writer's RLS view).
CREATE FUNCTION jinxed.audit_events_chain_guard() RETURNS trigger
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = jinxed, pg_temp AS $$
  DECLARE
    head record;
  BEGIN
    PERFORM pg_advisory_xact_lock(hashtextextended('jinxed.audit:' || NEW.stream, 0));
    SELECT e.sequence, e.event_hash INTO head FROM jinxed.audit_events e
      WHERE e.stream = NEW.stream ORDER BY e.sequence DESC LIMIT 1;
    IF NOT FOUND THEN
      IF NEW.sequence <> 1 OR NEW.prev_hash <> repeat('0', 64) THEN
        RAISE EXCEPTION 'audit chain linkage violated (genesis)' USING ERRCODE = 'JX409';
      END IF;
    ELSIF NEW.sequence <> head.sequence + 1 OR NEW.prev_hash <> head.event_hash THEN
      RAISE EXCEPTION 'audit chain linkage violated' USING ERRCODE = 'JX409';
    END IF;
    -- No back- or forward-dating beyond clock skew.
    IF NEW.occurred_at < now() - interval '5 minutes' OR NEW.occurred_at > now() + interval '5 minutes' THEN
      RAISE EXCEPTION 'audit event timestamp outside the allowed window' USING ERRCODE = 'JX422';
    END IF;
    RETURN NEW;
  END $$;

RESET ROLE;

ALTER FUNCTION jinxed.audit_stream_head(text) OWNER TO jinxed_definer;
ALTER FUNCTION jinxed.audit_events_chain_guard() OWNER TO jinxed_definer;
CREATE TRIGGER audit_events_chain_guard BEFORE INSERT ON jinxed.audit_events
  FOR EACH ROW EXECUTE FUNCTION jinxed.audit_events_chain_guard();
REVOKE CREATE ON SCHEMA jinxed FROM jinxed_definer;

REVOKE EXECUTE ON FUNCTION jinxed.audit_stream_head(text), jinxed.audit_events_chain_guard(),
  jinxed.audit_append_only() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION jinxed.audit_stream_head(text) TO jinxed_app;
