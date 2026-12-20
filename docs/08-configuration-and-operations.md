# Configuration and operations

This guide covers the plugin options, permission setup, lifecycle behavior, troubleshooting, and storage cleanup for `opencode-agent-teams` 0.4.0.

---

## 1. Installation

```sh
git clone https://github.com/James0507-cell/opencode-agent-teams.git
cd opencode-agent-teams
bun install
```

Add the plugin to a project or global `opencode.jsonc`:

```jsonc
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
        "wakeOnTaskReady": true
      }
    }
  ]
}
```

Reload OpenCode (`/reload`) or let the config watcher pick it up. The plugin directory must have its dependencies installed; `src/index.ts` imports `@opencode/plugin`.

---

## 2. Options

All options are optional. Invalid types fall back to defaults; numeric values are clamped. Unknown keys, coercions, clamps, and invalid values are reported once at startup (config warnings plus an effective-config line), and a bare-string plugin registration (no options object) silently gets defaults — register with an options object to configure. State and locks are single-process: do not run two OpenCode servers against the same project expecting coordinated writes (whole-record writes are last-writer-wins across processes and can silently lose updates); there is no cross-process CAS or storage etag in the host storage API. Multi-process use is unsupported by decision — see [ADR 0011](adr/0011-single-process-storage.md).

| Option | Type | Default | Range | Meaning |
|---|---|---|---|---|
| `enabled` | boolean | `true` | — | Load the plugin without registering team tools when `false`. |
| `maxMembers` | number | `8` | 1–32 | Active (non-removed) teammates per team. |
| `maxTasks` | number | `256` | 1–1024 | Non-deleted tasks per team. |
| `maxMessageBytes` | number | `65536` | 1024–1,048,576 | Maximum UTF-8 bytes in one message. |
| `maxMessages` | number | `200` | 10–5000 | Retained messages per team. Queued mail is never dropped, but a send to a target already holding this many undelivered messages fails loudly with `MESSAGE_QUEUE_FULL` instead of growing the queue. |
| `defaultAgent` | string | `"general"` | — | Agent when `team_spawn` omits `agent`. |
| `defaultDelivery` | `"steer"` \| `"queue"` | `"queue"` | — | Default `team_send` delivery. |
| `waitTimeoutMs` | number | `30000` | 1000–300000 | Default `team_wait` timeout. |
| `maxMemberCostUsd` | number | `0` | 0–1,000,000 | Per-member cost cap in USD. `0` disables the guard; reaching it fails/interrupts the member and refuses new sends. |
| `maxMemberTokens` | number | `0` | 0–1e12 | Per-member token cap (all usage counters). `0` disables it; same consequence as the cost cap, works without provider cost. |
| `maxTeamCostUsd` | number | `0` | 0–1,000,000 | Team-wide cost cap across every member record. Once reached, new teammate work is refused with `TEAM_BUDGET_EXCEEDED` (admission control). |
| `maxTeamTokens` | number | `0` | 0–1e12 | Team-wide token cap across every member record. Same admission control as `maxTeamCostUsd`. |
| `maxSeedContextChars` | number | `20000` | 1000–100000 | Character cap for a `team_spawn({ seed_context: true })` parent-context excerpt. |
| `wakeOnTaskReady` | boolean | `true` | — | Message a task's owner when the lead assigns/reassigns it to them, or when a completion unblocks a task they own. |

---

## 3. Permissions

OpenCode's default agent policy allows every action. The plugin uses the custom `team` action with coarse resources; add explicit `ask`/`deny` rules to gate destructive categories:

| Action | Resource | Used by |
|---|---|---|
| `subagent` | target agent ID | `team_spawn` |
| `team` | `send` | `team_send` |
| `team` | `interrupt` | `team_interrupt` |
| `team` | `remove` | `team_remove` |
| `team` | `disband` | `team_disband` |
| `team` | `task:create` | `team_task_create` |
| `team` | `task:update` | claim/complete/release/reopen/edit/reassign |
| `team` | `task:delete` | delete |

Recommended project policy:

