# ADR-0007 — Secret broker

- Status: Accepted (production backend is an **open operator decision**) · Date: 2026-12-02 · Spec refs: §3, §8.1

- `packages/secret-broker` port: `resolve(ref, purpose, scope)` returns short-lived, scope-bound material only to
  trusted gateways (Action Broker, Git gateway), never to prompts, tasks, logs, artifacts or UI.
- DB stores only secret references (`secret_ref` ids). Dev: `FakeSecretBroker` with synthetic values containing a
  canary marker for leak tests. Production configuration without a real backend fails closed.
- Rotation/revocation are part of the port; incident revoke runbook required before G12.
