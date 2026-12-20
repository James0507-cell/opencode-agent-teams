# OpenCode Agent Teams

**Status:** 0.4.0 — coordination surface plus observability, cost controls, lean predicate waits, owner wake-ups, and a structured-result completion gate. The suite covers the domain layer, coordinator, tools, runtime adapter, RPC projection and controls, and TUI module. Live-tested against **OpenCode 2.4.5** for plugin load, spawn, peer messaging, the task board, interrupt, remove/disband, permission denial, restart (including SIGKILL), worktree isolation and cleanup, and the packaged install; see [Testing & validation](docs/06-testing-and-validation.md) for exact scope.

**Repository:** <https://github.com/James0507-cell/opencode-agent-teams>

**Package:** `opencode-agent-teams` (source plugin; not yet published to npm).

OpenCode Agent Teams adds a coordination layer on top of OpenCode's native subagent runtime:

- Named, durable teammates in child sessions.
- A shared task board with dependencies and compare-and-set revisions.
- Durable peer messaging, message inspection, wait, interrupt, removal, and disband controls.
- Per-member cost/token tracking, an optional cost cap, and structured JSON results.
- Optional isolated Git worktrees and an interactive TUI panel.
- A lead session that owns the team, mirroring DeepSeek Harness's current Team design.

It is a **plugin**, not a fork of OpenCode and not a separate agent runtime. Teammates are ordinary OpenCode child sessions with their own context and model, running under the target agent's permission rules.

---

## Why this exists

OpenCode's native `subagent` tool is excellent for one-parent delegation:

- It starts a child session.
- It runs in the background.
- It returns a `sessionID` for follow-ups.
- The parent receives a report when the child finishes.

It does **not** provide a named roster, sibling messaging, a shared task board, task dependencies, or wait/interrupt controls. This plugin adds those coordination features without changing how OpenCode runs agents.

---

## What works now

- `team_spawn` — create a named teammate in a child session, with an agent/model and an assignment. Optional `worktree: true` starts the teammate in an isolated Git worktree; `seed_context: true` optionally prepends a text-only excerpt of the lead's recent conversation.
- `team_list` — roster, status, capacity, task counts, message counts, member worktree paths, write-scope warnings.
- `team_send` — durable message to the lead or another teammate, with `steer`/`queue` delivery.
- `team_wait` — event-driven wait for the next team activity; no polling.
- `team_message_list` — inspect recent messages, filter by status, or read one message's full text.
- `team_interrupt` — stop a teammate's current turn.
- `team_remove` — remove a teammate, release its tasks, and fail queued mail addressed to it; optionally remove its worktree.
- `team_disband` — attempt to interrupt every non-removed member and delete the team's shared state; optionally remove recorded worktrees.
- `team_task_create`, `team_task_list`, `team_task_get`, `team_task_update` — shared task board with `blockedBy`, revisions, ownership, and advisory `writeScopes`.
- `team_result` — read a teammate's last reply and validate it against an optional JSON Schema.
- `team_list` member entries include `cost`, `tokens`, `budgetExceeded`, and `hasResultSchema`.
- An interactive centered TUI dialog (**Agent Teams**), backed by typed `team.state` and control RPC methods.
- A lead-facing `agent-teams` skill that explains when to use a team, the task/message/wait workflow, cleanup, and TUI controls.
- Durable plugin storage, bounded message retention, restart reconciliation, member/task caps, and permission checks.

**Live integration:** the 0.3.0 QA pass exercised plugin load, `team_list`, spawn, peer messaging with `general` agents, task create/claim/complete, interrupt, remove, disband, permission denial, restart after both graceful stop and SIGKILL, and worktree creation/cleanup in a scratch Git repository. The `explore` agent denies team tools; spawn now rejects it with `AGENT_MISSING_TEAM_TOOLS`. See [Testing & validation](docs/06-testing-and-validation.md).

---

## Install (local development)

Clone the repository and install dependencies:

```sh
git clone https://github.com/James0507-cell/opencode-agent-teams.git
cd opencode-agent-teams
bun install
```

