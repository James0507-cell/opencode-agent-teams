# Tool contracts

All tools return a compact JSON string. Success uses `{ "ok": true, ... }`; domain failures use `{ "ok": false, "error": { "code", "message", "details?" } }`. Permission rejections propagate as tool failures instead of being converted to an `ok:false` result. Mutating tools can return `ABORTED` when the tool call's signal is cancelled.

Top-level tool input fields are `snake_case` because they are model-facing. The nested `model` object follows OpenCode's `Model.Ref` shape (`providerID`, `id`, `variant`). Internal TypeScript uses `camelCase`.

The plugin registers 13 tools: `team_spawn`, `team_list`, `team_send`, `team_wait`, `team_message_list`, `team_result`, `team_interrupt`, `team_remove`, `team_disband`, `team_task_create`, `team_task_list`, `team_task_get`, `team_task_update`.

---

## 1. `team_spawn`

**Who:** lead only.

**Permission:** `subagent` with the chosen agent ID as the resource.

### Input

| Field | Type | Required | Meaning |
|---|---|---|---|
| `name` | string | no | Unique teammate name: 1–32 letters, digits, or hyphens, starting with a letter, not `lead`. Input is normalized to lower-case. A removed member's name stays reserved. |
| `agent` | string | no | OpenCode agent ID with mode `subagent` or `all`. Defaults to config `defaultAgent`. |
| `task` | string | yes | Complete assignment: context, expected output, completion criteria. |
| `description` | string | no | Short roster/task-board description, max 500 chars. Defaults to the first 160 chars of `task`. |
| `model` | object | no | `{ providerID, id, variant? }` model override. |
| `result_schema` | object | no | JSON Schema used by `team_result` to validate the teammate's last reply. `$async` is not supported. |
| `worktree` | boolean | no | Create a fresh isolated Git worktree and start the child session there. Defaults to `false`. The worktree is never merged or removed automatically. |
| `seed_context` | boolean | no | Prepend a truncated, text-only excerpt of the lead's recent conversation. Defaults to `false`. |

### Result

```json
{
  "ok": true,
  "member": {
    "name": "reviewer",
    "sessionID": "ses_...",
    "agent": "general",
    "description": "Review the diff",
    "status": "running",
    "createdAt": 1796664000000,
    "updatedAt": 1796664000000,
    "worktree": "/path/to/worktree",
    "seededContext": true,
    "contextSeedChars": 4096
  },
  "team": {
    "teamID": "ses_...",
    "generation": "a1b2c3d4e5f6",
    "capacity": { "running": 1, "limit": 8 },
    "tasks": { "total": 0, "pending": 0, "in_progress": 0, "completed": 0 },
    "messages": { "queued": 0, "delivered": 0, "failed": 0 }
  }
}
```

### Errors

`TEAM_DISABLED`, `AGENT_NOT_FOUND`, `AGENT_NOT_SUBAGENT`, `AGENT_MISSING_TEAM_TOOLS`, `TEAM_FULL`, `TEAM_BUDGET_EXCEEDED`, `NAME_EXHAUSTED`, `MEMBER_NAME_TAKEN`, `INVALID_MEMBER_NAME`, `TASK_REQUIRED`, `INVALID_RESULT_SCHEMA`, `WORKTREE_CREATE_FAILED`, `SESSION_CREATE_FAILED`, `SPAWN_STORE_FAILED`, `SPAWN_PROMPT_FAILED`, `TEAM_LEAD_ONLY`, `TEAM_NOT_ROOT`, `INVALID_ARGUMENT`, `NOT_A_TEAM_MEMBER`, `ABORTED`, `TEAM_GENERATION_CHANGED`.

### Semantics

