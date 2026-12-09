# ADR 0008: Adopt a read-only RPC state contract and TUI panel

**Status:** Accepted; partially superseded by [ADR 0010](0010-interactive-tui-controls.md) (controls are now interactive). The `session.panel` contribution below was later replaced by the centered dialog (palette/slash commands, no panel contribution) — see docs/12; the read-only RPC decision stands.
**Date:** 2026-12-08

## Context

ADR 0006 deferred the TUI because the server needed hardening, the TUI would add Solid/OpenTUI and RPC surfaces, and only manual QA was possible. The server surface is now stable and tested, and the remaining observability gap is human inspection of a live team.

A TUI cannot read server plugin storage directly. It needs a typed server contract, and polling a full team record (up to 200 messages, 256 tasks) would be wasteful and leak text into the UI.

## Decision

Ship one read-only RPC method and one read-only TUI panel in 0.3.0:

- `TeamRpc.state({teamID})` returns a versioned, bounded DTO. `found:false` is normal and never creates a team.
- The DTO caps members at 50, tasks at 100 (active first), warnings at 20, and text at 160 chars. It contains no message bodies or full task descriptions.
- The TUI registers a `session.panel` contribution named `agent-teams` plus a palette command; it polls every 2 seconds and refreshes on session events. It has no default keybinding.
- Actions remain model tools. The panel never mutates a team.

## Rationale

- A compact DTO is safe to poll and keeps the TUI decoupled from storage internals.
- The same contract is reusable by external clients and a future GUI.
- Polling plus event-triggered refresh works on 2.4.5, which has no single `session.updated` event.
- Read-only avoids duplicating authorization and CAS logic in the UI.

## Consequences

- The TUI adds peer dependencies (`@opentui/core`, `@opentui/solid`, `solid-js`, `effect`) and a TSX build/typecheck path.
- The panel cannot show message bodies or full descriptions; users use tools for detail.
- The panel has not been visually validated in an interactive TUI in this environment; typecheck, module import, and DTO tests pass, and manual QA remains.
- A future GUI can reuse `TeamRpc` without loading `src/tui.tsx`.
- ADR 0006 is superseded, not deleted.
