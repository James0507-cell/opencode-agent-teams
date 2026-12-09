# Architecture

**Status:** 0.4.0 — hardened coordination core plus usage/cost tracking, structured results with a completion gate, predicate waits, owner wake-ups on assignment/unblock, an interactive RPC/TUI panel, optional worktree isolation, and opt-in parent-context handoff. True fork remains unavailable in the 2.4.5 server plugin API (ADR 0007).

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
  config.ts       Options, defaults, clamping.
  names.ts        Member name validation and default naming.
  validation.ts   Runtime input validation helpers.
  service.ts      Team coordinator: resolve team, spawn, send, wait, interrupt,
                  remove, disband, message/task operations, event handling.
  task-board.ts   Pure task operations: create, CAS update, dependency validation,
                  write-scope warnings, summaries.
  messages.ts     Bounded message retention; queued messages are never pruned.
  store.ts        TeamStore interface; plugin-storage adapter; memory store;
                  JSON normalization.
  runtime.ts      TeamRuntime seam; OpenCode adapter over session/agent/worktree APIs.
  agent-policy.ts Team-tool permission evaluation for spawn-time validation.
  sync.ts         KeyedMutex (per-team serialization) + TeamNotifier (event wait).
  prompts.ts      Team policy and teammate assignment prompt.
  types.ts        Domain types, config, errors, summary shapes.
  state.ts        Bounded state projection for RPC/TUI.
  rpc.ts          Typed `team.state` and control RPC contract.
  tui.tsx         Interactive TUI centered dialog and commands.
  skill.ts        Lead-facing Agent Teams usage skill.
```

### 2.1 Plugin entry

`index.ts`:

1. Reads plugin options.
2. Returns early if disabled.
3. Creates `PluginStorageTeamStore`, `createOpenCodeRuntime`, and `TeamService`.
4. Calls `service.hydrate()` to rebuild the session index, verify member sessions, prune retained messages, and reconcile member status with session evidence. A storage failure is logged and does not prevent tool registration.
5. Registers `TeamRpc` state/control methods, with a disposal hook.
6. Registers the lead-facing `agent-teams` skill through `ctx.skill.transform`, with a disposal hook.
7. Registers the thirteen tools in one `ctx.tool.transform`.
8. Starts `service.watch(ctx, signal)` in the background.
9. Returns a cleanup function that aborts the event loop and disposes the RPC and skill registrations.

### 2.2 Coordinator

`TeamService` is the only component that mutates teams. It:

- resolves the caller's team from the session index, or from storage;
- creates a team for a root session on demand for spawn/task-create, serialized through an init lock; reads never create a team;
- serializes mutations per team with `KeyedMutex`;
- calls the task board for task transitions;
- stores messages before prompting targets, then applies retention;
- removes members and releases their tasks or disbands the team;
- notifies waiters after mutations and events.

### 2.3 Runtime seam

`TeamRuntime` isolates OpenCode:

```ts
interface TeamRuntime {
  getAgent(agentID): Promise<RuntimeAgent | undefined>;
  getSession(sessionID): Promise<RuntimeSession | undefined>;
  createChild(input): Promise<{ sessionID: string }>;
  prompt(input): Promise<{ messageID?: string }>;
  interrupt(sessionID, signal?): Promise<{ interrupted: boolean }>;
  removeSession(sessionID, signal?): Promise<void>;
  getConversationText(sessionID, maxChars, signal?): Promise<string | undefined>;
  createWorktree(name, signal?): Promise<{ directory: string }>;
  removeWorktree(directory, signal?): Promise<void>;
}
```

`getAgent` and `getSession` return `undefined` only for confirmed not-found errors; transient failures propagate so callers do not mistake them for deletion. `createChild` accepts `location?: { directory }`, passed through to `session.create`. Worktree creation uses `ctx.worktree.create({ projectID: ctx.location.project.id, name })`; removal uses `force: false` so uncommitted work is never discarded implicitly. Adapter failures are wrapped as `WORKTREE_CREATE_FAILED`, `WORKTREE_REMOVE_FAILED`, or `ABORTED`.

A worktree child session runs in a plugin instance whose location is the worktree, not the lead's checkout. The coordinator admits that session only when its `TeamMember.worktree` equals the instance location; unrelated locations and unlocated legacy teams remain isolated.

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

Each value is a `TeamRecord` with `schemaVersion: 1`. `normalizeTeam` fills missing optional fields so older records do not break the plugin. Terminal message history is capped by `maxMessages` (default 200) with queued messages always retained (effective retention is max(queued, cap)), and terminal messages are kept newest-first. `team_message_list` exposes retained messages for recovery and diagnostics.

### 2.6 Usage and structured results

Session metadata events cause the coordinator to copy `cost` and token counters onto the member (`usageUpdatedAt` records freshness). When `maxMemberCostUsd` is positive and the reported cost reaches it, the member is marked `budgetExceeded`, failed, interrupted outside the team lock, and refused further `team_send` work. Usage is a cache, not an accounting ledger.

`team_spawn({ result_schema })` validates the schema with Ajv at spawn and stores it on the member. `team_result` reads the member's last assistant reply from session context, parses it (including fenced JSON), and validates it against the schema. Results are not persisted in team storage.

### 2.7 RPC and TUI

The server registers `TeamRpc` (id `opencode.agent-teams`) after hydration. `state` takes the lead session ID and returns a bounded, versioned projection from `state.ts`; it never creates a team and contains no message bodies. `interrupt`, `remove`, `disband`, and `send` wrap the same service mutations as the model tools (asserting configured `team` permissions when the host permission handler is injected). The TUI part (`src/tui.tsx`) is a separate plugin id and opens a centered dialog via palette/slash commands (there is no `session.panel` contribution), calling the RPC through the host client. It polls every two seconds, refreshes on session events, and provides focused keyboard controls for selecting, interrupting, removing, messaging, and disbanding; destructive actions use host confirmation dialogs. Spawning and task-board edits remain model tools.

---

## 3. Data model

```ts
TeamRecord {
  schemaVersion: 1
  id: string                 // lead session ID
  leadSessionID: string
  generation: string         // immutable per-team incarnation
  location?: string          // canonical project directory, when known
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
  removedAt?: number          // set on removal or confirmed session deletion
  lastEventAt?: number        // event timestamp ordering guard
  lastEventSeq?: number       // durable event ordering guard
  lastError?: string          // last execution failure, cleared on the next turn
  cost?: number               // cached session cost
  tokens?: { input, output, reasoning, cacheRead, cacheWrite }
  usageUpdatedAt?: number     // last usage metadata event
  budgetExceeded?: boolean    // cost cap reached; new work refused
  resultSchema?: object       // optional JSON Schema for the final reply
  worktree?: string           // isolated worktree directory, if spawned with worktree: true
  seededContext?: boolean     // assignment included a parent-context excerpt
  contextSeedChars?: number   // size of that excerpt
}