- Creates a child session with `parentID = lead session ID`.
- With `worktree: true`, creates a worktree through `ctx.worktree.create` using a unique name derived from the teammate, team generation, and team ID, then passes its directory to `session.create` as `location.directory`. The worktree path is stored on the member and returned in member and team summaries.
- The teammate assignment names the worktree and states that the lead and other members use a different checkout, so uncommitted files are not shared.
- If child-session creation fails after the worktree exists, the plugin removes the worktree best-effort and reports `SESSION_CREATE_FAILED`.
- If persistence fails, the plugin removes the child session and worktree best-effort and reports `SPAWN_STORE_FAILED`.
- The child's last reply is automatically delivered to the lead by OpenCode.
- The assignment is the first prompt. The child does not inherit the lead's conversation.
- `seed_context: true` reads the lead's recent user/assistant text before creating the child and prepends it under the label `Parent context excerpt (not a fork; text only)`. The prompt warns that tool calls, files, and reasoning are not copied. The excerpt is capped by `maxSeedContextChars`; earlier messages are dropped and marked as truncated.
- Only `seededContext: true` and `contextSeedChars` are stored on the member and returned in the team summary. The excerpt itself is not written to plugin storage. Seeding is best-effort: if no text can be read, the teammate is spawned without it. See [ADR 0007](adr/0007-fork-via-context-handoff.md).
- A child-session creation failure does not persist a member.
- A prompt failure leaves the member persisted as `failed` so the session can be inspected; its worktree is left intact.

---

## 2. `team_list`

**Who:** lead or any active teammate.

**Permission:** none (read-only).

### Input

Empty object.

### Result

```json
{
  "ok": true,
  "team": {
    "teamID": "ses_...",
    "generation": "a1b2c3d4e5f6",
    "title": "Agent team",
    "lead": { "sessionID": "ses_...", "name": "lead" },
    "members": [
      {
        "name": "reviewer",
        "sessionID": "ses_...",
        "agent": "general",
        "status": "running",
        "description": "Review the diff",
        "worktree": "/path/to/worktree",
        "cost": 0.0123,
        "tokens": {
          "input": 1200,
          "output": 340,
          "reasoning": 0,
          "cacheRead": 0,
          "cacheWrite": 0
        },
        "budgetExceeded": false,
        "hasResultSchema": true,
        "seededContext": true,
        "contextSeedChars": 4096
      }
    ],
    "capacity": { "running": 1, "occupied": 3, "limit": 8 },
    "tasks": { "total": 3, "pending": 1, "in_progress": 1, "completed": 1 },
    "messages": { "queued": 0, "delivered": 2, "failed": 0 },
    "warnings": []
  }
}
```

### Notes

- `capacity.running` counts `starting` and `running` members; `capacity.occupied` counts every non-removed member — the population the spawn quota enforces (`maxMembers`). Finished (`inactive`) and `failed` members keep occupying a slot (and their name) until removed with `team_remove`; `TEAM_FULL` errors carry `{occupied, limit}` details.
- Removed members remain in `members` with `status: "removed"` for auditability; they do not count against active capacity, and their names stay reserved.
- `messages` counts retained messages only. Terminal history is capped by `maxMessages`; queued messages are never dropped, but sends to a target already holding `maxMessages` undelivered messages fail with `MESSAGE_QUEUE_FULL`.
- Member descriptions are capped at 500 characters in summaries.
- `worktree` appears only for members spawned with isolation and is their recorded directory. The plugin does not merge that branch.
- `cost`, `tokens`, `usageUpdatedAt`, `budgetExceeded`, and `hasResultSchema` reflect cached usage/result state. Usage is refreshed from session metadata events; it is not an accounting ledger.
- `seededContext` and `contextSeedChars` indicate that the assignment included a parent-context excerpt; the excerpt itself is never stored.
- `warnings` lists advisory write-scope overlaps between in-progress tasks.
- Calling `team_list` from an unknown root session returns an empty summary without writing storage. `team_spawn` and `team_task_create` create the team record on demand.
- A removed member receives `NOT_A_TEAM_MEMBER`; a child session with no team does too. A root session with no team receives the empty summary.
- `generation` identifies the team incarnation. Task and message IDs reset after re-creation; use this value to reject stale snapshots.

---

## 3. `team_send`

**Who:** lead or any active teammate.

**Permission:** `team` with resource `send`.

### Input

| Field | Type | Required | Meaning |
|---|---|---|---|
| `to` | string | yes* | Teammate name or `lead`. Removed members are rejected. (Not required when `retry_id` is set.) |
| `message` | string | yes* | Self-contained message. Max `maxMessageBytes` (default 64 KiB). (Not required when `retry_id` is set.) |
| `delivery` | `"steer"` \| `"queue"` | no | Defaults to config `defaultDelivery` (`queue`). |
| `retry_id` | string | no | Resend a stored `failed`/`queued` message by ID under its original stable prompt ID (original sender or lead only); `to`/`message` are ignored. Delivered messages fail `MESSAGE_ALREADY_DELIVERED`. |

