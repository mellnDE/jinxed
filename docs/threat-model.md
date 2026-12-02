# Threat model (living document)

Spec refs: §4 trust boundaries, §8.4 threat table. Each threat maps to controls and tests; a control without a
test is not considered implemented.

## Trust boundaries

User/API · Organization/Project · Agent/Session · Verification zone · Worker/Host · External providers/tools ·
Operator audit. Untrusted by default: agent outputs, repository files, issue/PR text, MCP/A2A responses, web
pages, tool outputs. Client-supplied project IDs are never trusted alone.

## Threats → controls → tests

| Threat                               | Controls (implemented ✔ / planned ☐)                                                                                  | Tests                                              |
| ------------------------------------ | --------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------- |
| Cross-project/agent access           | ✔ forced RLS + non-owner role + tx-local scope (ADR-0003); ☐ service AuthZ (WP-02); ☐ storage/queue/cache/SSE scoping | `bootstrap.test.ts`; T-002                         |
| Prompt injection via repo/issue/tool | ☐ untrusted marking, deterministic policy, egress deny, Action Broker                                                 | T-005                                              |
| Blind review contamination           | ☐ zone grants, immutable lock, indirect path checks                                                                   | T-012                                              |
| Privilege escalation / token theft   | ✔ dev auth refused in production; ✔ worker refuses control-plane creds; ☐ short-lived scoped tokens                   | `identity.test.ts`, `worker config.test.ts`; T-004 |
| Malicious artifacts / supply chain   | ✔ pinned images by digest, exact dependency versions, lockfile; ☐ quarantine, MIME/path checks, SBOM                  | T-019                                              |
| Fake evidence / reward hacking       | ☐ protected tests, trusted runner, no self-approval                                                                   | T-013                                              |
| Agent collusion                      | ☐ separate identities/sessions/model families, arbitration                                                            | T-011, T-012                                       |
| Replay / double execution            | ☐ webhook signatures, dedup, idempotency, fencing                                                                     | T-007, T-018                                       |
| Resource exhaustion                  | ✔ request body limit (1 MiB); ☐ quotas, runtime limits, kill switch                                                   | T-022, T-024                                       |
| Audit tamper / insider               | ☐ hash chain, signed external checkpoints (WORM sink is a production blocker, ADR-0002)                               | T-021                                              |
| Worker compromise / network          | ✔ no DB creds in worker (dependency rule + startup check); ☐ mTLS, revocation                                         | T-008, T-021                                       |
| Dangerous self-modification          | ☐ protected paths, external approval                                                                                  | T-025                                              |
| Secret leakage in logs               | ✔ structured redaction (defence in depth) + secret scan of tracked files                                              | `redact.test.ts`, `pnpm secrets:scan`              |

## Residual risks / open items

- Same-model-family review (ADR-0013).
- Local S3 backend lacks Object Lock; WORM guarantees require an operator-provided sink (ADR-0002).
