# agent-registry

Status: the WP-07 agent registry lives in the database (migration 0016: `agent_definitions`, `agent_instances`,
`agent_sessions`) and is served by `apps/api` (`/organizations/{orgId}/agent-definitions`,
`/projects/{projectId}/orchestration/instances`) and `@jinxed/orchestration` (allocation). This directory is a
placeholder from the §19 layout and contains no code. Live capability evidence (status `tested`) is WP-06.