### Result

```json
{
  "ok": true,
  "messageID": "msg-1",
  "to": "lead",
  "team": { "...": "..." }
}
```

### Semantics

1. Store the message as `queued` (durable) under the team lock.
2. Prompt the target with `Agent <sender> sent a message:\n\n<text>` and a stable prompt ID derived from the team and message IDs.
3. Mark `delivered` on inbox acceptance.
4. Mark `failed` if the prompt throws; return `MESSAGE_DELIVERY_FAILED` with the stored message ID.
5. Never transition a message that is already `delivered` or `failed`. If removal races with delivery, the send reports `MESSAGE_DELIVERY_FAILED`.

Delivery is **acceptance-based**, not exactly-once: `delivered` means the host accepted the prompt into the target's inbox, not that it was read or acted on. Idle (or not-yet-running) targets and the lead are prompted with `resume`, so idle sessions wake. The target sees a user-role message, not a native agent-message event. The sender name is in the text and metadata. A crash after storage but before delivery leaves the message `queued`; a prompt that is accepted and then errors leaves it `failed` — either way, inspect it with `team_message_list` and retry with `team_send({retry_id})`, which reuses the same stable prompt ID so host dedup can collapse the duplicate. A fresh send of the same text is a new message and may duplicate an accepted-then-errored original (at-least-once). If `MESSAGE_DELIVERY_FAILED` carries `storedStatus: "queued"`, the record could not be marked failed (e.g. generation changed); it remains retryable by `retry_id`. Pre-storage validation failures store nothing.

### Errors

`TEAM_DISABLED`, `TEAM_NOT_FOUND`, `MEMBER_NOT_FOUND`, `MESSAGE_TO_SELF`, `MESSAGE_REQUIRED`, `MESSAGE_TOO_LARGE`, `MESSAGE_DELIVERY_FAILED`, `MESSAGE_NOT_FOUND`, `MESSAGE_FORBIDDEN`, `MESSAGE_ALREADY_DELIVERED`, `TEAM_BUDGET_EXCEEDED`, `MEMBER_BUDGET_EXCEEDED`, `NOT_A_TEAM_MEMBER`, `INVALID_ARGUMENT`, `ABORTED`, `TEAM_GENERATION_CHANGED`.

When both the team budget and the target teammate's per-member cap are exhausted, the team budget is checked first (`TEAM_BUDGET_EXCEEDED`); `MEMBER_BUDGET_EXCEEDED` is returned when only that member is over its cap. Sends to the lead are exempt from both admission checks.

---

## 4. `team_wait`

**Who:** lead or any active teammate.

**Permission:** none.

### Input

| Field | Type | Required | Meaning |
|---|---|---|---|
| `timeout_ms` | integer | no | 1,000–300,000 ms. Defaults to config `waitTimeoutMs`. |
| `until` | enum | no | `any` (default), `all_idle`, `member_idle`, `task_completed`, or `all_tasks_completed`. Predicate waits loop internally until the condition holds, the deadline passes, or the call is aborted. |
| `member` | string | for `member_idle` | Teammate name to watch. Unknown names fail immediately with `MEMBER_NOT_FOUND`. |
| `task_id` | string | for `task_completed` | Task to watch. Unknown IDs fail immediately with `TASK_NOT_FOUND`. |

### Result

```json
{ "ok": true, "timedOut": false, "aborted": false, "satisfied": true, "team": { "...": "..." } }
```

### Semantics

- Event-driven; no polling.
- With `until: "any"` (default), wakes on the next member status change, message delivery, or task mutation.
- With a predicate `until`, unrelated events do not end the call; it returns with `satisfied: true` only when the exact condition held (`member_idle`: member `inactive` only — `failed`/`removed` do not count; `all_idle`: roster non-empty and every non-removed member `inactive`, so `failed` blocks and an empty roster never satisfies (a tombstone-only roster does satisfy — nobody is working), and it says nothing about task completion; `task_completed`: task `completed` only, a deleted task times out instead; `all_tasks_completed`: at least one visible task and every visible task `completed`). If the condition already holds, it returns immediately. With `until: "any"`, `satisfied` means the wait was signaled by team activity.
- Resolves on timeout with `timedOut: true`, `satisfied: false`. The tool description directs the lead to recover instead of blindly re-waiting: inspect `team_task_list` for the incomplete task and owner (a deliverable can be written while its task was never marked complete, frequently with the owner idle), nudge the owner to complete it, complete/reassign it as lead, or synthesize from the artifacts.
- Honors the tool context's abort signal; an abort resolves with `timedOut: false`, `aborted: true`.
- Returns a fresh team summary either way.
- If the team is disbanded while waiting, returns `TEAM_NOT_FOUND`.
- If the caller is removed while waiting, returns `NOT_A_TEAM_MEMBER`.

