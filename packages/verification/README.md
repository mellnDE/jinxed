# @jinxed/verification

WP-08 verification (spec §9, ADR-0023): frozen verification runs, blind review lock (zone B), adversarial review
(zone C), trusted deterministic runner (container sandbox, protected baseline), evidence bundle and Co arbitration
(zone D). The database (migrations 0021–0022, incl. the server-derived Independence Profile) re-checks every binding; this
package only orchestrates. Runbook: `docs/runbooks/verification.md`.
