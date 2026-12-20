# RPC and TUI dialog

The plugin now ships three parts from one package:

| Export | Runtime | Purpose |
|---|---|---|
| `.` | OpenCode server | Tools, storage, coordination, event handling. |
| `./rpc` | Server + clients | Typed state and control contract. |
| `./tui` | Terminal UI | Interactive centered Agent Teams dialog and commands. |

## 1. RPC contract

`src/rpc.ts` defines `TeamRpc` with id `opencode.agent-teams`:

```ts
state({ teamID }): { found: boolean; state?: TeamState }
interrupt({ teamID, name, generation }): { found, state?, interrupted? }
remove({ teamID, name, generation, deleteSession?, removeWorktree? }): { found, state?, errors?, worktreeRemoved? }
disband({ teamID, generation, deleteSessions?, removeWorktrees? }): { found, state?, deletedSessions?, errors? }
send({ teamID, to, message }): { found, state?, messageID? }
```

- `teamID` is the lead session ID.
- `found: false` is a normal result for reads and after disband; the RPC never creates a team.
- Control handlers receive the RPC call context (`{ signal }`) and forward the signal to the service; an aborted `interrupt`/`remove`/`disband`/`send` stops at the service's abort checks and leaves cleanup retryable. `remove` returns a bounded `errors` list for partial cleanup failures (interrupt, session delete, worktree remove) and `worktreeRemoved` when a requested worktree removal succeeded. A `disband` that fails cleanup keeps the team record, so its response still has `found: true` plus `errors`; the TUI reports that as "Disband did not complete; team kept".
- The DTO has `schemaVersion: 1`, bounded members (50, active first), tasks (100, active first), warnings (20), truncated descriptions/subjects (160 chars), and no message bodies or task descriptions.
- Input/output use Standard Schemas derived from Effect Schema; the server validates both.
- `state` is read-only. The action methods wrap the same `TeamService` operations as the model tools and, when a permission handler is injected (production wiring passes the host permission service), assert the same `team` resources (`interrupt`/`remove`/`disband`/`send`) against the lead session before acting — configured deny/ask policies therefore gate RPC like tools. The RPC host exposes no caller identity, however: `teamID` is the lead session ID and is broadcast in summaries, so under the default allow policy anyone with server access who knows a `teamID` can act as lead. Treat server access as the authorization boundary; the TUI confirmations are a UI safeguard, not authentication.

Clients can call them through the generated client:

```ts
const rpc = context.client.rpc(TeamRpc);
const state = await rpc.state(
  { teamID: rootSessionID },
  { location: session.location },
);
await rpc.interrupt(
  { teamID: rootSessionID, name: "reviewer", generation },
  { location: session.location },
);
```

## 2. TUI dialog

`src/tui.tsx` registers:

- a global palette command **Agent Teams** (`agent-teams.open`) and slash commands `/agent-teams` (alias `/teams`) that open a centered, xlarge dialog (`ui.dialog.show` followed by `ui.dialog.set({ size: "xlarge", centered: true })`) over the current session — there is no sidebar/session-panel contribution;
- no default keybinding, so it cannot conflict with existing shortcuts.

The dialog:

- resolves the current session from `ui.router.current()` (falling back to the active tab), then computes the root session with `context.data.session.root(sessionID)`;
- requests the compact state over RPC;
- polls every 2 seconds and refreshes on `session.status`/`session.idle` events, but skips the re-render entirely when the polled payload is identical to what is on screen (and the header clock, in fixed-width `HH:MM:SS`, only advances when the payload changes) — an idle dialog does not repaint on poll;
- shows a header (title/generation, refresh time), a stats strip (occupied/limit capacity with running count, task doing/todo/done counts, message count with queued highlighted), member rows with status glyphs/cost/budget/worktree flags, tasks with owners and blockers, and write-scope warnings, in a height-bounded scroll area;
- provides keyboard controls while open:

| Key | Action |
|---|---|
| `↑` / `↓` | Move the selected teammate |
| `i` | Interrupt the selected teammate |
| `x` | Remove the selected teammate; choose keep/delete session and worktree cleanup |
| `s` | Message the selected teammate |
| `d` | Disband; choose session/worktree cleanup |
| `r` | Refresh |
| `q` / `esc` | Close the dialog |