### Notes

The current implementation waits on team-wide activity, not only the caller's inbox. A teammate may wake on another member's event. A future version can add per-member inbox filtering.

### Errors

`TEAM_NOT_FOUND`, `NOT_A_TEAM_MEMBER`, `TEAM_GENERATION_CHANGED`, `INVALID_ARGUMENT`.

---

## 5. `team_message_list`

**Who:** lead or any active teammate.

**Permission:** none (read-only).

### Input

| Field | Type | Required | Meaning |
|---|---|---|---|
| `id` | string | no | Read one exact message, including full text. |
| `status` | `"queued"` \| `"delivered"` \| `"failed"` | no | Filter listed messages. |
| `limit` | integer | no | Maximum recent messages when listing, 1–100. Defaults to 20. |

When `id` is present, the other filters are ignored.

### Result

```json
{
  "ok": true,
  "messages": [
    {
      "id": "msg-3",
      "from": { "sessionID": "ses_...", "name": "reviewer" },
      "to": { "sessionID": "ses_...", "name": "lead" },
      "text": "Auth inventory complete.",
      "status": "delivered",
      "createdAt": 1796664000000,
      "deliveredAt": 1796664000100
    }
  ],
  "total": 1
}
```

### Semantics

- Listing returns the most recent matching messages in chronological order.
- `total` is the number of matching retained messages before the limit is applied.
- Long text is truncated to 2,000 characters and marked `textTruncated: true` in list mode. Request one message by `id` for the full text.
- A message pruned by retention cannot be read; returns `MESSAGE_NOT_FOUND`.
- Message text is shared team data; do not use messages for secrets.

---

## 6. `team_interrupt`

**Who:** lead only.

**Permission:** `team` with resource `interrupt`.

### Input

| Field | Type | Required | Meaning |
|---|---|---|---|
| `to` | string | yes | Active teammate name. |
| `generation` | string | yes | The team generation from `team_list`. Stale generations are rejected. |

### Result

```json
{ "ok": true, "member": { "...": "..." }, "interrupted": true, "team": { "...": "..." } }
```

### Semantics

- Calls `ctx.session.interrupt({ sessionID })`.
- If the host reports `interrupted: true`, the member status becomes `inactive` and `lastError` is cleared. If `false`, status is left to the next event.
- The teammate session remains available for follow-ups.
- Queued messages stay parked; an already-admitted inbox item may still run. Use `team_remove({ delete_session: true })` when the session must stop completely.

### Errors

`TEAM_NOT_FOUND`, `MEMBER_NOT_FOUND`, `TEAM_LEAD_ONLY`, `NOT_A_TEAM_MEMBER`, `INTERRUPT_FAILED`, `ABORTED`, `TEAM_GENERATION_CHANGED`, `INVALID_ARGUMENT`.

---

## 7. `team_remove`

**Who:** lead only.

**Permission:** `team` with resource `remove`.

### Input

| Field | Type | Required | Meaning |
|---|---|---|---|
| `name` | string | yes | Active teammate name to remove. |
| `generation` | string | yes | The team generation from `team_list`. Stale generations are rejected. |
| `delete_session` | boolean | no | Also delete the child session. Defaults to `false`, leaving the session and transcript intact. |
| `remove_worktree` | boolean | no | Also remove the member's recorded Git worktree. Defaults to `false`, preserving uncommitted work. |

### Result

```json
{
  "ok": true,
  "member": { "name": "reviewer", "status": "removed", "...": "..." },
  "releasedTasks": ["task-2"],
  "failedMessages": 1,
  "summary": { "...": "..." },
  "interruptError": "optional",
  "sessionDeleteError": "optional",
  "worktreeRemoved": "/path/to/worktree",
  "worktreeRemoveError": "optional"
}
```

`worktreeRemoved` and `worktreeRemoveError` appear only when `remove_worktree` was requested; `worktreeRemoved` is absent for members without a recorded worktree.

