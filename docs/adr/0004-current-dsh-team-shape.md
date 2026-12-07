# ADR 0004 — Mirror the current DSH Team shape, not the historical roster/mailbox

**Status:** Accepted  
**Date:** 2026-12-08

## Context

Older DeepSeek Harness write-ups describe Agent Teams as a flat named roster + durable team mailbox + `maxMembers`/`maxPendingMessages`. Current official docs describe Team as a durable shared task board layered over the ordinary subagent tree, with standard `subagent` / `send_message` / `list_agents` / `wait_agent` / `interrupt_agent` controls.

## Decision

Implement the **current** shape:

- team ID = lead session ID;
- teammates = ordinary child sessions;
- standard-like control tools (`team_spawn`, `team_send`, `team_wait`, `team_interrupt`);
- shared task board with `blockedBy`, revisions, advisory `writeScopes`.

Do not build a separate roster/mailbox authority.

## Rationale

- Matches the current official DSH design.
- Reuses OpenCode's native child sessions and auto-reports.
- Less state to invent and reconcile.
- A separate roster/mailbox would duplicate information already in sessions and messages.

## Consequences

- The plugin has no historical `maxMembers`/`maxPendingMessages` semantics from older DSH builds; it uses its own caps.
- Team membership is derived from the roster of created child sessions, not a separate membership log.
- If a future DSH build reintroduces a stronger roster/mailbox, this decision should be revisited.

## Revisit when

- DSH's Team model changes again.
- OpenCode adds a first-class team membership primitive.
