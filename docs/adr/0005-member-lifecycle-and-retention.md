# ADR 0005: Member lifecycle and bounded message retention

**Status:** Accepted (hydrate-demotion and roster-cap consequences amended 2026-12-09 — see notes inline)
**Date:** 2026-12-08

## Context

The MVP could spawn teammates but never remove them, left messages unbounded, and ran no reconciliation after a restart. Three problems followed:

1. A lead could not retire a failed or finished teammate without leaving it counted against capacity forever.
2. Delivered message history grew without limit in plugin storage.
3. A restart could leave members marked `running` forever, and a transient `session.get` failure could be mistaken for a deleted session.

The task contract already said that only the owner or lead may reopen a completed task, but the implementation allowed any teammate to do so.

## Decision

### Member removal

`team_remove` is lead-only and records a tombstone (`status: "removed"`, `removedAt`). It:

- always attempts to interrupt the member (an already-idle session reports `interrupted: false`);
- releases the member's in-progress tasks to `pending`, clears the owner, and increments each task revision;
- marks queued messages addressed to the member as `failed`;
- leaves the child session intact unless `delete_session: true` is passed;
- makes the removed session fail every team tool with `NOT_A_TEAM_MEMBER`.

Names stay reserved after removal. Reusing a name would make historical task owners ambiguous. Default names search beyond the current roster size, so a team with removed members can still spawn new ones.

`team_disband` is lead-only. It attempts to interrupt every non-removed member, deletes the team record, and optionally deletes child sessions with `delete_sessions: true`. Child sessions are kept by default because transcript deletion is destructive; delete them explicitly when parked inbox items must stop.

### Message retention

`maxMessages` bounds retained history per team (default 200). Queued messages are never pruned; terminal messages are kept newest-first up to the cap. `team_message_list` exposes recent messages and can read one full message by ID, so a queued message left by a crash is recoverable.

Delivery remains acceptance-based: the message is marked `delivered` when `session.prompt` accepts it, not when the model reads it. A crash between storage and delivery leaves a queued message; the plugin does not auto-replay it because auto-resuming teammates after restart is explicitly out of scope.

### Restart reconciliation

On hydrate, the plugin:

- prunes retained messages;
- verifies the lead session and removes a team whose lead is confirmed missing;
- verifies every non-removed member's session;
- marks confirmed-missing sessions removed and releases their tasks;
- reconciles surviving members from session evidence (busy timestamps stay `running`, explicit outcomes apply, no timestamp leaves `starting`/`running` unchanged) — amended 2026-12-09: the original unconditional demotion to `inactive` falsely satisfied idle waits for members still mid-turn;
- leaves status untouched when the lookup fails transiently.

On reconnect, the plugin fetches session state outside the team lock and applies it only if no newer event advanced the member. It uses `time.busy`/`time.idle` to detect a running session and `outcome` to recover a terminal state, so a reconnect can repair a missed busy or completion event. A terminal outcome is ignored when no timestamp exists and the member is still running/starting.

Only tagged `*NotFoundError` or HTTP 404 errors count as missing. Other errors are logged and do not delete roster state. Work is never auto-resumed.

### Event ordering

Members store the last durable event sequence applied to their status. Events with an older or equal sequence are ignored. `session.status` is the primary busy/idle/retry signal; execution events and `session.idle` fill in failure and completion detail.

### Reopen authorization

Reopening a completed task now requires the task owner or the lead, matching the contract. The existing owner remains recorded until the reopen clears it.

## Consequences

- Capacity reflects active members, but removed tombstones and their sessions remain until the lead disbands the team or deletes the session. With `delete_session`/`delete_sessions`, the session and transcript are removed.
- Names are never recycled within a team. The *active* roster is capped by `maxMembers` (configuration range 1–32, default 8). Removed-member tombstones are evicted past 50 retained into the compact `reservedNames` list, and deleted-task tombstones past 100. (Amended for #46–#48: the 50 bound applies to every non-pending tombstone — retained and verified-missing sessions included — because sweep protection moved from the tombstone row to a persistent retained-artifact registry (`artifact/<kind>/<key>` storage keys) that survives tombstone eviction, disband, and lead-missing record deletion; registry entries are cleared only after a confirmed deletion and garbage-collected when absent from a fetched runtime inventory. Tombstones still owing a session deletion (`sessionDeletePending`) stay as retry inventory and are exempt.) Names/IDs are still never reused.
- Terminal message history is bounded by `maxMessages` (queued mail is never pruned, so effective retention is max(queued, cap)); old delivered messages are gone, not archived. Operators who need a full audit must export or persist it externally. (Amended 2026-12-09: queued mail per target is now also capped at `maxMessages` — sends fail with `MESSAGE_QUEUE_FULL` rather than dropping mail.)
- Reconciliation makes one `session.get` call per non-removed member at startup. The active roster is capped (see above), so this is bounded.
- A transient session lookup failure leaves the member's stored status unchanged rather than guessing it finished; the next event or resync corrects it. This is safer than deleting roster state.
- Queued messages are visible but not automatically delivered. The lead must inspect them with `team_message_list` and resend with `team_send`.

## Alternatives considered

- **Delete members immediately.** Rejected: task ownership and message history would lose their referent.
- **Delete child sessions on disband.** Rejected as the default: destructive and surprising. Available only through the explicit `delete_sessions` option.
- **Unbounded message log.** Rejected: plugin storage grows without limit and `team_list` becomes misleading.
- **Drop queued messages on restart.** Rejected: hides recoverable work; failing them loses the payload.
- **Auto-deliver queued messages on hydrate.** Rejected: contradicts the no-auto-resume rule and risks duplicate work.
- **Treat every `session.get` failure as removed.** Rejected: one transient API failure would wipe the roster.
