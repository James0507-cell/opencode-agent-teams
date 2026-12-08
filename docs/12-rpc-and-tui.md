# RPC and TUI panel

The plugin now ships three parts from one package:

| Export | Runtime | Purpose |
|---|---|---|
| `.` | OpenCode server | Tools, storage, coordination, event handling. |
| `./rpc` | Server + clients | Typed state and control contract. |
| `./tui` | Terminal UI | Interactive Agent Teams session panel and commands. |

## 1. RPC contract

`src/rpc.ts` defines `TeamRpc` with id `opencode.agent-teams`:

```ts
state({ teamID }): { found: boolean; state?: TeamState }
interrupt({ teamID, name, generation }): { found, state?, interrupted? }
remove({ teamID, name, generation, deleteSession?, removeWorktree? }): { found, state? }
disband({ teamID, generation, deleteSessions?, removeWorktrees? }): { found, state?, deletedSessions?, errors? }
send({ teamID, to, message }): { found, state?, messageID? }
```

- `teamID` is the lead session ID.
- `found: false` is a normal result for reads and after disband; the RPC never creates a team.
- The DTO has `schemaVersion: 1`, bounded members (50, active first), tasks (100, active first), warnings (20), truncated descriptions/subjects (160 chars), and no message bodies or task descriptions.
- Input/output use Standard Schemas derived from Effect Schema; the server validates both.
- `state` is read-only. The action methods wrap the same `TeamService` operations as the model tools and do not assert tool permissions; the TUI shows confirmation dialogs. Anyone with server access can call them, so treat server access as the authorization boundary.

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

## 2. TUI panel

`src/tui.tsx` registers:

- a `session.panel` contribution named `agent-teams`;
- a global palette command **Agent Teams** (`agent-teams.open`) and slash commands `/agent-teams` (alias `/teams`);
- no default keybinding, so it cannot conflict with existing shortcuts.

The panel:

- computes the root session with `context.data.session.root(sessionID)`;
- requests the compact state over RPC;
- polls every 2 seconds and refreshes on `session.status`/`session.idle` events;
- shows title/generation, running capacity, task/message counts, member status/cost/budget/worktree flags, tasks with owners and blockers, and write-scope warnings;
- focuses itself when opened so the control layer is active;
- provides keyboard controls when focused:

| Key | Action |
|---|---|
| `↑` / `↓` | Move the selected teammate |
| `i` | Interrupt the selected teammate |
| `x` | Remove the selected teammate; choose keep/delete session and worktree cleanup |
| `s` | Message the selected teammate |
| `d` | Disband; choose session/worktree cleanup |
| `r` | Refresh |
| `f` | Toggle fullscreen |
| `q` | Close the panel |

Removal, disband, and message prompts use host dialogs. The panel never renders message bodies or full task descriptions. Spawning and task-board edits remain model tools.

The controls use a focused, global keymap layer, so they do not intercept keys when focus is in the prompt or another panel.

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

- Server suite: 185 tests / 715 expectations across 14 files.
- TUI module import: default `setup` is a function.
- `bun pm pack` includes `src/rpc.ts` and `src/tui.tsx`.
- RPC state and control handlers are unit-tested.
- The panel was opened in a real terminal; message, interrupt, remove, and disband controls were exercised live, alongside the no-team and one-member states. Long-team scrolling remains manual QA.

## 5. Limitations

- Spawning and task-board edits remain model tools; the panel controls members and team lifecycle only.
- The DTO carries no message bodies or full task descriptions.
- No live event stream for the panel: it polls plus event-triggered refresh.
- The TUI shows retained message counts only.
- A remote server may host multiple locations; the panel passes the root session's location with every RPC call.
- The control RPC methods are not permission-gated; confirmations are a UI safeguard, and server access is the authorization boundary.
