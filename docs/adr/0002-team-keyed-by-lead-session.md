# ADR 0002 — A team is keyed by the lead session ID

**Status:** Accepted
**Date:** 2026-12-08

## Context

A team needs an identity. Options:

1. A separate team object with its own ID and service.
2. The lead session ID as the team ID.
3. A project-level team shared by multiple leads.

## Decision

Use the **lead session ID as the team ID**. There is no separate team service.

## Rationale

- Mirrors DeepSeek Harness's current `TeamId = root SessionId` design.
- The lead session is a natural lifetime carrier: when it ends, the team is no longer active.
- Child sessions already have `parentID = lead`, so the tree and the team identity align.
- No extra creation event or service to manage.
- Storage key `team/<leadSessionID>` is simple and inspectable.

## Consequences

- The team is keyed by and led by the lead session ID. There is no ownership transfer.
- Team storage remains until `team_disband` or deletion of the lead session; deleting the lead session removes the shared record.
- Members lose access when the team is disbanded or they are removed, even though their child sessions remain.
- Multiple teams in one project are possible, one per lead session.
- A project-level shared team would need a different identity and a separate membership model.
- `team_spawn` and `team_task_create` from an unknown root session create a team on demand; `team_list` and `team_task_list` are read-only and do not write storage.

## Revisit when

- Users need a durable team that survives lead-session replacement.
- Teams need to span multiple root sessions or projects.