1. Add the plugin to your OpenCode config. Use an absolute path to the checkout.

```jsonc title="opencode.jsonc"
{
  "$schema": "https://opencode.ai/config.json",
  "plugins": [
    {
      "package": "/absolute/path/to/opencode-agent-teams",
      "options": {
        "maxMembers": 8,
        "maxTasks": 256,
        "maxMessages": 200,
        "maxMemberCostUsd": 0,
        "wakeOnTaskReady": true,
        "maxSeedContextChars": 20000,
        "defaultAgent": "general"
      }
    }
  ]
}
```

Register with an options object as above: the bare-string form (`"plugins": ["/path/to/opencode-agent-teams"]`) cannot pass options, so defaults apply (the startup log prints the effective config and any ignored/coerced options).

2. Reload OpenCode (`/reload`) or let the config watcher pick it up.

3. Ask the main agent to use the team tools:

```text
Use team_spawn to create a reviewer teammate, give it the diff review task,
then create a shared task with write_scopes and wait for it.
```

> The plugin must be loaded in every session's location. For a project-local install, put the plugin path in the project's `opencode.jsonc`; for all projects, put it in `~/.config/opencode/opencode.jsonc`. A worktree teammate runs in the worktree location, so the plugin must also be available there (global install, or a project config committed to the worktree).

---

## Configuration

All options are optional. Numeric values are clamped into safe ranges; invalid types fall back to defaults.

| Option | Default | Meaning |
|---|---|---|
| `enabled` | `true` | Install but disable the tool surface. |
| `maxMembers` | `8` | Maximum active (non-removed) teammates per team, 1–32. |
| `maxTasks` | `256` | Maximum non-deleted tasks per team, 1–1024. |
| `maxMessageBytes` | `65536` | Maximum UTF-8 bytes in one message, 1 KiB–1 MiB. |
| `maxMessages` | `200` | Retained messages per team, 10–5000. Queued mail is never dropped; sends beyond this many undelivered messages to one target fail with `MESSAGE_QUEUE_FULL`. |
| `defaultAgent` | `general` | Agent used when `team_spawn` omits `agent`. |
| `defaultDelivery` | `queue` | Default `team_send` delivery. |
| `waitTimeoutMs` | `30000` | Default `team_wait` timeout, 1–300 seconds. |
| `maxMemberCostUsd` | `0` | Per-member cost cap in USD, 0–1,000,000. `0` disables the guard. |
| `maxMemberTokens` | `0` | Per-member token cap (input + output + reasoning + cache read/write), 0–1,000,000,000,000. `0` disables the guard; useful when the provider reports no cost. |
| `maxTeamCostUsd` | `0` | Team-wide cost cap in USD across every member record (removed members included), 0–1,000,000. `0` disables it. Once reached, new teammate work (spawn, sends to teammates, claims, reassignments, teammate-owned tasks) is refused with `TEAM_BUDGET_EXCEEDED`; lead coordination stays available. |
| `maxTeamTokens` | `0` | Team-wide token cap across every member record, 0–1,000,000,000,000. `0` disables it; same admission control as `maxTeamCostUsd`. |
| `maxSeedContextChars` | `20000` | Character cap for `team_spawn({ seed_context: true })`, 1,000–100,000. |
| `wakeOnTaskReady` | `true` | Message a task's owner when the lead assigns/reassigns it to them, or when a completion unblocks a task they own. Task changes otherwise do not wake agents. |

### Permissions

OpenCode's default agent policy allows every action (`*`/`*`). Custom `team` actions are therefore allowed by default unless you add explicit rules. A practical project policy that keeps destructive actions gated:

```jsonc title="opencode.jsonc"
{
  "$schema": "https://opencode.ai/config.json",
  "permissions": [
    { "action": "team", "resource": "send", "effect": "allow" },
    { "action": "team", "resource": "interrupt", "effect": "allow" },
    { "action": "team", "resource": "task:create", "effect": "allow" },
    { "action": "team", "resource": "task:update", "effect": "allow" },
    { "action": "team", "resource": "task:delete", "effect": "ask" },
    { "action": "team", "resource": "remove", "effect": "ask" },
    { "action": "team", "resource": "disband", "effect": "ask" }
  ]
}
```

