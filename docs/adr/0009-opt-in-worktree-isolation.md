# ADR 0009: Opt-in worktree isolation

**Status:** Accepted
**Date:** 2026-12-08

## Context

By default a team shares one checkout. `writeScopes` is advisory, so two
teammates editing overlapping files can corrupt each other's work. OpenCode
exposes `ctx.worktree.create`/`remove`, and `session.create` accepts a
`location.directory`, so a teammate can run in its own Git worktree without a
new runtime.

Worktrees also create new failure modes: creation can fail, cleanup can discard
uncommitted work, and the plugin does not know how to merge branches.

## Decision

Worktree isolation is per spawn, not a global setting.

- `team_spawn({ worktree: true })` creates a uniquely named worktree derived
  from the teammate name, team generation, and team ID. The child session is
  created with `location.directory` set to that path.
- The path is stored as `TeamMember.worktree`, returned in member/team
  summaries, and included in the assignment prompt. The prompt explicitly says
  the lead uses a different checkout and that uncommitted changes are not
  shared.
- The plugin does not merge, rebase, push, or delete the branch automatically.
- Spawn recovery is explicit: if child creation fails, the new worktree is
  removed best-effort; if persistence fails, the child session and worktree are
  removed best-effort. The original structured error is still returned, with
  cleanup failures in its details.
- Cleanup is opt-in. `team_remove({ remove_worktree: true })` and
  `team_disband({ remove_worktrees: true })` remove recorded paths through the
  runtime. Removal is non-forced (`force: false`), so a dirty worktree fails and
  the failure is reported instead of deleting uncommitted work. A successful
  member worktree removal clears the recorded path; a failure keeps it for a
  later retry. On disband, the team record is deleted after cleanup; a failed
  path is reported in `errors` and must be cleaned up manually because there is
  no record left to retry from.

## Consequences

- Write-heavy teammates can work concurrently without sharing a checkout.
- Leads must merge or otherwise consume the teammate's branch themselves.
- Worktrees accumulate until explicitly cleaned; that is intentional because
  they may contain uncommitted work.
- Worktree support depends on the host's Git integration. A non-Git project
  gets `WORKTREE_CREATE_FAILED` and can retry without the flag.
- Worktree isolation is a collision-reduction tool, not a security boundary.
  Teammates still run under the same session permissions.
