# Tool contracts

All tools return a compact JSON string. Success uses `{ "ok": true, ... }`; domain failures use `{ "ok": false, "error": { "code", "message", "details?" } }`. Permission rejections propagate as tool failures instead of being converted to an `ok:false` result.

Tool input fields are `snake_case` because they are model-facing. Internal TypeScript uses `camelCase`.

---

## 1. `team_spawn`

**Who:** lead only.  
**Permission:** `subagent` with the chosen agent ID as the resource.

### Input

| Field | Type | Required | Meaning |
|---|---|---|---|
| `name` | string | no | Unique teammate name: 1–32 lower-case letters, digits, hyphens, starting with a letter, not `lead`. |
| `agent` | string | no | OpenCode agent ID with mode `subagent` or `all`. Defaults to config `defaultAgent`. |
| `task` | string | yes | Complete assignment: context, expected output, completion criteria. |
| `description` | string | no | Short roster/task-board description. Defaults to the first 160 chars of `task`. |
| `model` | object | no | `{ providerID, id, variant? }` model override. |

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
    "updatedAt": 1796664000000
  },
  "team": { "teamID": "ses_...", "members": [], "tasks": {}, "messages": {} }
}
```

### Errors

`TEAM_DISABLED`, `AGENT_NOT_FOUND`, `AGENT_NOT_SUBAGENT`, `TEAM_FULL`, `MEMBER_NAME_TAKEN`, `INVALID_MEMBER_NAME`, `TASK_REQUIRED`, `TASK_TOO_LARGE`, `SPAWN_PROMPT_FAILED`, `TEAM_LEAD_ONLY`, `TEAM_NOT_ROOT`.

### Semantics

- Creates a child session with `parentID = lead session ID`.
- The child’s last reply is automatically delivered to the lead by OpenCode.
- The assignment is the first prompt. The child does not see the lead’s conversation.
- A prompt failure leaves the member persisted as `failed` so the session can be inspected.

---

## 2. `team_list`

**Who:** lead or any teammate.  
**Permission:** none (read-only).

### Input

Empty object.

### Result

```json
{
  "ok": true,
  "team": {
    "teamID": "ses_...",
    "title": "Agent team",
    "lead": { "sessionID": "ses_...", "name": "lead" },
    "members": [
      {
        "name": "reviewer",
        "sessionID": "ses_...",
        "agent": "general",
        "status": "running",
        "description": "Review the diff"
      }
    ],
    "capacity": { "running": 1, "limit": 8 },
    "tasks": { "total": 3, "pending": 1, "in_progress": 1, "completed": 1 },
    "messages": { "queued": 0, "delivered": 2 },
    "warnings": []
  }
}
```

### Notes

- `capacity.running` counts `starting` and `running` members.
- `warnings` lists advisory write-scope overlaps between in-progress tasks.
- Calling `team_list` from an unknown root session creates an empty team (implicit team creation), matching DSH’s “no explicit create-team event” model.

---

## 3. `team_send`

**Who:** lead or any teammate.  
**Permission:** `team` with resource `send:<target>`.

### Input

| Field | Type | Required | Meaning |
|---|---|---|---|
| `to` | string | yes | Teammate name or `lead`. |
| `message` | string | yes | Self-contained message. Max `maxMessageBytes` (default 64 KiB). |
| `delivery` | `"steer"` \| `"queue"` | no | Defaults to config `defaultDelivery` (`queue`). |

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

1. Store the message as `queued` (durable).
2. Prompt the target with `Agent <sender> sent a message:\n\n<text>`.
3. Mark `delivered` on inbox acceptance.
4. Mark `failed` if the prompt throws; return `MESSAGE_DELIVERY_FAILED` with the stored message ID.

Delivery is **at-least-once**, not exactly-once. The target sees a user-role message, not a native agent-message event. The sender name is in the text and metadata.

### Errors

`TEAM_DISABLED`, `TEAM_NOT_FOUND`, `MEMBER_NOT_FOUND`, `MESSAGE_TO_SELF`, `MESSAGE_REQUIRED`, `MESSAGE_TOO_LARGE`, `MESSAGE_DELIVERY_FAILED`.

---

## 4. `team_wait`

**Who:** lead or any teammate.  
**Permission:** none.

### Input

| Field | Type | Required | Meaning |
|---|---|---|---|
| `timeout_ms` | integer | no | 1,000–300,000 ms. Defaults to config `waitTimeoutMs`. |

### Result

```json
{ "ok": true, "timedOut": false, "team": { "...": "..." } }
```

### Semantics

- Event-driven; no polling.
- Wakes on member status change, message delivery, or task mutation.
- Resolves on timeout with `timedOut: true`.
- Honors the tool context’s abort signal; an abort resolves with `timedOut: true`.
- Returns a fresh team summary either way.

### Notes

The current implementation waits on any team event, not only the caller’s inbox. A teammate may wake on another member’s event. This is acceptable for the MVP; a future version can add per-member inbox filtering.

---

## 5. `team_interrupt`

**Who:** lead only.  
**Permission:** `team` with resource `interrupt:<target>`.

### Input

| Field | Type | Required | Meaning |
|---|---|---|---|
| `to` | string | yes | Teammate name. |

### Result

```json
{ "ok": true, "member": { "...": "..." }, "team": { "...": "..." } }
```

### Semantics

- Calls `ctx.session.interrupt({ sessionID })`.
- The member status becomes `inactive` optimistically; the event router may refine it.
- The teammate session remains available for follow-ups.
- Queued messages stay parked.

### Errors

`TEAM_NOT_FOUND`, `MEMBER_NOT_FOUND`, `TEAM_LEAD_ONLY`.

---

## 6. `team_task_create`

**Who:** lead or any teammate.  
**Permission:** `team` with resource `task:create`.

### Input

| Field | Type | Required | Meaning |
|---|---|---|---|
| `subject` | string | yes | Short title, max 200 chars. |
| `description` | string | no | Details, expected result, completion criteria, max 20k chars. |
| `blocked_by` | string[] | no | Task IDs that must be completed before claim. |
| `write_scopes` | string[] | no | Workspace-relative path prefixes; advisory. |

### Result

```json
{ "ok": true, "task": { "id": "task-1", "revision": 1, "...": "..." }, "team": { "...": "..." } }
```

### Semantics

- Allocates `task-<n>` from `nextTaskNumber`.
- New tasks start `pending`, unowned, revision 1.
- Dependencies must exist and not be deleted.
- `writeScopes` are normalized: no absolute paths, no `..`, no empty entries.
- `maxTasks` counts non-deleted tasks.

### Errors

`TASK_LIMIT`, `INVALID_TASK`, `TASK_DEPENDENCY_NOT_FOUND`, `TASK_DEPENDENCY_DELETED`, `INVALID_WRITE_SCOPE`.

---

## 7. `team_task_list`

**Who:** lead or any teammate.  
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
  "tasks": [ { "id": "task-1", "...": "..." } ],
  "warnings": [ { "taskA": "task-1", "taskB": "task-2", "scopes": ["src/auth"] } ]
}
```