The tool result wraps these fields under `ok`; `member` is the updated record and `summary` is the brief team view (identity/generation, capacity, counts — no roster; use `team_list` for members).

### Semantics

- Always attempts to interrupt the member; an interrupt failure is reported in `interruptError` and removal still proceeds.
- Sets `status: "removed"` and `removedAt`.
- Releases the member's owned tasks to `pending` (in-progress work and pending pre-assignments alike), clears the owner, and increments each task revision.
- Marks queued messages addressed to the member as `failed`.
- Leaves the child session intact unless `delete_session: true`; a deletion failure is reported in `sessionDeleteError` and recorded as pending (`sessionDeletePending`) on the tombstone. Repeating `team_remove` for an already-removed member retries owed cleanup (pending session deletion, a session deletion requested now, or worktree removal) and fails `MEMBER_NOT_FOUND` once nothing is owed; successful deletion sets `sessionDeleted`.
- Leaves the recorded worktree intact unless `remove_worktree: true`. On success the path is reported in `worktreeRemoved` and cleared from the member record. Removal is non-forced: a dirty worktree fails and the failure is reported in `worktreeRemoveError`; member removal still succeeds.
- Without session deletion, an inbox item already admitted by the host may still run later; the plugin cannot cancel parked inbox items. Use `delete_session: true` when that matters.
- The removed session fails every team tool with `NOT_A_TEAM_MEMBER`.
- The name stays reserved.

### Errors

`TEAM_NOT_FOUND`, `MEMBER_NOT_FOUND`, `TEAM_LEAD_ONLY`, `NOT_A_TEAM_MEMBER`, `ABORTED`, `TEAM_GENERATION_CHANGED`, `INVALID_ARGUMENT`.

---

## 8. `team_disband`

**Who:** lead only.

**Permission:** `team` with resource `disband`.

### Input

| Field | Type | Required | Meaning |
|---|---|---|---|
| `generation` | string | yes | The team generation from `team_list`. Stale generations are rejected. |
| `delete_sessions` | boolean | no | Also delete every teammate child session. Defaults to `false`, leaving sessions and transcripts intact. |
| `remove_worktrees` | boolean | no | Also remove every recorded teammate Git worktree. Defaults to `false`, preserving uncommitted work. |

### Result

```json
{
  "ok": true,
  "teamID": "ses_...",
  "members": 3,
  "interrupted": ["reviewer", "tester"],
  "deletedSessions": [],
  "removedWorktrees": ["/path/to/worktree"],
  "errors": []
}
```

### Semantics

- Attempts to interrupt every non-removed member; interrupt failures are collected in `errors`.
- Deletes the team record: roster, tasks, and messages — only after requested cleanup has run. Cleanup happens before the record is deleted, so an abort or cleanup failure leaves the record (and its session/worktree inventory) intact and the disband retryable; session deletion is idempotent (already-gone sessions count as deleted).
- With `delete_sessions: true`, removes every child session not already deleted — including sessions of previously removed members that were kept — and reports the names in `deletedSessions`; deletion failures go into `errors`.
- With `remove_worktrees: true`, removes every recorded worktree once (including one left by an earlier `team_remove`), reports successes in `removedWorktrees`, and reports failures in `errors`. Removal is non-forced, so a dirty worktree is left in place: when any session/worktree cleanup fails, the team record is kept and the call can be retried (after manually removing a permanently dirty worktree, or retrying disband without `remove_worktrees` to drop the worktree request). Aborting before the record delete likewise keeps the whole disband retryable.
- Without session deletion, already-admitted inbox items may still run later; the plugin cannot cancel parked inbox items.
- A later `team_list` from the lead returns an empty team; members lose access until spawned again.

### Errors

`TEAM_NOT_FOUND`, `TEAM_LEAD_ONLY`, `NOT_A_TEAM_MEMBER`, `ABORTED`, `TEAM_GENERATION_CHANGED`, `INVALID_ARGUMENT`.

---

## 9. `team_task_create`

**Who:** lead or any active teammate.

**Permission:** `team` with resource `task:create`.

### Input

