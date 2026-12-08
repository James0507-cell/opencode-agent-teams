# ADR 0003 — Store-before-deliver messaging

**Status:** Accepted; delivery and retention semantics refined by [ADR 0005](0005-member-lifecycle-and-retention.md)
**Date:** 2026-12-08

## Context

OpenCode's plugin API lets us prompt another session, but it does not expose a native agent-to-agent message primitive with an acknowledgement/replay log. We need a durable messaging model that survives a failed prompt and a restart.

## Decision

Use **store-before-deliver, acceptance-based messaging**:

1. Validate the message.
2. Persist it as `queued` with a stable ID (`msg-<n>`).
3. Prompt the target session with sender framing.
4. Persist `delivered` on inbox acceptance or `failed` on rejection.
5. Never transition a message that is already terminal.
6. Notify waiters.

## Rationale

- A crash after step 2 leaves a recoverable record.
- A prompt failure is visible and does not lose the message.
- Stable prompt IDs make transport retries idempotent while a team generation is alive.
- The model sees a framed user message, which is the only reliable delivery channel currently available.
- Bounded retention keeps storage predictable while queued messages remain recoverable.

## Consequences

- Delivery is **acceptance-based**, not exactly-once.
- A crash after prompt acceptance but before the delivery mark leaves a `queued` record; there is no automatic replay.
- Messages are user-role prompts, not native agent-message events.
- Sender attribution lives in the text and metadata, not in a protocol event.
- Prompt IDs include the team generation and stored message ID.
- `team_message_list` exposes retained messages so the lead can inspect and resend a queued or failed message.

## Future work

- Add a pending-message drain on hydrate if auto-replay becomes acceptable.
- If OpenCode exposes native agent messages or a durable inbox, migrate to it.

## Revisit when

- OpenCode adds agent-to-agent messaging with an acknowledgement/replay API.
- Exactly-once delivery becomes a hard requirement.
