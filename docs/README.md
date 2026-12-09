# Documentation index

| Document | Purpose |
|---|---|
| [01-research.md](01-research.md) | Research questions, sources, API validation, and design conclusions. |
| [02-product-requirements.md](02-product-requirements.md) | Problem, goals, user stories, requirements, scope, success metrics. |
| [03-architecture.md](03-architecture.md) | Components, data model, flows, concurrency, permissions, failure handling. |
| [04-implementation-plan.md](04-implementation-plan.md) | Phased plan, work breakdown, acceptance criteria, release checklist. |
| [05-tool-contracts.md](05-tool-contracts.md) | Model-facing tool inputs, outputs, errors, and permission actions. |
| [06-testing-and-validation.md](06-testing-and-validation.md) | Test strategy, current test results, live integration evidence, gaps. |
| [07-roadmap-and-risks.md](07-roadmap-and-risks.md) | Roadmap, risks, mitigations, open questions. |
| [08-configuration-and-operations.md](08-configuration-and-operations.md) | Options, permissions, lifecycle, troubleshooting, storage cleanup. |
| [09-compatibility.md](09-compatibility.md) | Tested versions, upgrade procedure, storage policy, deprecations. |
| [10-development-log.md](10-development-log.md) | Completed work, verification, bugs, agent team, commits, next work. |
| [11-usage-budget-and-results.md](11-usage-budget-and-results.md) | Member cost/tokens, the cost guard, and structured JSON results. |
| [12-rpc-and-tui.md](12-rpc-and-tui.md) | Read-only RPC state contract and the Agent Teams TUI panel. |
| [13-improvement-research.md](13-improvement-research.md) | External best-practice research (DSH, Claude Code teams, Anthropic, MAST, OpenCode upstream) mapped to a prioritized improvement roadmap. |
| [adr/](adr/) | Architecture decision records. |

## Start here

1. Read the root [README](../README.md) for the feature set and install steps.
2. Read [08-configuration-and-operations.md](08-configuration-and-operations.md) for configuration and troubleshooting.
3. Read [02-product-requirements.md](02-product-requirements.md) for what the plugin promises.
4. Read [03-architecture.md](03-architecture.md) before changing the core.
5. Read [CONTRIBUTING.md](../CONTRIBUTING.md) and run `bun run check` before opening a change.
6. Read [SECURITY.md](../SECURITY.md) before running untrusted agents.
