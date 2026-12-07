# OpenCode Agent Teams

**Status:** MVP scaffold with a working server-side core, tested against **OpenCode 2.4.5**.  
**Package:** `opencode-agent-teams` (local plugin; not yet published).

OpenCode Agent Teams adds a coordination layer on top of OpenCode's native subagent runtime:

- Named, durable teammates in child sessions.
- A shared task board with dependencies and compare-and-set revisions.
- Durable peer messaging, wait, and interrupt tools.
- A lead session that owns the team, mirroring DeepSeek Harness's current Team design.

It is a **plugin**, not a fork of OpenCode and not a separate agent runtime. Teammates are ordinary OpenCode child sessions with their own context, model, and permissions.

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

- `team_spawn` — create a named teammate in a child session, with an agent/model and an assignment.
- `team_list` — roster, status, capacity, task counts, message counts, write-scope warnings.
- `team_send` — durable message to the lead or another teammate, with `steer`/`queue` delivery.
- `team_wait` — event-driven wait for the next team activity; no polling.
- `team_interrupt` — stop a teammate's current turn.
- `team_task_create`, `team_task_list`, `team_task_get`, `team_task_update` — shared task board with `blockedBy`, revisions, ownership, and advisory `writeScopes`.
- Durable plugin storage, restart hydration, member/task caps, and permission checks.

**Live integration check:** a lead session called `team_spawn` with the `explore` agent, the child replied `ok`, the lead received the automatic `<background-result>` message, and `team_list` returned the roster. See [Testing & validation](docs/06-testing-and-validation.md).

---

## Install (local development)

1. Add the plugin to your OpenCode config.

```jsonc title="opencode.jsonc"
{
  "$schema": "https://opencode.ai/config.json",
  "plugins": [
    {
      "package": "/home/james0507/Projects/opencode-agent-teams",
      "options": {
        "maxMembers": 8,
        "maxTasks": 256,
        "defaultAgent": "general"
      }
    }
  ]
}
```

2. Reload OpenCode (`/reload`) or let the config watcher pick it up.

3. Ask the main agent to use the team tools:

```text
Use team_spawn to create a reviewer teammate, give it the diff review task,
then create a shared task with write_scopes and wait for it.
```

> The plugin must be loaded in the session's location. For a project-local install, put the plugin path in the project's `opencode.jsonc`; for all projects, put it in `~/.config/opencode/opencode.jsonc`.

---

## Configuration

All options are optional. Invalid values fall back to safe defaults.

| Option | Default | Meaning |
|---|---|---|
| `enabled` | `true` | Install but disable the tool surface. |
| `maxMembers` | `8` | Maximum teammates per team. |
| `maxTasks` | `256` | Maximum non-deleted tasks per team. |
| `maxMessageBytes` | `65536` | Maximum UTF-8 bytes in one message. |
| `defaultAgent` | `general` | Agent used when `team_spawn` omits `agent`. |
| `defaultDelivery` | `queue` | Default `team_send` delivery. |
| `waitTimeoutMs` | `30000` | Default `team_wait` timeout. |

---

## Tools

| Tool | Who | Purpose |
|---|---|---|
| `team_spawn` | Lead | Start a named teammate with an assignment. |
| `team_list` | All members | Roster, capacity, task/message counts, warnings. |
| `team_send` | All members | Message the lead or a peer; durable and at-least-once. |
| `team_wait` | All members | Wait for the next team event or timeout. |
| `team_interrupt` | Lead | Stop a teammate's current turn. |
| `team_task_create` | All members | Add a task with dependencies and write scopes. |
| `team_task_list` | All members | List/filter tasks. |
| `team_task_get` | All members | Read one task at its current revision. |
| `team_task_update` | Owner/Lead | Claim, complete, release, reopen, edit, reassign, delete. |

Tool inputs use `snake_case` (for example `blocked_by`, `write_scopes`, `timeout_ms`). Results use a compact JSON envelope:

```json
{ "ok": true, "team": { "...": "..." } }
```

Errors are returned as model-visible results:

```json
{ "ok": false, "error": { "code": "TASK_STALE_REVISION", "message": "..." } }
```

See [Tool contracts](docs/05-tool-contracts.md) for full semantics and schemas.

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
  team_task_update({ id: "task-1", revision: 1, action: "claim" })
  ... work ...
  team_task_update({ id: "task-1", revision: 2, action: "complete" })
  team_send({ to: "lead", message: "Auth inventory complete; 7 entry points." })

Lead:
  team_wait({ timeout_ms: 60000 })
  team_list({})
```

---

## How it works

- The **lead session ID is the team ID**. There is no separate team service.
- A teammate is created with `session.create({ parentID: leadSessionID, agent, model })`.
- OpenCode automatically sends the child's last reply to the lead as a `<background-result kind="subagent">` message and wakes the lead.
- `team_send` stores a message in plugin storage, then prompts the target session with sender framing. Delivery is at-least-once; the plugin records `queued` → `delivered`/`failed`.
- `team_wait` is event-driven. The event router watches `session.idle`, `session.execution.*`, `session.deleted`, and `session.inbox.delivered`, updates the roster, and notifies waiters.
- Tasks are stored in plugin storage and updated under a per-team in-process mutex with a revision check.

---

## Current limitations

- **Single process.** The task-board mutex is in-process. Multiple OpenCode servers on one project are not coordinated.
- **Shared checkout.** There is no worktree isolation, merge, or filesystem lock. `writeScopes` is advisory.
- **Emulated messaging.** `session.prompt` delivers a user-role message, not a native agent-message event. Delivery is at-least-once, not exactly-once.
- **No native subagent catalog entry.** Plugin-created child sessions are real child sessions with auto-reports, but the plugin keeps its own roster.
- **Auto-report noise.** A child's last reply wakes the lead whenever it finishes. Teammates should send concise final results.
- **No UI panel yet.** Tool results work; a TUI/GUI task board is planned.
- **Fresh children only.** Fork-context teammates are a later phase.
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

Project layout:

```text
src/
  index.ts        Plugin entry and setup
  tools.ts        Model-facing tool registration
  service.ts      Team coordinator
  task-board.ts   Task DAG + CAS transitions
  store.ts        Plugin storage adapter + memory store
  runtime.ts      OpenCode session adapter + runtime seam
  sync.ts         Per-team mutex + event waiter
  prompts.ts      Teammate policy and assignment prompt
  types.ts        Domain types
docs/             Product, architecture, API, validation, roadmap
tests/            30 unit/registration tests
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
- [ADRs](docs/adr/)

---

## License

MIT. See [LICENSE](LICENSE).
