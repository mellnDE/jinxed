# agent-registry

Status: the WP-07 / M2.5 agent & provider registries live in the database (migrations 0016, 0032–0033:
`agent_definitions`, `agent_instances`, `agent_sessions`, `provider_connections`, `project_provider_grants`)
and are served by `apps/api` (`/api/v1/orgs/{orgId}/agent-definitions`, `/api/v1/orgs/{orgId}/providers`,
`/api/v1/projects/{projectId}/providers`, `/api/v1/projects/{projectId}/orchestration/instances`) and
`@jinxed/orchestration` (allocation). This directory is a placeholder from the §19 layout. Capabilities support
`fake`, `unverified`, `operator_attested` (project opt-in, ADR-0026), and `validated` (live G06 currently BLOCKED).
