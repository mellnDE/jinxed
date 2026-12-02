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
