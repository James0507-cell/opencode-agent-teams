# RPC and TUI panel

The plugin now ships three parts from one package:

| Export | Runtime | Purpose |
|---|---|---|
| `.` | OpenCode server | Tools, storage, coordination, event handling. |
| `./rpc` | Server + clients | Typed, read-only `team.state` contract. |
| `./tui` | Terminal UI | Agent Teams session panel and command. |

## 1. RPC contract

`src/rpc.ts` defines `TeamRpc` with id `opencode.agent-teams` and one method:

```ts
state({ teamID: string }): { found: boolean; state?: TeamState }
```

- `teamID` is the lead session ID.
- `found: false` is a normal read result; the RPC never creates a team.
- The DTO has `schemaVersion: 1`, bounded members (50), tasks (100, active first), warnings (20), truncated descriptions/subjects (160 chars), and no message bodies or task descriptions.
- Input/output use Standard Schemas derived from Effect Schema; the server validates both.
- The method is read-only and does not assert a tool permission. It is reachable by any client with server access; the DTO deliberately excludes secrets and full text.

Clients can call it through the generated client:

```ts
const result = await context.client.rpc(TeamRpc).state(
  { teamID: rootSessionID },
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
- shows title/generation, running capacity, task/message counts, member status/cost/budget flags, tasks with owners and blockers, and write-scope warnings;
- handles no-team, no-RPC, and error states;
- cleans up polling, event listeners, and panel registration.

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

- Server suite: 179 tests / 690 expectations across 14 files.
- TUI module import: default `setup` is a function.
- `bun pm pack` includes `src/rpc.ts` and `src/tui.tsx`.
- RPC handler and DTO projection are unit-tested.
- The panel was opened in a real terminal for the no-team state and a live one-member roster; long-team scrolling and layout remain manual QA.

## 5. Limitations

- The DTO is read-only; actions remain model tools, not panel buttons.
- No live event stream for the panel: it polls plus event-triggered refresh.
- Message bodies are intentionally excluded.
- The TUI shows retained message counts only.
- A remote server may host multiple locations; the panel passes the session location with the RPC call.
