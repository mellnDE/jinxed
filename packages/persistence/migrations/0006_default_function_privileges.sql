-- 0006: review finding WP-02 #6 (residual). A per-schema (IN SCHEMA) default-privilege REVOKE cannot remove the
-- built-in PUBLIC EXECUTE grant on functions. A global default for jinxed_owner is required so that functions created
-- by future migrations are NOT executable by PUBLIC (and therefore not by jinxed_app) unless explicitly granted.
ALTER DEFAULT PRIVILEGES FOR ROLE jinxed_owner REVOKE EXECUTE ON FUNCTIONS FROM PUBLIC;