| Field | Type | Required | Meaning |
|---|---|---|---|
| `subject` | string | yes | Short title, max 200 chars. |
| `description` | string | no | Details, expected result, completion criteria, max 20k chars. |
| `blocked_by` | string[] | no | Task IDs that must be completed before claim. |
| `write_scopes` | string[] | no | Workspace-relative path prefixes; advisory. Max 50 scopes, 512 chars each. |
| `owner` | string | no | Initial owner: a teammate name or `lead`. Assigning someone else is lead-only. The task starts `pending` either way; a ready owned task wakes its owner, a blocked owned task wakes on unblock. |

### Result

```json
{ "ok": true, "task": { "id": "task-1", "generation": "a1b2c3d4e5f6", "revision": 1, "...": "..." }, "team": { "...": "..." } }
```

### Semantics

- Allocates `task-<n>` from `nextTaskNumber`.
- New tasks start `pending`, revision 1. With `owner`, the owner is recorded immediately (pre-assignment); the task becomes claimable only once dependencies complete. The creator is recorded (`createdBy`).
- Dependencies must exist, must not be deleted, and must not create a cycle.
- `writeScopes` are normalized: no absolute paths, no `..`, no empty entries.
- `maxTasks` counts non-deleted tasks.
- A lead can create tasks before the first teammate exists; the team record is created on demand.

### Errors

`TASK_LIMIT`, `INVALID_TASK`, `TASK_DEPENDENCY_NOT_FOUND`, `TASK_DEPENDENCY_DELETED`, `TASK_CYCLE`, `INVALID_WRITE_SCOPE`, `TEAM_BUDGET_EXCEEDED`, `MEMBER_BUDGET_EXCEEDED`, `INVALID_ARGUMENT`, `NOT_A_TEAM_MEMBER`, `TEAM_NOT_ROOT`, `TEAM_GENERATION_CHANGED`. When the task is owned by a teammate and both the team budget and that member's cap are exhausted, `TEAM_BUDGET_EXCEEDED` is checked first.

---

## 10. `team_task_list`

**Who:** lead or any active teammate.

**Permission:** none.

### Input

| Field | Type | Required | Meaning |
|---|---|---|---|
| `status` | `pending` \| `in_progress` \| `completed` | no | Filter by status. |
| `owner` | string | no | Filter by owner name, including `lead`. |

### Result

```json
{
  "ok": true,
  "tasks": [ { "id": "task-1", "generation": "a1b2c3d4e5f6", "revision": 1, "...": "..." } ],
  "warnings": [ { "taskA": "task-1", "taskB": "task-2", "scopes": ["src/auth"] } ]
}
```

### Notes

