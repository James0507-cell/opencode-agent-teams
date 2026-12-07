# Architecture

**Status:** MVP scaffold; server-side core implemented.

---

## 1. Context

```mermaid
flowchart LR
  Human[Human operator] -->|prompts| Lead[Lead OpenCode session]
  Lead -->|team_spawn| Plugin[Agent Teams plugin]
  Plugin -->|session.create parentID| Child[Teammate child session]
  Child -->|team_send / task tools| Plugin
  Plugin -->|storage| Store[(Plugin storage)]
  Plugin -->|event.subscribe| Events[OpenCode event stream]
  Child -->|auto background-result| Lead
  Lead -->|team_wait / team_list| Plugin
```

The plugin runs inside the OpenCode server. It is not a separate process and does not own an agent loop. It coordinates ordinary sessions.

---

## 2. Components

```text
src/
  index.ts        Plugin entry; config, store, runtime, service, tool registration,
                  event subscription, cleanup.
  tools.ts        Model-facing tool schemas + execute handlers + permission assertions.
  service.ts      Team coordinator: resolve team, spawn, send, wait, interrupt,
                  task operations, event handling.
  task-board.ts   Pure task operations: create, CAS update, dependency validation,
                  write-scope warnings, summaries.
  store.ts        TeamStore interface; plugin-storage adapter; memory store;
                  JSON normalization.
  runtime.ts      TeamRuntime seam; OpenCode adapter over session/agent APIs.
  sync.ts         KeyedMutex (per-team serialization) + TeamNotifier (event wait).
  prompts.ts      Team policy and teammate assignment prompt.
  types.ts        Domain types, config, errors, summary shapes.
```

### 2.1 Plugin entry

`index.ts`:

1. Reads plugin options.
2. Returns early if disabled.
3. Creates `PluginStorageTeamStore`, `createOpenCodeRuntime`, and `TeamService`.
4. Calls `service.hydrate()` to rebuild the session index and mark non-terminal members inactive.
5. Registers the nine tools in one `ctx.tool.transform`.
6. Starts `service.watch(ctx, signal)` in the background.
7. Returns a cleanup function that aborts the event loop.

### 2.2 Coordinator

`TeamService` is the only component that mutates teams. It:

- resolves the caller's team from the session index, or from storage;
- creates a team for a root session on demand;
- serializes mutations per team with `KeyedMutex`;
- calls the task board for task transitions;
- stores messages before prompting targets;
- notifies waiters after mutations and events.

### 2.3 Runtime seam

`TeamRuntime` isolates OpenCode:

```ts
interface TeamRuntime {
  getAgent(agentID): Promise<RuntimeAgent | undefined>;
  getSession(sessionID): Promise<RuntimeSession | undefined>;
  createChild(input): Promise<{ sessionID: string }>;
  prompt(input): Promise<{ messageID?: string }>;
  wait(sessionID, signal?): Promise<void>;
  interrupt(sessionID): Promise<void>;
}
```

Unit tests use `FakeRuntime`; production uses `createOpenCodeRuntime(ctx)`.

### 2.4 Task board

`task-board.ts` is pure-ish: it mutates a `TeamRecord` under the coordinator's lock and returns the task. It owns:

- ID allocation (`task-<n>`);
- revision increments;
- dependency validation and cycle detection;
- status transitions;
- owner authorization;
- write-scope normalization and overlap warnings;
- active-task limit.

### 2.5 Storage

`ctx.storage` is durable plugin-scoped JSON. Keys are:

```text
team/<leadSessionID>
```

Each value is a `TeamRecord` with `schemaVersion: 1`. `normalizeTeam` fills missing optional fields so older records do not break the plugin.

---

## 3. Data model

```ts
TeamRecord {
  schemaVersion: 1
  id: string                 // lead session ID
  leadSessionID: string
  title: string
  createdAt: number
  updatedAt: number
  members: TeamMember[]
  tasks: TeamTask[]
  messages: TeamMessage[]
  nextTaskNumber: number
  nextMessageNumber: number
}

TeamMember {
  name: string
  sessionID: string
  agent: string
  model?: { id, providerID, variant? }
  description: string
  status: "starting" | "running" | "inactive" | "failed" | "removed"
  createdAt: number
  updatedAt: number
}

TeamTask {
  id: string                 // task-<n>
  revision: number           // starts at 1
  subject: string
  description: string
  status: "pending" | "in_progress" | "completed" | "deleted"
  owner?: { sessionID, name }
  blockedBy: string[]
  writeScopes: string[]
  createdAt: number
  updatedAt: number
}

TeamMessage {
  id: string                 // msg-<n>
  from: { sessionID, name }
  to: { sessionID, name }
  text: string
  status: "queued" | "delivered" | "failed"
  createdAt: number
  deliveredAt?: number
}
```

### 3.1 Team identity

The lead session ID is the team ID. There is no separate team object to create before the first member or task. This mirrors DSH's current `TeamId = root SessionId`.

### 3.2 Member status

Status is a cache of runtime activity, not a task outcome:

- `starting` — child created, assignment not yet accepted.
- `running` — assignment accepted or execution started.
- `inactive` — idle or interrupted.
- `failed` — execution failed or assignment delivery failed.
- `removed` — session deleted.

The event router updates status from `session.execution.*`, `session.idle`, and `session.deleted`.

---

## 4. Flows

### 4.1 Spawn

