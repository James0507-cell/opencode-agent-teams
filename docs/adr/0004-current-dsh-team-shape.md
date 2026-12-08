# ADR 0004 — Mirror the current DSH Team shape, not the historical roster/mailbox

**Status:** Accepted
**Date:** 2026-12-08

## Context

Older DeepSeek Harness write-ups describe Agent Teams as a flat named roster + durable team mailbox + `maxMembers`/`maxPendingMessages`. Current official docs describe Team as a durable shared task board layered over the ordinary subagent tree, with standard `subagent` / `send_message` / `list_agents` / `wait_agent` / `interrupt_agent` controls.

## Decision

Implement the **current** shape:

- team ID = lead session ID;
- teammates = ordinary child sessions;
- control tools (`team_spawn`, `team_send`, `team_wait`, `team_interrupt`, `team_remove`, `team_disband`);
- shared task board with `blockedBy`, revisions, advisory `writeScopes`;
- bounded message retention with `team_message_list` for inspection.

Do not build a separate team service or daemon. Plugin storage keeps a derived roster, task board, and bounded message audit.

## Rationale

- Matches the current official DSH design.
- Reuses OpenCode's native child sessions and auto-reports.
- Less state to invent and reconcile than a separate service.
- A separate service would duplicate session, permission, and event handling.

## Consequences

- The plugin has no historical `maxMembers`/`maxPendingMessages` semantics from older DSH builds; it uses its own caps.
- Membership is persisted in the team record for authorization and audit, but it is derived from sessions created by `team_spawn`; there is no independent membership authority.
- Messages are persisted for delivery tracking and recovery; retention is bounded.
- If a future DSH build reintroduces a stronger roster/mailbox contract, this decision should be revisited.

## Revisit when

- DSH's Team model changes again.
- OpenCode adds a first-class team membership primitive.