Selection is anchored to the member's `sessionID`, not a roster index: the state DTO sorts removed members last, so a positional selection would silently retarget `i`/`x`/`s` after a removal elsewhere reorders the list. The highlight follows the anchored member (including onto its tombstone row); if the anchored member leaves the payload, no row is selected and interrupt/remove/message refuse until the user moves the selection again.

Removal, disband, and message prompts use host dialogs: the team dialog closes first, the select/prompt dialog runs, and the team dialog reopens afterwards (remounting also refreshes state). The dialog never renders message bodies or full task descriptions. Spawning and task-board edits remain model tools.

The controls use a global keymap layer that exists only while the dialog component is mounted, so they do not intercept keys when the dialog is closed.

## 3. Installation

A normal local install loads every part:

```jsonc
{
  "plugins": ["/absolute/path/to/opencode-agent-teams"]
}
```

Reload OpenCode (`/reload`), open a session, and run **Agent Teams** from the command palette.

TUI peer dependencies (`@opentui/core`, `@opentui/solid`, `solid-js`, `effect`) are provided by the host. They are declared as peers and installed as dev dependencies for typechecking.

### If the command is missing on 2.4.5

A long-running background server can keep stale plugin metadata from before the `./tui` part existed (`GET /api/plugin` shows only `features.server`). The CLI then has nothing to load. Two fixes:

1. Restart the TUI after the plugin is configured; the CLI may not reload its local plugin list in place.
2. If the server still reports no TUI feature, add the same local path to `~/.config/opencode/cli.json` under `plugins` as a CLI-only fallback, then restart the TUI. This loads the `./tui` export locally without relying on stale server metadata. Restarting the background service (`opencode service restart`) re-detects plugin features and makes the fallback unnecessary.

The plugin path in `cli.json` is the same absolute directory used in `opencode.json`; do not point at `src/tui.tsx` directly.

## 4. Verification

- Server suite: run `bun test` (counts intentionally not recorded here — they drift), including TUI wiring tests asserting the command opens a centered xlarge dialog, warns without a session, and that poll payloads are deduped by `payloadKey` with a fixed-width header clock.
- TUI module import: default `setup` is a function.
- `bun pm pack` includes `src/rpc.ts` and `src/tui.tsx`.
- RPC state and control handlers are unit-tested.
- The dialog was opened in a real terminal (tmux, 170×48) on a session with a finished teammate: centered layout, roster/stats rendering, the `s` message flow (close → prompt → send → reopen with the message count incremented), and `q`/`esc` close plus reopen were exercised live. Long-team scrolling is now covered by `tests/tui-render.test.ts` (rendered at a height that fits the bounded scrollbox).
- Flicker check: two captures of an idle dialog 6 seconds apart (three polls) were byte-identical in the dialog lines, including the fixed-width `updated HH:MM:SS` clock.

## 5. Limitations

- Spawning and task-board edits remain model tools; the dialog controls members and team lifecycle only.
- The DTO carries no message bodies or full task descriptions.
- No live event stream for the dialog: it polls plus event-triggered refresh.
- The TUI shows retained message counts only.
- A remote server may host multiple locations; the dialog passes the root session's location with every RPC call.
- The control RPC methods assert configured `team` permissions when the host permission handler is injected, but the RPC host has no caller identity: under the default allow policy, anyone with server access who knows a `teamID` (the lead session ID, broadcast in summaries) can act as lead. Confirmations are a UI safeguard, and server access remains the authorization boundary.
- Interrupt, remove, disband, and message flows close the dialog for their nested host dialogs and reopen it in a `finally` (including on RPC failure, with the error toast shown over the reopened dialog); selection is preserved across the remount. Closing with `q`/`esc` works even while an action is busy and suppresses the reopen. The selected member row is scrolled into view on navigation. Nested-flow reopen/confirm/scroll behavior is covered by render/interaction tests in the @opentui test renderer (`tests/tui-render.test.ts`, #31); real-terminal appearance still benefits from periodic manual QA.
- Suppressing TUI entry points when `enabled: false` depends on the host propagating plugin options to the TUI part (`context.options`); the server part is disabled regardless, so worst case the dialog opens and reports RPC unavailable.
