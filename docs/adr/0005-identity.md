# ADR-0005 — Identity: OIDC for users, dev identities only in non-production, separate service principals

- Status: Accepted (production IdP is an **open operator decision**) · Date: 2026-12-02 · Spec refs: §3, §8.1, §21

## Decision

- `packages/identity` exposes an `Authenticator` port. Dev profile: header `x-jinxed-dev-user` mapped to seeded
  fictional users (issuer `jinxed-dev`). Production: OIDC (authorization code + PKCE in web, JWT validation in API,
  MFA enforced by the IdP). Production start fails closed without OIDC config and refuses dev auth.
- AuthN (who) ≠ AuthZ (what, `packages/authz`: RBAC + ABAC, membership-based visibility) ≠ Approval (a concrete
  action, Action Broker).
- Service, agent and worker identities are separate principal kinds with short-lived, scope-bound tokens; agents
  never inherit user admin rights. Worker API and webhooks use distinct auth profiles (no user-session reuse).
- Unknown/absent principal → `UNAUTHENTICATED`; out-of-scope resource → `NOT_FOUND` (no enumeration).

## Open (operator)

IdP vendor, MFA/SSO policy, membership provisioning (SCIM or manual).
