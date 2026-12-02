# ADR-0013 — Development review process and its limits

- Status: Accepted · Date: 2026-12-02 · Spec ref: §0.1.4, §0.1.9

## Decision

Every work package is implemented in one agent context and reviewed by a **separate** review agent context
that receives the requirements and test criteria first, then the diff, and runs the tests itself.
Findings are fixed and re-verified before a WP is marked `VERIFIED`/`DONE`.

## Limitation (recorded honestly)

All agents available in this build environment come from the **same model family** (Anthropic Claude).
The spec _prefers_ (SOLL) a different model family for review; this is not available here. Same-family
review is therefore weaker against correlated errors. Mitigations: deterministic gates (tests, lint,
typecheck, dependency rules, secret scan) are authoritative; reviewers must run tests rather than trust
reports. A cross-family re-review is listed as an open item before any production (M3) claim.
