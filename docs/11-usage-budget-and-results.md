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
| `maxMemberTokens` | `0` | 0–1e12 | Per-member token cap counted as `input + output + reasoning + cacheRead + cacheWrite`. Works when the provider reports no cost. |
| `maxTeamCostUsd` | `0` | 0–1e6 | Team-wide cost cap across every member record, removed tombstones included. |
| `maxTeamTokens` | `0` | 0–1e12 | Team-wide token cap across every member record, removed tombstones included. |

Per-member caps are evaluated together (`isOverBudget` = cost cap **or** token cap). One consequence applies on every discovery path (live usage event, hydrate, resync) — enforcement is centralized in a single `enforceBudget` step:

1. Mark the member `budgetExceeded` and record a `lastError` cap message (`Cost cap exceeded: …` when the cost cap trips, otherwise `Token cap exceeded: …`).
2. If the member is `starting`/`running`, set it to `failed` and interrupt the session (outside the team lock). An `inactive` member keeps its status (flag + error only). A failed interrupt is appended to the cap error (`Interrupt failed: ...`) so it is visible in summaries, not just logged.
3. Refuse future work aimed at the member (`team_send`, `team_task_create` with that owner, `reassign`, and self-claims) with `MEMBER_BUDGET_EXCEEDED`.
4. The lead can still inspect tasks/messages/results, raise the cap, or remove/disband.

Usage merges are monotonic: stale usage events/snapshots never lower a member's cached cost or token counters, so a late low reading cannot un-trip the guard. Raising the cap (or disabling it) clears a stale flag through the same reconciliation on the next refresh; lowering it re-arms and enforces immediately. `team_list` and the RPC/TUI state DTO compute `budgetExceeded` live from cached cost/tokens against the configured caps (when known to the projection), so surfaces agree. A budget-failed member stays `failed` with its cap error through the interrupt event. The cap is checked on usage events and reconciliation, not before every model token; a single in-flight turn can slightly exceed the cap before the interrupt lands. Because token caps do not depend on provider cost reporting, they remain effective on providers that report `cost: 0`.

### Team-wide caps

`maxTeamCostUsd` and `maxTeamTokens` bound the **whole team**. Team totals are the team's cumulative `retiredUsage` (cached usage of removed tombstones that were evicted once more than 50 tombstones existed) **plus** every surviving member record's cached usage — so neither removing a member nor tombstone eviction can reset team spend; disbanding/re-creating the team resets it with the record. `retiredUsage` is persisted on the team record (`{ cost, tokens }`, optional schema-v1 field), normalized on read, and included in both the service summary and the RPC/TUI state projection. There is no persisted team budget flag; `exceeded` is computed from the current totals against the configured caps.

When a team cap is reached:

- **New teammate work is refused** with `TEAM_BUDGET_EXCEEDED`: `team_spawn`, `team_send`/resend to teammates, teammate task claims, `reassign` to a teammate, and task creation owned by a teammate.
- **Precedence**: when both a team cap and a target member's cap are exhausted, every work-admission path (send/resend, teammate-owned task creation, claim, reassign, spawn) reports `TEAM_BUDGET_EXCEEDED` first; `MEMBER_BUDGET_EXCEEDED` is reported when only the member is over.
- **Lead coordination stays available**: messages to the lead, inspecting state, creating lead-owned/unowned tasks, lead claims, removing members, and disbanding.
- **In-flight turns are not interrupted** by the team cap (admission control only); the per-member cap keeps its fail/interrupt behavior.
- `team_list` / `team_wait` summaries carry `budget: { cost, tokens, maxCostUsd, maxTokens, exceeded }`, and the TUI header shows `BUDGET  <cost> · <tokens>` with an `EXCEEDED` marker when a cap is reached. The RPC state DTO carries the same object with nullable caps when the caller did not provide them.

---

## 3. Structured results

`team_spawn` accepts an optional `result_schema` (a JSON Schema object, serialized size ≤ 20 KB). The assignment prompt tells the teammate to supply its final result as the structured `result` value on its `team_task_update(action:"complete")` call (or as a JSON final reply when it completes no task). `$id` keys are supported; `$async` schemas are rejected at spawn because `team_result` is synchronous.

`team_result({ name })` returns the payload stored from the teammate's latest task completion when present (`source: "completion_payload"`), otherwise its **last assistant reply** (`source: "last_reply"`):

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

- With a stored completion payload, `json` is that payload (present even when null), `source` is `"completion_payload"`, and `taskID` names the completed task; later final replies do not replace it.
- Without a stored payload, `json` is included only when the reply text is directly parseable as JSON; with a schema, the reply is parsed (including fenced ```json blocks) and validated with Ajv.
- `valid: false` returns `errors: [{ path, message }]`; the lead can send a correction.
- Missing reply (and no stored payload): `RESULT_UNAVAILABLE`.
- Invalid stored schema: `INVALID_RESULT_SCHEMA`.
- Only active members are read; a removed member returns `MEMBER_NOT_FOUND`.

`team_list` member entries expose `hasResultSchema` (expect validated JSON) and `hasStoredResult` (a completion payload is available) so the lead knows where a member's result will come from.

The same validation gates task completion, atomically with the payload: when a schema-bearing member calls `team_task_update({ action: "complete", result })` for a task it owns (in progress, at the supplied revision), the supplied value is validated against its schema inside the lock and, when valid, stored on the member record (`storedResult{value, taskID, completedAt}`) in the same write as the task transition. A missing/invalid payload fails with `RESULT_INVALID` (with `details.errors`) and the task stays `in_progress` at the same revision for a corrected retry; ineligible completions surface the task-board error instead of `RESULT_INVALID` and validate/store nothing. This ordering matters: a teammate produces its final reply only after its last tool call, so requiring a valid reply *before* `complete` was a catch-22. The lead completing on the member's behalf without a payload remains the unconditional override; a lead-supplied payload is validated against the owner's schema and stored on the owner. Reopening/deleting the completing task clears a matching stored result, after which `team_result` falls back to the last reply.

---

## 4. What is intentionally not stored

- Assistant reply texts are not persisted in plugin storage; they are read from session context on demand. The one exception is the bounded completion payload (≤ 64 KiB serialized), stored on the member record as its latest result (validated against the member's schema when one is set). The service summary exposes only a boolean `hasStoredResult`; the TUI/RPC state projection carries no result fields at all and never carries payloads.
- Usage is a cache, not an accounting ledger. Use OpenCode's session data for authoritative billing.
- Team caps are computed live from cached per-member usage; they reset with the team record when a team is disbanded/re-created. Per-member caps are also re-evaluated against the current config on hydrate/resync.

## 5. Tests

The suite covers:

- usage event → member cost/tokens/`budgetExceeded`
- interrupt on crossing the cap
- refusal to send work to an over-budget member
- hydrate usage refresh
- valid, invalid-typed, and non-JSON structured results
- `team_result` tool success and missing member
- config clamping for `maxMemberCostUsd`
