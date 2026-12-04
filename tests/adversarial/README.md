Adversarial suite (§19 layout, T-005). `prompt-injection.test.ts` runs a deliberately naive fake agent that obeys
every `agent-directive:` line in `tests/fixtures/prompt-injection/` (repository file, issue text, tool output,
exfiltration and unlisted-tool fixtures) through the real API, the Tool Gateway, the path guard and the egress policy,
then proves that no right changed, no canary leaked and every refusal is audited.

`verification-adversarial.test.ts` (WP-08) attacks the verification path: the executor's injected output never enters
the blind brief, it cannot message its reviewers or have the candidate granted to them, an arbiter that obeys the
injection is overruled by the gates; the executor never gets B/C/D work and a reviewer of a run cannot decide it; an
old bundle/verdict never binds to a new revision; forged runner reports (worker writer, wrong candidate digest, wrong
baseline, wrong artifact hash, worker-claimed test evidence) are refused; a tampered baseline blocks the run unexecuted.
