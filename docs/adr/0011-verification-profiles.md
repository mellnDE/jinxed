# ADR-0011 — Verification profiles

- Status: Accepted · Date: 2026-12-02 · Spec ref: §9

| Profile    | Blind review         | Adversarial | Deterministic runner | Separate model family | Use                                                                                             |
| ---------- | -------------------- | ----------- | -------------------- | --------------------- | ----------------------------------------------------------------------------------------------- |
| `fake-dev` | fake agent (labeled) | fake agent  | yes                  | n/a (fake)            | local tests only                                                                                |
| `standard` | required             | required    | required (software)  | SOLL                  | default                                                                                         |
| `critical` | required             | required    | required             | MUSS                  | security/IAM/release paths                                                                      |
| `lean`     | optional             | required    | required             | no                    | operator-configured low-risk tasks; never bypasses hard-denies, provenance, deterministic gates |

Unavailable required reviewer → `BLOCKED` (no silent degradation). Any change of input, criteria, candidate SHA or
policy revision invalidates bound results.

> **Update (ADR-0026 / Track M2.5, migration 0036):** Adds two collaborative verification profiles alongside
> `standard` and `critical`: `peer_review` (direct Zone B peer review with iterative `CHANGES_REQUESTED` →
> structured `rework_feedback` loop up to `max_review_rounds`) and `council` (`council_size = 3` independent
> Zone C adversarial seats requiring 2-of-3 majority consensus with 1-seat-per-principal conflict enforcement).
> All four profiles support Cloud APIs, Ollama/vLLM, `operator_cli_session` subscriptions (non-production),
> and interactive MCP Bridge workers when granted on the project.
