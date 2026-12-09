# ADR 0010: Add interactive TUI controls

**Status:** Accepted; extends [ADR 0008](0008-adopt-rpc-and-tui.md). The fullscreen (`f`) element below was later removed with the sidebar panel design — the shipped TUI is the centered dialog in docs/12 (no fullscreen toggle).
**Date:** 2026-12-08

## Context

ADR 0008 shipped a read-only `team.state` RPC and a read-only panel. That made a live team observable, but the human at the terminal still had to ask the model to interrupt, remove, message, or disband. Those are operator actions, not model judgment calls.

The TUI plugin API in OpenCode 2.4.5 provides a focused `session.panel` input, a keymap layer, dialogs, prompts, toasts, and a typed RPC client. The server already exposes the same operations through `TeamService` and the model tools.

## Decision

Add focused keyboard controls to the Agent Teams panel and matching RPC mutations:

- `interrupt`, `remove`, `disband`, and `send` RPC methods wrap the existing `TeamService` operations.
- The panel selects a teammate with `↑`/`↓` and uses `i`/`x`/`s`/`d` for interrupt, remove, message, and disband. `r`, `f`, and `q` refresh, toggle fullscreen, and close.
- The keymap layer is enabled only while the panel is focused, so it cannot intercept prompt input.
- Remove and disband use host dialogs that choose whether to delete child sessions and worktrees. Message uses a host prompt.
- The panel remains read-only for spawning and task-board edits; those still require the model tools.
- The control methods do not assert model-tool permissions. Server access is the authorization boundary; confirmations are a UI safeguard.
- The panel refreshes after each action and continues its two-second poll.

## Rationale

- Operator actions should not consume a model turn.
- The existing service path already has locking, generation checks, cleanup, and structure; the RPC is a thin adapter.
- Focused bindings avoid global key conflicts and keep prompt typing safe.
- Dialogs make destructive choices explicit without duplicating service logic in the UI.

## Consequences

- The RPC contract is no longer read-only. Any client with server access can call the mutations; this is documented.
- The panel has more state: selection, in-flight action, and focus. Keys are unavailable while an action dialog is open.
- Spawning and task editing remain model-only; a future expansion can add them with the same pattern.
- The TUI still polls rather than streaming events, and message bodies remain excluded from the DTO.