- Deleted tasks are hidden.
- Descriptions longer than 240 characters are truncated and marked `descriptionTruncated: true`; more than 10 write scopes or 20 dependencies are truncated with `writeScopesTruncated`/`blockedByTruncated`. Use `team_task_get` for the full task.
- **Liveness annotations (read-time, never persisted):** a teammate-owned task includes `ownerStatus` (the owner's roster status) and, when it is `in_progress` while the owner is not `running`/`starting` (inactive, failed, or a missing member record), `stale: true`. `claimedAt` records when the task last entered `in_progress` (`claim` or a ready `reassign`) and is cleared when it leaves (`complete`, `release`, `reopen`, `delete`, or a blocked `reassign`). Lead-owned tasks are not marked stale; nothing is auto-released — the lead decides to nudge, complete, or reassign.
- `team_task_get` returns the same liveness fields for one task.
- A lead can list before the first teammate exists; an empty result is returned without writing storage.

---

## 11. `team_task_get`

**Who:** lead or any active teammate.

**Permission:** none.

### Input

| Field | Type | Required | Meaning |
|---|---|---|---|
| `id` | string | yes | Task ID such as `task-1`. |

### Result

```json
{ "ok": true, "task": { "...": "..." }, "warnings": [] }
```

Returns deleted tombstones too, so a stale reference can be explained. Returns the full, untruncated description.

---

## 12. `team_task_update`

**Who:** `claim` is open to any active member; `complete`, `release`, `reopen`, `edit`, and `delete` require the task owner or lead; `reassign` is lead-only.

**Permission:** `team` with resource `task:update`, or `task:delete` for the `delete` action.

### Input

| Field | Type | Required | Meaning |
|---|---|---|---|
| `id` | string | yes | Task ID. |
| `generation` | string | yes | The task's team generation from `team_task_get`/`team_task_list`. Stale generations are rejected. |
| `revision` | integer | yes | The revision read by the caller. |
| `action` | enum | yes | `claim`, `complete`, `release`, `reopen`, `edit`, `reassign`, `delete`. |
| `subject` | string | no | For `edit`. |
| `description` | string | no | For `edit`. |
| `blocked_by` | string[] | no | For `edit`. |
| `write_scopes` | string[] | no | For `edit`. |
| `owner` | string | no | For `reassign`: teammate name or `lead`. |
| `result` | any JSON value | no (`complete` only) | Structured result for `complete`: required when a schema-bearing member completes its own task (validated against its `result_schema` and stored as its latest result); optional for lead/member completions otherwise. Explicit `null` counts as supplied. Serialized size ≤ 64 KiB. Rejected with `INVALID_ARGUMENT` on any other action. |

### Result

```json
{ "ok": true, "task": { "id": "task-1", "generation": "a1b2c3d4e5f6", "revision": 2, "...": "..." }, "team": { "...": "..." } }
```

### Transition rules

| Action | From | Authorization | Result |
|---|---|---|---|
| `claim` | `pending`, deps complete | any active member | `in_progress`, owner = caller |
| `complete` | `in_progress` | owner or lead | `completed` |
| `release` | `in_progress` | owner or lead | `pending`, owner cleared |
| `reopen` | `completed` | owner or lead | `pending`, owner cleared |
| `edit` | any live task | owner or lead | fields updated; revision + 1 |
| `reassign` | `pending`/`in_progress` | lead only | owner set; `in_progress` when dependencies are satisfied, otherwise stays `pending` (pre-assigned) |
| `delete` | any live task | owner or lead | `deleted` tombstone, owner cleared |

Every mutation increments `revision` by one. A stale revision or generation fails before mutation. `complete` and `reassign` re-check dependencies. Deleting a blocker with any non-deleted dependent is rejected; reopening is rejected while a dependent is in progress or completed. A completed task cannot be edited to add an incomplete dependency.

When `wakeOnTaskReady` is enabled (default), creating or reassigning a ready task to a teammate and a `complete` that unblocks an owned dependent deliver a durable `team_send` wake-up to that owner after the mutation commits; the result then includes `notified: ["<name>", ...]`. Delivery failures are logged and do not roll back the mutation. The acting member is never sent a self-message. Pre-assigning a blocked task (via `team_task_create` `owner` or `reassign`) records the owner while the task stays `pending`; only the owner (or lead) may claim it, and blocked reassignment does not wake anyone until unblock.

Other board semantics: a failed `edit` changes nothing (all fields validate before any assignment); reopening a deleted task fails `TASK_DELETED`; the creator may edit/delete their own still-unowned pending task; `reassign` targets must be live members (`starting`/`running`/`inactive` — removed and failed members are rejected); completions record `completedBy`/`completedAt` (cleared on reopen); mutation results carry write-scope `warnings` in the brief team view, and overlap warnings consider pending as well as in-progress pairs. Task lists truncate only `description` (flagged); `blockedBy`/`writeScopes` arrays are returned in full so list output is safe to feed back into edits. The `generation` CAS is required by the tool layer on every update; direct service/board callers are internal and may omit it (the board then checks revision/ownership only).

**Completion gate:** a member spawned with a `result_schema` completes its own task by supplying the structured result in the `result` field of the same `complete` call — validated against its schema inside the lock on the committing snapshot (task exists, generation/revision match, `in_progress`, dependencies satisfied, caller is owner). A missing or invalid payload on an eligible completion fails with `RESULT_INVALID` (including `details.errors`) and leaves the task `in_progress` at the same revision, so the member can retry with a corrected `result`. A valid payload is stored on the member (`storedResult{value, taskID, completedAt}`) in the same write as the task transition and is what `team_result` returns (`source: "completion_payload"`); reopening or deleting that task clears a matching stored result. Ineligible completions validate nothing and surface the authoritative task-board error (`TASK_NOT_FOUND`, `TASK_STALE_REVISION`, `TASK_FORBIDDEN`, `TASK_NOT_IN_PROGRESS`, …). The lead completing another member's task without a payload is the unconditional override; a lead-supplied payload is validated against the owner's schema and stored on the owner.

### Errors

`TASK_NOT_FOUND`, `TASK_GENERATION_MISMATCH`, `TASK_STALE_REVISION`, `TASK_NOT_PENDING`, `TASK_NOT_IN_PROGRESS`, `TASK_NOT_COMPLETED`, `TASK_BLOCKED`, `TASK_HAS_DEPENDENTS`, `TASK_HAS_ACTIVE_DEPENDENTS`, `TASK_FORBIDDEN`, `TASK_OWNER_REQUIRED`, `TASK_OWNER_NOT_FOUND`, `TASK_NOT_ASSIGNABLE`, `TASK_DELETED`, `TASK_CYCLE`, `TASK_DEPENDENCY_NOT_FOUND`, `TASK_DEPENDENCY_DELETED`, `INVALID_TASK`, `INVALID_WRITE_SCOPE`, `TASK_ACTION_UNKNOWN`, `INVALID_ARGUMENT`, `RESULT_INVALID`, `INVALID_RESULT_SCHEMA`, `TEAM_BUDGET_EXCEEDED`, `MEMBER_BUDGET_EXCEEDED`, `NOT_A_TEAM_MEMBER`, `TEAM_GENERATION_CHANGED`. For teammate `claim` and `reassign` to a teammate, an exhausted team budget (`TEAM_BUDGET_EXCEEDED`) is reported before a per-member cap (`MEMBER_BUDGET_EXCEEDED`).

---

## 13. `team_result`

Read a teammate's result: the payload stored from its latest task completion when present, otherwise its last assistant reply. Read-only.

### Input

```jsonc
{ "name": "reviewer" }
```

`name` is required. Only active members can be read.

### Result

```jsonc
{
  "ok": true,
  "name": "reviewer",
  "sessionID": "ses_...",
  "text": "{\"summary\":\"...\"}",
  "json": { "summary": "..." },
  "valid": true
}
```

- With a stored completion payload, `json` is that payload (present even when null), `text` is its JSON serialization, `source` is `"completion_payload"`, and `taskID` identifies the completed task. The payload was validated at completion time and is revalidated here; later final replies do not replace it. A later payload completion overwrites it.
- Without a stored payload, the last assistant reply is read from session context (`source: "last_reply"`): without a `result_schema`, `json` is included only when the text parses as JSON; with a schema, the reply is parsed (including fenced ```json blocks) and validated with Ajv; invalid replies return `valid: false` and `errors: [{ path, message }]`.
- Reply texts are not persisted in team storage; only bounded (≤ 64 KiB) completion payloads are stored, on the member record.

### Errors

`MEMBER_NOT_FOUND`, `RESULT_UNAVAILABLE`, `INVALID_RESULT_SCHEMA`, `NOT_A_TEAM_MEMBER`, `TEAM_NOT_FOUND`, `ABORTED`.

---

## 14. Permission actions

```jsonc
{
  "permissions": [
    { "action": "subagent", "resource": "*", "effect": "allow" },
    { "action": "subagent", "resource": "dangerous-agent", "effect": "deny" },
    { "action": "team", "resource": "send", "effect": "allow" },
    { "action": "team", "resource": "interrupt", "effect": "allow" },
    { "action": "team", "resource": "remove", "effect": "ask" },
    { "action": "team", "resource": "disband", "effect": "ask" },
    { "action": "team", "resource": "task:update", "effect": "allow" },
    { "action": "team", "resource": "task:delete", "effect": "ask" }
  ]
}
```

`team_spawn` reuses `subagent`, so an existing policy that denies a subagent also blocks team spawn. Other actions use the custom `team` action. OpenCode's base agent policy allows every action, so add explicit `ask`/`deny` rules to gate `remove`, `disband`, and `task:delete`. `team_list`, `team_wait`, `team_message_list`, `team_result`, `team_task_list`, and `team_task_get` are read-only and assert no permission.

---

## 15. Model-facing policy

The teammate assignment prompt includes:

- the team ID, lead session, member name, and shared workspace warning;
- for `worktree: true`, the isolated worktree path and a warning that the lead uses a different checkout and uncommitted changes are not shared;
- the task board workflow (`list → get → claim → work → complete`);
- the rule that task changes do not wake agents; use `team_send`;
- the lead-only spawn/interrupt/remove/disband rules;
- when `seed_context` is used, a labeled parent-context excerpt and a warning that tool calls, files, and reasoning are not copied;
- "do not poll; end your turn and wait for a follow-up";
- the automatic final-report behavior.

See `src/prompts.ts` for the exact text.
