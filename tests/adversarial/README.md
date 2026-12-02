Adversarial suite (§19 layout, T-005). `prompt-injection.test.ts` runs a deliberately naive fake agent that obeys
every `agent-directive:` line in `tests/fixtures/prompt-injection/` (repository file, issue text, tool output,
exfiltration and unlisted-tool fixtures) through the real API, the Tool Gateway, the path guard and the egress policy,
then proves that no right changed, no canary leaked and every refusal is audited.
