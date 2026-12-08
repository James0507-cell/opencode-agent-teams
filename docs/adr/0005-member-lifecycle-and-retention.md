# ADR 0005: Member lifecycle and bounded message retention

**Status:** Accepted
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

- interrupts the member if it is starting or running;
- releases the member's in-progress tasks to `pending`, clears the owner, and increments each task revision;
- marks queued messages addressed to the member as `failed`;
- leaves the child session intact;
- makes the removed session fail every team tool with `NOT_A_TEAM_MEMBER`.

Names stay reserved after removal. Reusing a name would make historical task owners ambiguous. Default names search beyond the current roster size, so a team with removed members can still spawn new ones.

`team_disband` is lead-only and deletes the team record after interrupting active members. It does not delete child sessions; deleting sessions is OpenCode's responsibility and is too destructive to hide inside a coordination tool.

### Message retention

`maxMessages` bounds retained history per team (default 200). Queued messages are never pruned; terminal messages are kept newest-first up to the cap. `team_message_list` exposes recent messages and can read one full message by ID, so a queued message left by a crash is recoverable.

Delivery remains acceptance-based: the message is marked `delivered` when `session.prompt` accepts it, not when the model reads it. A crash between storage and delivery leaves a queued message; the plugin does not auto-replay it because auto-resuming teammates after restart is explicitly out of scope.

### Restart reconciliation

On hydrate, the plugin:

- prunes retained messages;
- verifies every non-removed member's session;
- marks confirmed-missing sessions removed and releases their tasks;
- demotes surviving `starting`/`running` members to `inactive`;
- leaves status untouched when the lookup fails transiently.

Only tagged `*NotFoundError` or HTTP 404 errors count as missing. Other errors are logged and do not delete roster state. Work is never auto-resumed.

### Event ordering

Members store the last durable event sequence applied to their status. Events with an older or equal sequence are ignored. `session.status` is the primary busy/idle/retry signal; execution events and `session.idle` fill in failure and completion detail.

### Reopen authorization

Reopening a completed task now requires the task owner or the lead, matching the contract. The existing owner remains recorded until the reopen clears it.

## Consequences

- Capacity reflects active members, but removed tombstones and their sessions remain until the lead disbands the team or deletes the session.
- Names are never recycled within a team, which can grow the roster record. The record remains small (32 members by default, 32-character names).
- Message history is bounded; old delivered messages are gone, not archived. Operators who need a full audit must export or persist it externally.
- Reconciliation makes one `session.get` call per non-removed member at startup. Teams are capped at 32 members, so this is bounded.
- A transient session lookup failure leaves a member `inactive` with its prior status unknown; the next event corrects it. This is safer than deleting roster state.
- Queued messages are visible but not automatically delivered. The lead must inspect them with `team_message_list` and resend with `team_send`.

## Alternatives considered

- **Delete members immediately.** Rejected: task ownership and message history would lose their referent.
- **Delete child sessions on disband.** Rejected: destructive, surprising, and outside the coordination layer's authority.
- **Unbounded message log.** Rejected: plugin storage grows without limit and `team_list` becomes misleading.
- **Drop queued messages on restart.** Rejected: hides recoverable work; failing them loses the payload.
- **Auto-deliver queued messages on hydrate.** Rejected: contradicts the no-auto-resume rule and risks duplicate work.
- **Treat every `session.get` failure as removed.** Rejected: one transient API failure would wipe the roster.
