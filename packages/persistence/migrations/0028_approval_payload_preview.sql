-- 0028 (WP-09 review round 1, M1). 0001–0027 are frozen.
--
-- An approver must see WHAT they approve, not only its hash. Governance requests (autonomy / policy changes, whose
-- payloads carry no secrets) store the canonical payload as `payload_preview` on the approval at request time. The
-- API returns it only when it re-hashes (canonical JSON, SHA-256) to the bound `payload_hash`, so the preview can
-- never describe a different action than the one the approval authorizes. Other actions keep NULL (their payloads
-- may carry untrusted or sensitive content): the UI says so and shows the hash only.
-- The column is written once by the INSERT (table-level INSERT grant of 0008); neither jinxed_app nor
-- jinxed_definer has UPDATE on it.

SET ROLE jinxed_owner;
SET search_path = jinxed;

ALTER TABLE jinxed.approvals
  ADD COLUMN payload_preview jsonb
    CHECK (payload_preview IS NULL
           OR (jsonb_typeof(payload_preview) = 'object' AND pg_column_size(payload_preview) <= 8192));

RESET ROLE;