Deleted tasks are hidden. Use `team_task_get` for a known tombstone.

---

## 8. `team_task_get`

**Who:** lead or any teammate.  
**Permission:** none.

### Input

| Field | Type | Required | Meaning |
|---|---|---|---|
| `id` | string | yes | Task ID such as `task-1`. |

### Result

```json
{ "ok": true, "task": { "...": "..." }, "warnings": [] }
```

Returns deleted tombstones too, so a stale reference can be explained.

---

## 9. `team_task_update`

**Who:** owner or lead (reassign is lead-only).  
**Permission:** `team` with resource `task:<id>:<action>`.

### Input

| Field | Type | Required | Meaning |
|---|---|---|---|
| `id` | string | yes | Task ID. |
| `revision` | integer | yes | The revision read by the caller. |
| `action` | enum | yes | `claim`, `complete`, `release`, `reopen`, `edit`, `reassign`, `delete`. |
| `subject` | string | no | For `edit`. |
| `description` | string | no | For `edit`. |
| `blocked_by` | string[] | no | For `edit`. |
| `write_scopes` | string[] | no | For `edit`. |
| `owner` | string | no | For `reassign`: teammate name or `lead`. |

### Result

```json
{ "ok": true, "task": { "id": "task-1", "revision": 2, "...": "..." }, "team": { "...": "..." } }
```

### Transition rules

| Action | From | Authorization | Result |
|---|---|---|---|
| `claim` | `pending`, deps complete | any member | `in_progress`, owner = caller |
| `complete` | `in_progress` | owner or lead | `completed` |
| `release` | `in_progress` | owner or lead | `pending`, owner cleared |
| `reopen` | `completed` | owner or lead | `pending`, owner cleared |
| `edit` | any live task | owner or lead | fields updated; revision + 1 |
| `reassign` | `pending`/`in_progress` | lead only | owner set, `in_progress` |
| `delete` | any live task | owner or lead | `deleted` tombstone, owner cleared |

Every mutation increments `revision` by one. A stale revision fails before mutation.

### Errors

`TASK_NOT_FOUND`, `TASK_STALE_REVISION`, `TASK_NOT_PENDING`, `TASK_NOT_IN_PROGRESS`, `TASK_NOT_COMPLETED`, `TASK_BLOCKED`, `TASK_FORBIDDEN`, `TASK_OWNER_REQUIRED`, `TASK_OWNER_NOT_FOUND`, `TASK_NOT_ASSIGNABLE`, `TASK_DELETED`, `TASK_CYCLE`, `TASK_DEPENDENCY_NOT_FOUND`, `TASK_DEPENDENCY_DELETED`, `INVALID_TASK`, `INVALID_WRITE_SCOPE`.

---

## 10. Permission actions

```jsonc
{
  "permissions": [
    { "action": "subagent", "resource": "*", "effect": "allow" },
    { "action": "subagent", "resource": "dangerous-agent", "effect": "deny" },
    { "action": "team", "resource": "send:*", "effect": "allow" },
    { "action": "team", "resource": "task:*:delete", "effect": "ask" }
  ]
}
```

`team_spawn` reuses `subagent`, so an existing policy that denies a subagent also blocks team spawn. Other actions use the custom `team` action.

---

## 11. Model-facing policy

The teammate assignment prompt includes:

- the team ID, lead session, member name, and shared workspace warning;
- the task board workflow (`list → get → claim → work → complete`);
- the rule that task changes do not wake agents; use `team_send`;
- the lead-only spawn/interrupt rule;
- “do not poll; end your turn and wait for a follow-up”;
- the automatic final-report behavior.

See `src/prompts.ts` for the exact text.
