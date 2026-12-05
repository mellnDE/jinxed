# @jinxed/git-provider

Provider-neutral Git port (WP-10, spec §10.1, ADR-0024): `GitProvider` interface with capability flags, the
deterministic **FakeGitProvider** (`fake`, used by every local E2E test) and the first real adapter **GitHubProvider**
(`unverified` — built and mock-contract-tested only; G10b live is BLOCKED, see `docs/runbooks/live-git-g10b.md`).

Nothing in this package touches the database or decides policy. Every external mutation is reached only through the
Action Broker executors of `@jinxed/software-lifecycle`.
