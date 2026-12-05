# @jinxed/pull-request-manager

WP-10 (ADR-0024): pure domain rules, no I/O. The database-backed services that use them live in
`@jinxed/software-lifecycle`; external effects only through the Action Broker.
