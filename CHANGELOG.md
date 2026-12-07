# Changelog

All notable changes to this project are documented here.

## [0.1.0] — 2026-12-08

### Added

- Initial plugin scaffold for OpenCode 2.4.5.
- Named teammate spawn with child sessions (`team_spawn`).
- Team roster and status summary (`team_list`).
- Durable peer messaging with steer/queue delivery (`team_send`).
- Event-driven wait (`team_wait`).
- Lead-only interrupt (`team_interrupt`).
- Shared task board with dependencies, revisions, ownership, and advisory write scopes (`team_task_create`, `team_task_list`, `team_task_get`, `team_task_update`).
- Plugin storage adapter, memory store, JSON normalization, and restart hydration.
- Per-team mutex, revision CAS, caps, and permission assertions.
- 30 unit/registration tests.
- Live OpenCode validation for `team_list` and spawn/wait/auto-report.
- Research, product, architecture, tool-contract, testing, roadmap, and ADR documentation.