```mermaid
sequenceDiagram
  participant L as Lead session
  participant T as team_spawn tool
  participant S as TeamService
  participant R as OpenCode runtime
  participant C as Child session

  L->>T: team_spawn({name, agent, task})
  T->>T: permission.assert("subagent", agent)
  T->>S: spawn(leadSessionID, input)
  S->>S: resolve/create team; require lead
  S->>R: getAgent(agent)
  R-->>S: mode
  S->>R: createChild({parentID, agent, model, metadata})
  R->>C: create child session
  R-->>S: child sessionID
  S->>S: add member; persist
  S->>R: prompt(child, assignment)
  R->>C: start assignment
  S->>S: member running; persist; notify
  S-->>T: member + summary
  T-->>L: JSON result
```

The child's parent is the lead, so OpenCode automatically sends the child's last reply to the lead when it finishes.

### 4.2 Send and wait

```mermaid
sequenceDiagram
  participant A as Actor session
  participant S as TeamService
  participant St as Storage
  participant R as Runtime
  participant B as Target session

  A->>S: send({to, message})
  S->>S: resolve team; resolve target; validate
  S->>St: store message queued
  S->>R: prompt(target, "Agent <name> sent...")
  R->>B: steer or queue message
  S->>St: mark delivered
  S->>S: notifier.notify(teamID)
  S-->>A: messageID + summary

  A->>S: wait(timeout)
  S->>S: notifier.wait(teamID, timeout, signal)
  B-->>S: session.idle event
  S->>St: member inactive
  S->>S: notifier.notify(teamID)
  S-->>A: timedOut=false + summary
```

### 4.3 Task claim/complete

```mermaid
sequenceDiagram
  participant T as Teammate
  participant S as TeamService
  participant M as Mutex
  participant B as Task board
  participant St as Storage

  T->>S: updateTask({id, revision, action: "claim"})
  S->>M: lock(teamID)
  S->>St: load team
  S->>B: validate revision, deps, status
  B-->>S: task in_progress, revision+1
  S->>St: save team
  S->>S: notify
  S-->>T: task + summary
```

`complete` repeats the same path with owner/lead authorization. A stale revision fails before mutation.

---

## 5. Concurrency and persistence

### 5.1 Per-team mutex

`KeyedMutex` chains promises by team ID. All mutations that read-modify-write a `TeamRecord` run under it:

- spawn (name allocation, member limit, member insert);
- send (message ID allocation, message insert);
- task create/update;
- event status updates;
- message delivery marking.

Reads (`team_list`, `team_task_list`) do not lock; they read the last persisted snapshot.

### 5.2 Revision CAS

Task updates require the caller's `revision`. The task board checks it before any mutation. Since the read-check-write is inside the mutex, two concurrent updates in one server cannot both commit from the same revision.

### 5.3 Restart

`hydrate()`:

1. Scans all `team/` keys.
2. Rebuilds `sessionIndex`.
3. Marks `starting`/`running` members `inactive`.
4. Persists changed teams.
5. Does **not** auto-resume.

The lead can call `team_list` to inspect state and `team_send` to wake a teammate.

### 5.4 Multi-process

Out of scope. The mutex is in-process. If two OpenCode servers share a project and both load the plugin, storage writes can race. Document this; a future version could use a lease/CAS store or a session-log journal.

---

## 6. Permissions

| Action | Permission action | Resource |
|---|---|---|
| `team_spawn` | `subagent` | agent ID |
| `team_send` | `team` | `send:<target>` |
| `team_interrupt` | `team` | `interrupt:<target>` |
| `team_task_create` | `team` | `task:create` |
| `team_task_update` | `team` | `task:<id>:<action>` |
| `team_list`, `team_task_list`, `team_task_get`, `team_wait` | none | — |

Spawn intentionally reuses OpenCode's `subagent` permission action so existing subagent policy applies. The coordinator also enforces:

- lead-only spawn/interrupt/reassign;
- membership for all team tools;
- owner-or-lead for complete/release/edit/delete;
- agent mode `subagent` or `all`.

Child sessions inherit the parent's permission rules unless the plugin supplies `permissions` on create (currently it does not).

---

## 7. Failure handling

| Failure | Behavior |
|---|---|
| Agent not found / primary-only | `TeamError`, model-visible result; no child created. |
| Team full / name taken | `TeamError`; no child created. |
| `session.create` fails | Error propagates; no member persisted. |
| Assignment prompt fails | Member persisted as `failed`; error includes child session ID. |
| Message prompt fails | Message persisted as `failed`; error returned. |
| Task stale revision | `TASK_STALE_REVISION` with current revision. |
| Dependency cycle/missing | `TASK_CYCLE` / `TASK_DEPENDENCY_NOT_FOUND`. |
| Event subscription ends | Plugin logs the failure; tools still work from storage. |
| Restart | Members marked inactive; no auto-resume. |

The plugin never swallows a permission rejection. `ctx.permission.assert` errors propagate as tool failures, ending the step if the user rejects.

---

## 8. Why not the alternatives?

### MCP server

An MCP server would need to drive the OpenCode HTTP API from outside the server, manage auth, and approximate child-session lifecycle. It cannot subscribe to in-process events as naturally and adds a second process. Rejected.

### OpenCode fork

A fork could add first-class roster/task-board primitives and a native UI, but it creates a maintenance burden against a fast-moving V2 API. Rejected for the MVP; revisit only if the plugin API proves insufficient.

### Separate orchestrator

A standalone orchestrator would duplicate session, model, permission, and event handling. The plugin already has those through the host. Rejected.

---

## 9. Future architecture options

- **TUI part** — a task-board panel and roster status using the TUI plugin API.
- **GUI part** — a desktop panel with the same data through RPC.
- **Session-log journal** — append task/message events to session instructions or synthetic messages for replay/audit.
- **Fork mode** — use `ctx.session.fork` and wire the fork into the roster with a completed-prefix context.
- **Budget guard** — read session usage and enforce a token/cost ceiling per teammate.
- **Worktree strategy** — create a worktree per write-heavy teammate; still advisory, but reduces collisions.