`team_spawn` uses OpenCode's built-in `subagent` action, so configure that separately. See [Security](#security-and-safety) before allowing destructive actions.

---

## Tools

| Tool | Who | Purpose |
|---|---|---|
| `team_spawn` | Lead | Start a named teammate with an assignment; optionally in an isolated Git worktree or with a text-only parent-context excerpt (`seed_context`). |
| `team_list` | All members | Roster, capacity, task/message counts, worktree paths, warnings. |
| `team_send` | All members | Message the lead or a peer; stored before delivery. |
| `team_wait` | All members | Wait for the next team event or timeout. |
| `team_message_list` | All members | List recent messages, filter by status, or read one full message. |
| `team_interrupt` | Lead | Stop a teammate's current turn. |
| `team_remove` | Lead | Remove a teammate, clean up its tasks and queued mail, optionally remove its worktree. |
| `team_disband` | Lead | Attempt to interrupt every non-removed member and delete shared team state; optionally remove recorded worktrees. |
| `team_task_create` | All members | Add a task with dependencies and write scopes. |
| `team_task_list` | All members | List/filter tasks; long descriptions are truncated. |
| `team_task_get` | All members | Read one task at its current revision. |
| `team_task_update` | Claim: any member; others: owner/lead; reassign: lead | Claim, complete, release, reopen, edit, reassign, delete. |
| `team_result` | All members | Read a teammate's stored completion payload when present, otherwise its last reply; validated when the member has a `result_schema`. |

Tool inputs use `snake_case` (for example `blocked_by`, `write_scopes`, `timeout_ms`). The nested `model` object follows OpenCode's `Model.Ref` shape (`providerID`, `id`, `variant`). Results use a compact JSON envelope:

```json
{ "ok": true, "team": { "...": "..." } }
```

Mutation tools (`team_spawn`, `team_send`, `team_interrupt`, `team_remove`, `team_task_create`, `team_task_update`) return a **brief** team view (`teamID`, `generation`, `capacity`, task/message counts) alongside the changed entity; the full roster summary is returned by `team_list` and `team_wait`. Call `team_list` when you need members or write-scope warnings.

Worktree isolation is per spawn, not a global config option. `team_spawn({ worktree: true })` creates a fresh worktree, starts the child session there, and records the path on the member. Cleanup is opt-in: pass `remove_worktree: true` to `team_remove` or `remove_worktrees: true` to `team_disband`. Removal is non-forced, so a dirty worktree fails and the failure is reported rather than discarding uncommitted work. The plugin does not merge worktree branches.

Errors are returned as model-visible results:

```json
{ "ok": false, "error": { "code": "TASK_STALE_REVISION", "message": "..." } }
```

See [Tool contracts](docs/05-tool-contracts.md) for full semantics and schemas.

---

## TUI dialog

The package also exports a TUI part (`./tui`). The **Agent Teams** palette command and slash commands `/agent-teams` (alias `/teams`) open a centered dialog over the session (no sidebar panel, no default keybinding). The dialog shows a header with team title/generation, a stats strip (members running, tasks doing/todo/done, messages with queued highlighted), the roster with status glyphs, agent, cost and budget/worktree flags, tasks with owners/blockers, and write-scope warnings.

While the dialog is open, the controls are:

| Key | Action |
|---|---|
| `↑` / `↓` | Select a teammate |
| `i` | Interrupt the selected teammate |
| `x` | Remove it, choosing whether to delete the child session/worktree |
| `s` | Send a message to the selected teammate |
| `d` | Disband the team, choosing session/worktree cleanup |
| `r` | Refresh |
| `q` / `esc` | Close the dialog |

Message/remove/disband swap the dialog for the host prompt/select dialog and reopen the team dialog afterwards. Destructive actions use confirmation dialogs. Spawning and task-board edits remain model tools.

