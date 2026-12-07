# ADR 0003 — At-least-once messaging with store-before-deliver

**Status:** Accepted  
**Date:** 2026-12-08

## Context

OpenCode's plugin API lets us prompt another session, but it does not expose a native agent-to-agent message primitive with an acknowledgement/replay log. We need a durable messaging model that survives a failed prompt and a restart.

## Decision

Use **store-before-deliver at-least-once messaging**:

1. Validate the message.
2. Persist it as `queued` with a stable ID (`msg-<n>`).
3. Prompt the target session with sender framing.
4. Persist `delivered` on inbox acceptance or `failed` on rejection.
5. Notify waiters.

## Rationale

- A crash after step 2 leaves a recoverable record.
- A prompt failure is visible and does not lose the message.
- Stable IDs allow future idempotent retry (`session.prompt({ id })`).
- The model sees a framed user message, which is the only reliable delivery channel currently available.

## Consequences

- Delivery is **at-least-once**, not exactly-once.
- A retry can duplicate a message if the first prompt was accepted but the delivery mark failed.
- Messages are user-role prompts, not native agent-message events.
- Sender attribution lives in the text and metadata, not in a protocol event.

## Future work

- Use idempotent prompt IDs for retries.
- Add a pending-message drain on hydrate.
- If OpenCode exposes native agent messages or a durable inbox, migrate to it.

## Revisit when

- OpenCode adds agent-to-agent messaging with an acknowledgement/replay API.
- Exactly-once delivery becomes a hard requirement.
