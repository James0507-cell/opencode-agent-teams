# Usage, budgets, and structured results

This document covers the 0.3.0 additions: per-member usage visibility, the cost guard, and structured result capture.

---

## 1. Usage tracking

Every member record tracks:

| Field | Meaning |
|---|---|
| `cost` | Latest known session cost in USD. |
| `tokens` | `{ input, output, reasoning, cacheRead, cacheWrite }`. |
| `usageUpdatedAt` | When usage was last refreshed. |
| `budgetExceeded` | Set once the member crosses the configured cost cap. |

Sources:

- `session.usage.updated` events update cost/tokens in real time.
- Hydrate/resync refresh usage from `session.get`.
- New members start at `0`.

`team_list` returns member cost/tokens so the lead can see spend without a second call. Usage is a cache; a just-finished turn may lag until the next event or refresh.

---

## 2. Cost guard

Configuration:

| Option | Default | Range | Meaning |
|---|---|---|---|
| `maxMemberCostUsd` | `0` | 0–1,000,000 | Per-member cost cap. `0` disables the guard. |

One consequence applies on every discovery path (live usage event, hydrate, resync) — enforcement is centralized in a single `enforceBudget` step:

1. Mark the member `budgetExceeded` and record a `lastError` cap message.
2. If the member is `starting`/`running`, set it to `failed` and interrupt the session (outside the team lock). An `inactive` member keeps its status (flag + error only). A failed interrupt is appended to the cap error (`Interrupt failed: ...`) so it is visible in summaries, not just logged.
3. Refuse future `team_send` work with `MEMBER_BUDGET_EXCEEDED`.
4. The lead can still inspect tasks/messages/results, raise the cap, or remove/disband.

Usage merges are monotonic: stale usage events/snapshots never lower a member's cached cost or token counters, so a late low reading cannot un-trip the guard. Raising the cap (or disabling it) clears a stale flag through the same reconciliation on the next refresh; lowering it re-arms and enforces immediately. `team_list` and the RPC/TUI state DTO compute `budgetExceeded` live from cached cost against the configured cap (when the cap is known to the projection), so surfaces agree. A budget-failed member stays `failed` with its cap error through the interrupt event. The cap is checked on usage events and reconciliation, not before every model token; a single in-flight turn can slightly exceed the cap before the interrupt lands.

---

## 3. Structured results

`team_spawn` accepts an optional `result_schema` (a JSON Schema object, serialized size ≤ 20 KB). The assignment prompt tells the teammate to return its final answer as JSON matching the schema. `$id` keys are supported; `$async` schemas are rejected at spawn because `team_result` is synchronous.

`team_result({ name })` reads the teammate's **last assistant reply** and returns:

```json
{
  "ok": true,
  "name": "reviewer",
  "sessionID": "ses_...",
  "text": "{\"summary\":\"...\"}",
  "json": { "summary": "..." },
  "valid": true
}
```

- Without a schema, `json` is included only when the text is directly parseable as JSON.
- With a schema, the reply is parsed (including fenced ```json blocks) and validated with Ajv.
- `valid: false` returns `errors: [{ path, message }]`; the lead can send a correction.
- Missing reply: `RESULT_UNAVAILABLE`.
- Invalid stored schema: `INVALID_RESULT_SCHEMA`.
- Only active members are read; a removed member returns `MEMBER_NOT_FOUND`.

`team_list` member entries expose `hasResultSchema` so the lead knows whether to expect validated JSON.

The same validation gates task completion: when a schema-bearing member calls `team_task_update({ action: "complete" })` for a task it owns (in progress, at the supplied revision), its latest reply is validated against its schema before the mutation commits, and the task/revision/owner premises are revalidated under the lock. A missing/invalid reply fails with `RESULT_INVALID` (with `details.errors`) and the task stays `in_progress`; ineligible completions surface the task-board error instead of `RESULT_INVALID`. The lead completing on the member's behalf is an explicit override and is not gated.

---

## 4. What is intentionally not stored

- The full result is not persisted in plugin storage. It is read from session context on demand, keeping the team record bounded.
- Usage is a cache, not an accounting ledger. Use OpenCode's session data for authoritative billing.
- Cost caps are per member, not per team generation. Resetting a team clears the cap with the team record.

## 5. Tests

The suite covers:

- usage event → member cost/tokens/`budgetExceeded`
- interrupt on crossing the cap
- refusal to send work to an over-budget member
- hydrate usage refresh
- valid, invalid-typed, and non-JSON structured results
- `team_result` tool success and missing member
- config clamping for `maxMemberCostUsd`