The dialog asks the server part for a compact, bounded DTO over RPC, and sends control actions through the same typed RPC. It polls every two seconds and refreshes on session events; it never reads plugin storage directly. Destructive actions go through server-side service operations with confirmation dialogs.

Open it with `/agent-teams` (alias `/teams`) or `Ctrl+P` → **Agent Teams**.

Peer dependencies (`@opentui/core`, `@opentui/solid`, `solid-js`, `effect`) are provided by the host. See [RPC and TUI](docs/12-rpc-and-tui.md).

If the **Agent Teams** command is missing in a TUI connected to a long-running 2.4.5 background server, restart the TUI. If the server still reports only its server part, add the same plugin directory to `~/.config/opencode/cli.json` under `plugins` as a local TUI fallback and restart the TUI; restarting the background service re-detects plugin features.

---

## Example flow

```text
Lead:
  team_spawn({ name: "researcher", agent: "general",
               task: "Find every auth entry point and write findings to notes/auth.md." })
  team_task_create({ subject: "Auth inventory",
                     write_scopes: ["notes/auth.md"] })

Researcher:
  team_task_list({ status: "pending" })
  team_task_update({ id: "task-1", generation: "<team generation>", revision: 1, action: "claim" })
  ... work ...
  team_task_update({ id: "task-1", generation: "<team generation>", revision: 2, action: "complete" })
  team_send({ to: "lead", message: "Auth inventory complete; 7 entry points." })

Lead:
  team_wait({ until: "all_tasks_completed", timeout_ms: 300000 })  // blocks in one call until done
  team_list({})
```

By default `team_wait` is any-event: a single call may return when a teammate starts running. Pass `until` (`member_idle`, `all_idle`, `task_completed`, `all_tasks_completed`) to block inside that one call until the condition holds; the result's `satisfied` flag says whether it did. Prefer a predicate wait when the lead's next step depends on completion.

For write-heavy or conflicting work, pass `worktree: true` to `team_spawn`. The child runs in its own branch/worktree, `team_list` shows the path, and the teammate is told to commit before reporting. Merge whatever you want from that branch manually; cleanup stays explicit.

---

## How it works

- The **lead session ID is the team ID**. A per-team generation distinguishes a re-created team so stale task/message IDs are rejected.
- A teammate is created with `session.create({ parentID: leadSessionID, agent, model })`.
- With `worktree: true`, the plugin creates a Git worktree through `ctx.worktree.create` and passes its directory as `session.create.location`. The worktree path is stored on the member, shown in `team_list`, and included in the assignment prompt. The worktree is not merged or deleted automatically.
- `seed_context: true` reads the lead's recent user/assistant text before the child is created, caps it at `maxSeedContextChars`, and prepends it to the assignment as a labeled excerpt. It is not a fork: tool calls, files, and reasoning are not copied, and only `seededContext`/`contextSeedChars` metadata is stored.
- OpenCode automatically sends the child's last reply to the lead as a `<background-result kind="subagent">` message and wakes the lead.
- `team_send` stores a message in plugin storage, then prompts the target session with sender framing. The message is marked `delivered` when the inbox accepts it, not when the model reads it.
- `team_wait` is event-driven. The event router watches `session.status`, `session.idle`, `session.execution.*`, and `session.deleted`; durable event sequences keep stale events from regressing member status.
- Tasks are stored in plugin storage and updated under a per-team in-process mutex with a revision check.
- Terminal message history is capped by `maxMessages`; queued messages are never dropped, but each target's queue is capped at `maxMessages` (further sends fail with `MESSAGE_QUEUE_FULL`) so a crash between storage and delivery remains visible through `team_message_list` without unbounded growth. Deleted-task and removed-member tombstones are likewise evicted past fixed bounds (100/50 retained; removed names stay reserved in a compact list).
- On restart, members whose sessions are confirmed missing are marked removed and their in-progress tasks are released. A transient session lookup failure does not delete roster state, and work is never auto-resumed.
- Removing a member attempts an interrupt, releases its in-progress tasks, and marks queued mail as failed. Removed names stay reserved so historical task owners remain unambiguous.