```jsonc
{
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

Read-only tools (`team_list`, `team_wait`, `team_message_list`, `team_task_list`, `team_task_get`) do not assert a permission.

---

## 4. Lifecycle

- **Team creation:** `team_spawn` or `team_task_create` from a root session creates the team record on demand. `team_list` and `team_task_list` are read-only and do not write storage.
- **Team identity:** the lead session ID is the team ID.
- **Active members:** `maxMembers` counts non-removed members. Removed names stay reserved.
- **Context handoff:** `team_spawn({ seed_context: true })` reads the lead's recent user/assistant text, caps it at `maxSeedContextChars`, and prepends it to the assignment as a labeled excerpt. It is text-only, not a fork; tool calls, files, snapshots, reasoning, and revert state are not copied. The excerpt is not stored in plugin storage. See [ADR 0007](adr/0007-fork-via-context-handoff.md).
- **Budget:** `maxMemberCostUsd` / `maxMemberTokens` cap each member; usage updates mark a member `budgetExceeded`, fail/interrupt it, and refuse later work. `maxTeamCostUsd` / `maxTeamTokens` cap the whole team and refuse new teammate work once exhausted; `team_list` carries `budget` and the TUI header shows it. See [Usage, budgets, and structured results](11-usage-budget-and-results.md).
- **Removal:** `team_remove` attempts an interrupt, releases in-progress tasks, fails queued mail, and leaves the child session intact by default. Pass `delete_session: true` to delete the session.
- **Disband:** `team_disband` attempts to interrupt every non-removed member and deletes the team record. Pass `delete_sessions: true` to delete all child sessions.
- **Lead deletion:** deleting the lead session removes the team record. Child sessions are handled by OpenCode.
- **No transfer:** a team cannot be transferred to another lead. Disband and create a new team.

Reads never resume work. After a restart, surviving members are reconciled from session evidence (busy members stay `running`), confirmed-missing sessions are removed, and queued messages are not replayed. Inspect queued messages with `team_message_list` and retry them with `team_send({ retry_id })` (same stable prompt ID).

---

## 5. Troubleshooting

| Symptom | Code | Cause and fix |
|---|---|---|
| Team tools are missing | — | Plugin disabled (`enabled: false`), not loaded for the location, or dependencies not installed. Check the server log and `/reload`. |
| Destructive actions are not gated | — | OpenCode's base policy allows every action. Add explicit `ask`/`deny` rules for `remove`, `disband`, and `task:delete`. |
| “not part of an Agent Team” | `TEAM_NOT_FOUND` | The session has no team. Spawn from a root lead, or call `team_task_create` from the root to initialize the team. |
| Only a root can create | `TEAM_NOT_ROOT` | A child session called `team_spawn`/`team_task_create` before joining a team. Only the lead spawns. |
| Lead-only action rejected | `TEAM_LEAD_ONLY` | A teammate called spawn/interrupt/remove/disband/reassign. Use the lead session. |
| Removed session denied | `NOT_A_TEAM_MEMBER` | The member was removed or the session is not in the team. Spawn a new teammate. |
| Agent rejected | `AGENT_NOT_SUBAGENT` | The chosen agent is primary-only. Use mode `subagent` or `all`. |
| Agent cannot use team tools | `AGENT_MISSING_TEAM_TOOLS` | The agent's ruleset denies part of the required teammate workflow (`team_list`, `team_send`, `team_message_list`, `team_task_create`, `team_task_list`, `team_task_get`, `team_task_update` and their `team` actions). Empty/`ask` rulesets pass (host prompts at call time). |
| Team is full | `TEAM_FULL` (with `{occupied, limit}` details) | `maxMembers` occupied slots (every non-removed member, including finished/failed). Remove a member or raise the cap. `NAME_EXHAUSTED` is a different failure: no default `agent-N` name is free. |
| Name rejected | `MEMBER_NAME_TAKEN` | Names are unique, including removed members. Choose another name. |
| Stale task update | `TASK_STALE_REVISION` | Re-read the task and pass its current generation and revision; details include `currentRevision`. |
| Stale generation | `TEAM_GENERATION_CHANGED` / `TASK_GENERATION_MISMATCH` | The team was disbanded/re-created or the task belongs to an old incarnation. Re-read the roster/task. |
| Malformed tool input | `INVALID_ARGUMENT` | A field had the wrong type or exceeded a limit. Check the tool schema. |
| Task blocked by a dependent | `TASK_HAS_DEPENDENTS` / `TASK_HAS_ACTIVE_DEPENDENTS` | Remove dependent edges or stop the dependent task before deleting/reopening the blocker. |
| Unsupported storage record | `TEAM_SCHEMA_UNSUPPORTED` / `TEAM_RECORD_UNREADABLE` | A future-version or corrupt team record is present. Do not overwrite it; inspect/migrate plugin storage. |
| Empty description rejected | `INVALID_ARGUMENT` | Optional descriptions may be empty; required text, names, and IDs may not. |
| Task cannot be claimed | `TASK_BLOCKED` | A `blocked_by` dependency is not completed. Wait for the owner to complete it. |
| Spawn persistence failed | `SPAWN_STORE_FAILED` | The child session could not be recorded; the plugin attempted to remove it. Retry after checking storage. |
| Message delivery failed | `MESSAGE_DELIVERY_FAILED` | The message is stored as `failed` (or stays `queued` with `storedStatus` in details). Inspect it with `team_message_list` and retry with `team_send({ retry_id })`. |
| Wait returns immediately | — | `team_wait` wakes on the next event, including `running`; call it again for the next status. |
| Seeded context is missing or short | — | `seed_context` only copies user/assistant text within `maxSeedContextChars`; earlier messages are dropped and marked. Tool calls, files, and reasoning are never copied. |
| Status looks stale | — | Status is event-driven. Durable sequences prevent regressions, not delivery lag. |
| Duplicate reports | — | Each child turn auto-reports its last reply to the lead. Ask for concise final reports. |
| Two servers race | — | The mutex is in-process. Do not run two servers against the same team. |
| Storage scan error | — | A repeated pagination cursor or more than 10,000 pages aborts the scan; restart the plugin and inspect storage. |

---

## 6. Storage and cleanup

Plugin storage is durable JSON, scoped to the plugin, with one key per team plus one key per retained artifact:

```text
team/<leadSessionID>
artifact/session/<sessionID>
artifact/worktree/<canonical worktree path>
```

The record contains the roster, tasks, and retained messages. `team_disband` removes the team key and clears the in-memory index. Deleting the lead session also removes the team key. Removing an individual member keeps a tombstone; it does not delete the team key. The `artifact/…` registry (ADR 0012) separately protects deliberately kept sessions/worktrees so they survive tombstone eviction, disband, and lead-missing record deletion; registry writes land before the team-record mutation they protect (registry-first), and entries clear only after a confirmed deletion or when a successfully fetched runtime inventory proves the artifact absent.

Storage values are not encrypted. Do not store secrets in task descriptions or messages. Terminal message history is capped by `maxMessages`; queued messages are never dropped, but the queue per target is capped at `maxMessages` by refusing further sends (`MESSAGE_QUEUE_FULL`). Deleted-task tombstones are evicted past 100 retained. Removed-member tombstones past 50 retained are evicted regardless of session disposition — retained sessions and verified-missing sessions included — (their names move to a compact reserved-names list and stay unusable), except tombstones still owing a session deletion (`sessionDeletePending`), which stay as retry inventory and are exempt from the bound. Deliberately retained sessions/worktrees are protected by the persistent retained-artifact registry instead of their tombstone row: registration is written before the team-record `put`/`remove` that evicts or deletes the row, entries clear only after a confirmed deletion, and the startup sweep garbage-collects entries absent from a successfully fetched runtime inventory (a failed listing never GCs that kind). At startup, unrecorded plugin sessions/worktrees left by a killed spawn are swept only when unrecorded and unregistered, parented to a known lead session of this location (sessions), matching the spawn-title pattern, older than the sweep grace period, and with a reported creation time; referenced, registered, in-flight, younger, or undated artifacts are never touched. A seeded parent-context excerpt is sent to the child's model but is not written to plugin storage; only `seededContext` and `contextSeedChars` metadata are kept.

There is no migration command. `normalizeTeam` validates nested records, drops invalid entries, fills defaults, and recomputes ID counters. `schemaVersion` remains `1`; a future incompatible change needs an explicit migration.
