# ADR 0006: Defer the TUI part; keep tool-based observability for 0.2.0

**Status:** Superseded by [ADR 0008](0008-adopt-rpc-and-tui.md) in 0.3.0
**Date:** 2026-12-08

## Context

OpenCode 2.4.5 supports a `./tui` plugin part with Solid/OpenTUI panels, routes, slots, and keymaps. A team roster/task panel is valuable, but adding it now would introduce:

- a second runtime and build surface (`solid-js`, `@opentui/core`, `@opentui/solid`, TSX config);
- a mandatory RPC contract so the TUI can read server plugin storage;
- a UI that can only be verified manually in this environment;
- more moving parts while the server part was hardening event, permission, and removal semantics.

The server part already exposes `team_list`, `team_task_list`, `team_task_get`, and `team_message_list`, which are sufficient to inspect and intervene through the model/tool surface.

## Decision

Defer the TUI/GUI part for 0.2.0. Ship the hardened server surface and tool-based observability. Keep the event/status DTOs compact and serializable so a future RPC + TUI can consume them without a storage migration.

Revisit the TUI after:

1. P0/P1 server issues are validated live (the code fixes are in 0.2.0).
2. A read-only `team.state` RPC method exists and is unit-tested.
3. The team DTO is versioned and bounded (no full message bodies or 256 full task descriptions in a poll).

## Consequences

- No graphical panel in this release; users inspect teams through tools and the session transcript.
- The plugin stays on one runtime/build surface, keeping CI and packaging simple.
- The future TUI will need an RPC part and peer dependencies; that work is additive.
- `team_list` and `team_message_list` must remain bounded and useful as the interim observability path.

## Alternatives considered

- **Ship a TUI now.** Rejected: untestable here without manual QA, and it would amplify unresolved server semantics.
- **Ship only an RPC and no TUI.** Deferred until there is a consumer; a contract with no client would be speculative.
- **Keep unbounded tool output for observability.** Rejected: task descriptions are truncated and message history is capped.