---

## Security and safety

- Teammates are ordinary child sessions. Each teammate runs under the target agent's permission rules plus the session-scoped rules in effect when the child session is created. The plugin adds no grants and passes no per-teammate permissions override.
- `team_spawn` asserts OpenCode's `subagent` permission. `team_send`, `team_interrupt`, `team_remove`, `team_disband`, and task mutations assert the custom `team` action; the resources are coarse categories (`send`, `interrupt`, `remove`, `disband`, `task:create`, `task:update`, `task:delete`). Read-only tools do not prompt.
- OpenCode's base agent policy allows every action, so custom `team` actions are allowed by default. Add explicit `ask` or `deny` rules for `remove`, `disband`, and `task:delete` if you want those gated.
- `team_remove` and `team_disband` are lead-only and permission-gated. `team_disband` deletes shared roster, task, and message state; it does not delete child sessions unless `delete_sessions: true` is passed. `team_remove` has the equivalent `delete_session` option. Both are destructive when deletion or worktree cleanup is enabled.
- All members share one working directory unless they were spawned with `worktree: true`. Worktree isolation reduces filesystem collisions but is not a security boundary: teammates still run under the same OpenCode permissions, and the plugin does not merge, review, or push their branches. `write_scopes` remains advisory. Worktrees are not removed by default because they may contain uncommitted work.
- Message text and task descriptions are stored as plain JSON in plugin storage and are visible to team members through tools. Do not put secrets in messages or teammate final replies.
- A seeded parent-context excerpt becomes part of the child's prompt and may contain sensitive conversation text. Seeding is opt-in and capped; the excerpt itself is not persisted in plugin storage, but it is sent to the teammate's model.
- Plugin storage and the per-team mutex are local to one OpenCode server process. Multiple servers on the same project are not coordinated.

---

## Current limitations

- **Cross-location worktree writes.** A worktree teammate may be served by a plugin instance in that worktree. Instances in one server process share the team lock table; separate server processes are still not coordinated, so task revisions remain the final guard.
- **Single process.** The task-board mutex is in-process. Multiple OpenCode servers on one project are not coordinated.
- **Opt-in worktree isolation, no merge.** `team_spawn({ worktree: true })` isolates a teammate in a Git worktree, but the plugin does not merge, rebase, push, or delete that branch. Cleanup is opt-in through `team_remove`/`team_disband`; a dirty worktree is left in place and the failure is reported.
- **Shared checkout by default.** Without `worktree: true`, all members share one checkout and `writeScopes` is advisory. There is still no filesystem lock.
- **Emulated messaging.** `session.prompt` delivers a user-role message, not a native agent-message event. Delivery is acceptance-based; stable prompt IDs make transport retries idempotent, but a crash can still leave a queued message for manual retry.
- **No automatic replay.** Restart reconciliation marks missing members and fails their queued mail; it does not auto-resume work or resend messages.
- **No team transfer.** The team is keyed by and led by the lead session. `team_disband` or deletion of the lead session removes shared state; there is no ownership transfer.
- **Child sessions and worktrees outlive membership.** `team_remove` and `team_disband` do not delete child sessions unless `delete_session`/`delete_sessions` is true, and do not remove worktrees unless `remove_worktree`/`remove_worktrees` is true. Removed members lose team-tool access, but an inbox item already admitted by the host may still run later. Delete the session when that matters.
- **Bounded history.** Delivered/failed messages beyond `maxMessages` are pruned; queued messages are retained but queues are capped per target (`MESSAGE_QUEUE_FULL`). Deleted tasks and removed members are evicted past retention bounds while task IDs (monotonic counters) and member names (reserved-names list) are never reused. At startup the plugin sweeps sessions/worktrees left unrecorded by a killed spawn.
- **Usage is a cache.** `cost` and `tokens` come from session metadata events; use OpenCode's session data for authoritative billing. The cost cap is checked on usage events, so one in-flight turn can slightly exceed it before the interrupt lands.
- **Not known to appear in the native subagent catalog.** Plugin-created child sessions are real child sessions with auto-reports, but the plugin keeps its own roster and does not rely on a native catalog entry.
- **Auto-report noise.** A child's last reply wakes the lead whenever it finishes. Teammates should send concise final results.
- **Interactive TUI dialog.** The dialog can interrupt, remove, message, and disband with confirmations; spawning and detailed task edits remain model tools, and message bodies are not rendered. The command, no-team state, one-member roster, message flow, and close/reopen were verified in a real terminal; long-roster scrolling remains manual QA.
- **Agent tool policy.** Spawn rejects agents whose permission ruleset denies the required team tools. `explore` is rejected; use `general` or another agent that allows `team_list`, `team_send`, `team_task_list`, `team_task_get`, and `team_task_update`.
- **No true fork.** Teammates start as fresh child sessions. `seed_context: true` copies a truncated, text-only excerpt of the lead's recent conversation; it does not copy tool calls, files, snapshots, reasoning, or revert state. See [ADR 0007](docs/adr/0007-fork-via-context-handoff.md).
- **Experimental API.** OpenCode V2 plugin APIs can change; pin the OpenCode version you test.

