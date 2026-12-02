# ADR-0008 — Retention and data classification

- Status: Proposed defaults; **operator approval required** before real data · Date: 2026-12-02 · Spec refs: §8.4, §14, §21

Local defaults (synthetic data only): artifacts and session content 30 days, audit metadata 400 days, raw
prompts not stored by default (content references with classification instead). Soft delete for referenced
domain objects; hard delete only after retention + reference/audit check. Classification levels: public,
internal, confidential, restricted; local-only data never leaves local workers (T-020).
