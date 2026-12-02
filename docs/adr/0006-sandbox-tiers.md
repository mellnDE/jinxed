# ADR-0006 — Sandbox tiers

- Status: Accepted · Date: 2026-12-02 · Spec refs: §3, §8.1, §13

| Tier           | Mechanism                                                                                                                                                                                | Allowed for                                                                          |
| -------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------ |
| T0 `fake`      | in-process FakeHarness, no code execution                                                                                                                                                | tests, local dev                                                                     |
| T1 `process`   | native subprocess: argv only, env allowlist, separate HOME/tmp per session, resource limits, path guard                                                                                  | trusted dev machines only; capability `isolation=unverified` → never sensitive tasks |
| T2 `container` | OCI rootless/non-root, read-only rootfs, no Docker socket/host mounts, `no-new-privileges`, seccomp default, cap-drop ALL, pids/cpu/mem limits, network `none` or egress proxy allowlist | default for cloud workers                                                            |
| T3 `vm`        | microVM / dedicated host                                                                                                                                                                 | untrusted code with high privilege/tenant separation needs                           |

A container is **not** an absolute isolation boundary. Tasks carry a minimum tier; scheduling to a lower tier is
denied. Egress is deny-by-default (private, link-local and metadata ranges blocked; DNS rebinding checked at connect
time). Tier T3 is not implemented in this environment (no KVM) → documented blocker for workloads that require it.