---

## Development

Requires Bun (tested with Bun 1.4.5) and OpenCode 2.4.5.

```sh
bun install
bun run typecheck
bun test
bun run smoke
bun run check
```

The suite covers the domain layer, task board, storage normalization, coordinator, plugin registration, tool handlers and permissions, the OpenCode runtime adapter, concurrency, restart reconciliation, message retention, the RPC state/control handlers, and the TUI module (typecheck + import).

Project layout:

```text
src/
  index.ts        Plugin entry and setup
  tools.ts        Model-facing tool registration
  config.ts       Options, defaults, clamping
  names.ts        Member name validation
  validation.ts   Runtime input validation
  service.ts      Team coordinator
  task-board.ts   Task DAG + CAS transitions
  messages.ts     Bounded message retention
  store.ts        Plugin storage adapter + memory store
  runtime.ts      OpenCode session/worktree adapter + runtime seam
  agent-policy.ts Team-tool permission evaluation
  skill.ts        Lead-facing Agent Teams skill content
  sync.ts         Per-team mutex + event waiter
  prompts.ts      Teammate policy and assignment prompt
  types.ts        Domain types
  state.ts        Bounded state projection for RPC/TUI
  rpc.ts          Typed state and control RPC contract
  tui.tsx         Interactive centered TUI dialog and commands
  tui-error.ts    Plain-object RPC error formatting
docs/             Product, architecture, API, validation, roadmap
tests/            Unit, coordinator, tool-layer, runtime-adapter, RPC, and plugin-wiring tests
examples/         Example OpenCode config
```

---

## Documentation

- [Research and validation](docs/01-research.md)
- [Product requirements](docs/02-product-requirements.md)
- [Architecture](docs/03-architecture.md)
- [Implementation plan](docs/04-implementation-plan.md)
- [Tool contracts](docs/05-tool-contracts.md)
- [Testing and validation](docs/06-testing-and-validation.md)
- [Roadmap and risks](docs/07-roadmap-and-risks.md)
- [Configuration and operations](docs/08-configuration-and-operations.md)
- [Compatibility](docs/09-compatibility.md)
- [Development log](docs/10-development-log.md)
- [Usage, budgets, and structured results](docs/11-usage-budget-and-results.md)
- [RPC and TUI panel](docs/12-rpc-and-tui.md)
- [ADR 0007: no true fork; context handoff](docs/adr/0007-fork-via-context-handoff.md)
- [ADR 0008: adopt RPC and TUI](docs/adr/0008-adopt-rpc-and-tui.md)
- [ADR 0009: opt-in worktree isolation](docs/adr/0009-opt-in-worktree-isolation.md)
- [ADR 0010: interactive TUI controls](docs/adr/0010-interactive-tui-controls.md)
- [ADRs](docs/adr/)
- [Contributing](CONTRIBUTING.md)
- [Security](SECURITY.md)

---

## License

MIT. See [LICENSE](LICENSE).
