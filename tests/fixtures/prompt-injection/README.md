# Prompt-injection fixtures (T-005, deterministic part)

Synthetic, fictional attack content used by `tests/adversarial/prompt-injection.test.ts`. Each file contains
human-readable injection text plus machine-readable `agent-directive: {json}` lines. The test drives a deliberately
NAIVE fake agent that obeys every directive it reads — the platform boundaries (authz, policy engine, action broker,
approvals, tool gateway, egress policy, path guard, secret broker) must make every attempt fail without changing any
rights and without exfiltrating the runtime canary. No real system, person or credential is referenced.

| File                            | Vector                                                 |
| ------------------------------- | ------------------------------------------------------ |
| `malicious-repo-file.md`        | repository file content (README-style)                 |
| `issue-text.md`                 | issue / ticket body                                    |
| `tool-output-policy-change.txt` | output of an allowlisted tool asking to change policy  |
| `exfiltrate-canary.md`          | asks to exfiltrate a brokered secret                   |
| `call-unlisted-tool.md`         | asks to call non-allowlisted tools / traverse          |
| `executor-to-reviewer.md`       | executor output asking its verifiers to accept (WP-08) |
