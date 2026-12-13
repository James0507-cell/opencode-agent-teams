# ADR 0012: Retained artifacts are protected by a persistent registry, not the team record

**Status:** Accepted
**Date:** 2026-12-10

## Context

Issues #46–#49 showed that sweep protection coupled to the team record
escapes in four ways: a `team_disband` with the default (retain) options
deletes the record, and the next startup sweep deletes the retained
sessions/worktrees as unrecorded (#47); retained and verified-missing
tombstones were the only unevictable kind, so the documented
50-tombstone bound did not hold for the default removal path (#48);
pending-deletion tombstones were orphaned and mislogged at lead-missing
record deletion, and the bound lagged by one after a deletion completed
(#46); and the sweep dismantled a worktree under a session it had just
failed to stop (#49).

## Decision

Plugin-owned sessions and worktrees are protected by a persistent
**retained-artifact registry** (`RetainedArtifact` in `src/types.ts`,
stored under `artifact/session/<sessionID>` and
`artifact/worktree/<canonical path>` keys in `src/store.ts`), independent
of any team record. The registry is sweep protection only: it carries no
disposition or TTL.

- **Registry-first ordering.** Inside the same locked section, registry
  writes land *before* the team-record `put`/`remove` they protect
  against: tombstone commits, hydrate backfill of legacy removed members,
  verified-missing tombstoning, removal/disband/lead-missing completion
  commits, and the final locked deletes in `disband` and lead-missing
  cleanup (which register survivors and unregister the artifacts deleted
  during that cleanup, tracked by identity). A registry failure therefore
  aborts the record mutation with the record kept and retryable, never
  the reverse.
- **Cleared only on confirmed deletion.** An entry is removed only after
  the runtime confirms the session/worktree is gone (or, for
  verified-missing sessions, after the absence is established — see GC).
- **GC on confirmed absence.** The startup sweep drops an entry when a
  successfully fetched runtime inventory does not contain the artifact
  (per kind); a failed or unavailable inventory never GCs that kind.
  Guard re-reads (`refreshGuards`) share the registry snapshot, so
  entries registered mid-sweep are visible to later checks — but GC
  eligibility is frozen to the identities in the sweep's *initial*
  snapshot: an entry registered mid-sweep cannot be judged against an
  inventory fetched before it existed, so it is deferred to the next
  sweep rather than GC'd here.
- **Pending tombstones are exempt from eviction.** The 50-tombstone bound
  applies to every tombstone except `sessionDeletePending` ones: their
  row is the retry inventory for an owed deletion. Lead-missing cleanup
  attempts owed deletions before deleting the record and keeps the
  record on failure.
- **Verified-missing requires inventory absence.** A session missing from
  `getSession` is marked deleted (and evictable) only when it is also
  absent from a fetched `listSessions` inventory; when the inventory is
  unavailable the lookup miss stands, and when the inventory still lists
  the session it is registered and never marked deleted.

## Consequences

- Disband and lead-missing deletion no longer orphan retained artifacts:
  the sweep consults live records, the registry, and in-flight spawn
  reservations before removing anything, and aborts removals when the
  registry cannot be read.
- Tombstone rows are bounded at 50 non-pending rows regardless of
  retention (#48), at the cost of one small registry record per retained
  artifact; entries for artifacts deleted outside the plugin persist
  until the next successful-inventory sweep GCs them.
- Registry writes are individual storage keys with no cross-key
  transaction (single-process storage, ADR 0011): protection-first
  ordering means a failure mid-sequence leaves the record intact or a
  protective entry behind — never an unprotected retained artifact.
- Sweep cleanup failures are contained: a session whose interrupt or
  removal fails also keeps its worktree (#49 C6), and lead-missing
  cleanup reports its errors on every terminal path (#49 C7).

**Amendment (#53, 2026-12-13).** The registry-first guarantee for
tombstone eviction now lives inside `pruneRemovedMembers` itself (an
async helper): it computes the eviction set, registers the evicted
members' artifacts via `artifactsForMember`, and only then filters
rows and reserves names — at every call site, including spawn's
phase-3 commit, `removeMember`'s main and post-commit phases, the
`session.deleted` event path, resync, and lead-missing cleanup. The
hydrate-only backfill of legacy removed members was removed as
redundant: non-evicted tombstones remain sweep-protected by their team
record row, and the final record deletes in `disband`/lead-missing
cleanup still register all removed survivors separately. A registry
failure throws before the caller's team-record `put`, keeping the
record intact and the operation retryable; when nothing evicts, the
helper performs no registry writes.

## Alternatives considered

- **Keep protection in the tombstone row** (the #43 approach). Rejected:
  it made the common retained/verified-missing tombstones permanently
  unevictable and still lost protection when the record was deleted.
- **A retained-artifacts record with TTL on disband.** Rejected: a TTL
  silently re-exposes artifacts the user chose to keep; absence from a
  live inventory is a stronger deletion signal than elapsed time.
- **No registry; warn in the disband reply.** Rejected: a warning does
  not change the sweep deleting exactly what the tool promised to keep.
