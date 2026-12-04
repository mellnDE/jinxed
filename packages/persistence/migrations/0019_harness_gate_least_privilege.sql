-- 0019 (WP-06): least privilege for the 0018 helper predicates. They are only called from SECURITY DEFINER code
-- (the capability-gate triggers and lease_acquire, all owned by jinxed_definer), so the runtime role needs no EXECUTE
-- on them; the explicit jinxed_app EXECUTE allowlist (tests/isolation/db-guards.test.ts) stays unchanged.
-- 0018 is not edited (already applied to the development database).
REVOKE EXECUTE ON FUNCTION jinxed.harness_sensitive_role(text), jinxed.harness_label_is_fake(text),
  jinxed.harness_unverified_task_ok(text, text, text[], text, text) FROM jinxed_app;