TeamTask {
  id: string                 // task-<n>
  generation: string         // team incarnation that created the task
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

The lead session ID is the team ID. A per-team `generation` distinguishes re-created teams that reuse the same lead session and task/message IDs. There is no separate team object to create before the first member or task. This mirrors DSH's current `TeamId = root SessionId`, with an incarnation guard.

### 3.2 Member status

Status is a cache of runtime activity, not a task outcome:

- `starting` — child created, assignment not yet accepted.
- `running` — assignment accepted or execution started.
- `inactive` — idle or interrupted.
- `failed` — execution failed or assignment delivery failed.
- `removed` — removed by the lead or its session was confirmed deleted.

The event router updates status from `session.status`, `session.execution.*`, `session.idle`, and `session.deleted`. Durable events are ordered by their per-session `durable.seq`; ephemeral events are ordered by `created`. A removed member never returns to an active status from a late event. On reconnect, the router fetches session `time`/`outcome` outside the team lock and applies the result only if no newer event advanced the member, so missed busy/completion events can be repaired. A terminal `outcome` is ignored when neither `time.busy` nor `time.idle` exists and the member is still `starting`/`running`, because it may describe the previous turn.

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

  L->>T: team_spawn({name, agent, task, worktree?})
  T->>T: permission.assert("subagent", agent)
  T->>S: spawn(leadSessionID, input)
  S->>S: resolve/create team; require lead
  S->>R: getAgent(agent)
  R-->>S: mode
  opt worktree: true
    S->>R: createWorktree(name)
    R-->>S: directory
  end
  S->>R: createChild({parentID, agent, model, location?})
  R->>C: create child session
  R-->>S: child sessionID
  S->>S: add member; persist
  S->>R: prompt(child, assignment)
  R->>C: start assignment
  S->>S: member running; persist; notify
  S-->>T: member + summary
  T-->>L: JSON result
```

The child's parent is the lead, so OpenCode automatically sends the child's last reply to the lead when it finishes. With `worktree: true`, the worktree path is stored on the member, returned in the summary, and included in the assignment prompt, which states that the lead uses a different checkout.

Spawn does not hold the team lock across runtime I/O (agent lookup, seed-context read, worktree/session creation, assignment prompt). It runs in short locked phases around unlocked I/O: a reservation phase records the member name and capacity slot in-process so concurrent spawns cannot double-book either (released on every failure path), a commit phase persists the `starting` member after revalidating generation/lead/capacity/name, and a finalize phase transitions only a still-`starting` member to `running`/`failed` from the prompt outcome. A hung prompt or slow worktree creation therefore no longer freezes unrelated same-team operations or event handling.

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

  T->>S: updateTask({id, generation, revision, action: "claim"})
  S->>M: lock(teamID)
  S->>St: load team
  S->>B: validate generation, revision, deps, status
  B-->>S: task in_progress, revision+1
  S->>St: save team
  S->>S: notify
  S-->>T: task + summary
```

`complete` repeats the same path with owner/lead authorization. A stale generation or revision fails before mutation.

---

### 4.4 Remove and disband

```mermaid
sequenceDiagram
  participant L as Lead session
  participant S as TeamService
  participant R as Runtime
  participant St as Storage

  L->>S: team_remove({name, delete_session?, remove_worktree?})
  S->>S: lock team; require lead
  S->>R: interrupt(member)
  S->>St: status=removed; release owned tasks; fail queued mail
  opt remove_worktree
    S->>R: removeWorktree(recorded path)
  end
  S->>R: remove session when delete_session
  S-->>L: member + releasedTasks + failedMessages + worktree errors

  L->>S: team_disband({delete_sessions?, remove_worktrees?})
  S->>S: lock team; require lead
  S->>R: interrupt every non-removed member
  S->>St: remove team record
  S->>R: remove child sessions when delete_sessions
  S->>R: remove recorded worktrees when remove_worktrees
  S-->>L: teamID + interrupted + deletedSessions + removedWorktrees + errors
```

Removal writes a tombstone instead of deleting the member, so historical task owners and messages keep a referent. Disband deletes the whole team record. Both operations are lead-only and permission-gated. Child sessions are kept by default; `delete_session`/`delete_sessions` removes them when the operator wants to stop parked inbox items as well. Worktrees are also kept by default because they may contain uncommitted work. `remove_worktree`/`remove_worktrees` removes them non-forced and reports failures; a successful member worktree removal clears the recorded path.

---

## 5. Concurrency and persistence

### 5.1 Per-team mutex

`KeyedMutex` chains promises by team ID. The table is process-wide (`sharedTeamLocks`), so multiple plugin instances loaded for different locations in the same server serialize their team writes. All mutations that read-modify-write a `TeamRecord` run under it:

- first-team creation (a separate `team-init:<sessionID>` key);
- spawn (name allocation, member limit, member insert);
- send (message ID allocation, message insert, retention);
- task create/update;
- event status updates;
- message delivery marking;
- member removal, disband, and lead-deletion cleanup.

Reads (`team_list`, `team_message_list`, `team_task_list`, `team_task_get`) do not lock; they read the last persisted snapshot.

Background status and usage events are applied only by the instance whose location matches the team's location. A worktree-location instance can serve its member's tool calls but does not write roster/status state from the event stream.

### 5.2 Revision and generation CAS

Task updates require the caller's `generation` and `revision`. The task board checks both before any mutation. Since the read-check-write is inside the mutex, two concurrent updates in one server cannot both commit from the same revision, and a stale generation cannot mutate a re-created team's task.

### 5.3 Restart

`hydrate()`:

1. Scans all `team/` keys.
2. For each team, reloads it and applies hydration under the shared team lock, so a concurrent mutation cannot be overwritten by a stale startup snapshot.
3. Verifies the lead session. If the lead is confirmed missing, deletes the team record and stops processing that team.
4. Rebuilds `sessionIndex`.
5. Prunes retained terminal messages above `maxMessages`.
6. Verifies each non-removed member's session. Confirmed-missing sessions are marked `removed`, their in-progress tasks are released, and queued mail is failed.
7. Reconciles each surviving member's status with its session snapshot, using the same evidence rules as resync: a busy timestamp (`busy > idle`) keeps the member `running` (clearing any stale error), an explicit `failed` outcome maps to `failed`, a succeeded/interrupted outcome maps to `inactive`, and with no timestamp to trust a `starting`/`running` member is left unchanged rather than reported idle on a guess. A member still over its cost cap keeps its budget-failed status and error.
8. Persists changed teams.
9. Does **not** auto-resume work or replay queued messages.

Transient session lookup failures are logged and leave the member's stored status untouched without deleting roster state. A missing lookup is retried once before it is treated as confirmed deletion. Legacy records without a `location` are adopted only by a location that can see their lead; otherwise they are skipped, not deleted. The lead can inspect queued messages with `team_message_list`, resend with `team_send`, remove a member with `team_remove`, or clear the team with `team_disband`.

### 5.4 Multi-process

Out of scope. The mutex is in-process. Multiple plugin instances in one server process share the lock table, but two OpenCode server processes sharing a project are not coordinated; storage writes can race. Document this; a future version could use a lease/CAS store or a session-log journal.

A worktree teammate may be served by a plugin instance in the worktree location. Cross-location access is limited to the session recorded on `TeamMember.worktree`, and same-process instances share the lock table. Separate server processes are not serialized; task generations and revisions still reject stale task writes.

---

## 6. Permissions

| Action | Permission action | Resource |
|---|---|---|
| `team_spawn` | `subagent` | agent ID |
| `team_send` | `team` | `send` |
| `team_interrupt` | `team` | `interrupt` |
| `team_remove` | `team` | `remove` |
| `team_disband` | `team` | `disband` |
| `team_task_create` | `team` | `task:create` |
| `team_task_update` | `team` | `task:update` / `task:delete` |
| `team_list`, `team_wait`, `team_message_list`, `team_task_list`, `team_task_get` | none | — |

Spawn intentionally reuses OpenCode's `subagent` permission action so existing subagent policy applies. The coordinator also enforces:

- lead-only spawn/interrupt/remove/disband/reassign;
- membership for all team tools, including active-member checks for removed sessions;
- owner-or-lead for complete/release/reopen/edit/delete;
- agent mode `subagent` or `all`.

Each teammate runs under the target agent's permission rules plus the session-scoped rules in effect when the child session is created. The plugin adds no grants and supplies no `permissions` override on create.

---

## 7. Failure handling

| Failure | Behavior |
|---|---|
| Agent not found / primary-only | `TeamError`, model-visible result; no child created. |
| Team full / name taken | `TeamError`; no child created. |
| `session.create` fails | `SESSION_CREATE_FAILED`; no member persisted. An isolated worktree created for the attempt is removed best-effort. |
| Worktree creation fails | `WORKTREE_CREATE_FAILED`; no child session or member persisted. |
| Spawn persistence fails | Child session and isolated worktree removed best-effort; `SPAWN_STORE_FAILED`. |
| Worktree cleanup fails | Member/session removal or disband still succeeds; `worktreeRemoveError` or an entry in `errors` reports the failure. |
| Assignment prompt fails | Member persisted as `failed`; error includes child session ID. |
| Message prompt fails | Message persisted as `failed`; error returned. |
| Task stale revision | `TASK_STALE_REVISION` with current revision. |
| Stale team/task generation | `TEAM_GENERATION_CHANGED` / `TASK_GENERATION_MISMATCH`; the caller re-reads. |
| Malformed tool input | `INVALID_ARGUMENT`; no mutation. |
| Dependency cycle/missing | `TASK_CYCLE` / `TASK_DEPENDENCY_NOT_FOUND`. |
| Delete/reopen with dependents | `TASK_HAS_DEPENDENTS` / `TASK_HAS_ACTIVE_DEPENDENTS`; completed tasks cannot gain incomplete dependencies. |
| Unsupported/corrupt storage record | `TEAM_SCHEMA_UNSUPPORTED` / `TEAM_RECORD_UNREADABLE`; the record is not overwritten. |
| Event subscription ends | Plugin logs the failure; tools still work from storage. |
| Restart | Confirmed-missing members removed; surviving members reconciled from session evidence (busy stays running, explicit outcomes apply, no evidence leaves status unchanged); no auto-resume. |
| Transient session lookup during hydrate | Logged; member status untouched. |
| Lead session deleted | Team storage removed; child sessions are left to OpenCode. |
| Member removed or session deleted | In-progress tasks released, queued mail failed, name reserved; optional session and worktree deletion. |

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

- **GUI part** — a desktop panel with the same data through the existing `TeamRpc` contract.
- **Session-log journal** — append task/message events to session instructions or synthetic messages for replay/audit.
- **True fork mode** — only if a future OpenCode server plugin API exposes `ctx.session.fork`; the current alternative is the text-only `seed_context` handoff (ADR 0007).
- **Budget enforcement extensions** — team-level (not just per-member) caps and pre-turn admission checks; the current guard reacts to usage events.
- **Worktree review and merge** — inspect a teammate's branch, summarize its diff, and offer an explicit merge or cleanup step beyond the current create/remove lifecycle.
