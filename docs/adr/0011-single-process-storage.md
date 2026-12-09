# ADR 0011: Multi-process use of shared team storage is unsupported

**Status:** Accepted
**Date:** 2026-12-09

## Context

Team state is stored as one JSON record per team (`team/<leadSessionID>`) in
the host's plugin storage, and every mutation is a whole-record
read-modify-write (`PluginStorageTeamStore.put` is an unconditional
`storage.set`). Coordination — the per-team mutex (`KeyedMutex`), spawn
reservations, the session index, and the notifier — is in-process only.

The host storage API in `@opencode/plugin@2.4.5` exposes no
etag/conditional-write primitive, so record-level compare-and-swap in `put`
is impossible with current host APIs. Two OpenCode server processes pointed
at the same project/storage therefore silently lose each other's updates:
each reloads, mutates its copy, and overwrites the other process's commit
(last-writer-wins), and capacity/name checks race across processes.

Issue #27 asked for detection/refusal of this scenario, or an explicitly
documented unsupported position. A characterization test (two service
instances with separate lock tables sharing one store, simulating separate
processes) reproduces the lost update deterministically.

## Decision

**Running two OpenCode servers against the same project/team storage is
unsupported.** The plugin:

- logs the single-process limitation loudly at every startup
  ("state and locks are single-process — do not run two servers against the
  same project");
- documents the position here and in `docs/08`/`docs/09` instead of
  pretending cross-process safety;
- does **not** attempt heartbeat/owner-marker detection: a marker write is
  itself unconditional, so two processes can both pass a "fresh owner"
  check (last marker writer wins), and a stale-marker refusal would need a
  liveness definition the plugin cannot verify for another process. A
  detector that cannot fail safe is worse than an honest warning because it
  implies protection it does not provide.

Within one process the model is unchanged: the shared `KeyedMutex` (with
acquire timeout, #28), generation guards, and revision CAS serialize all
mutations.

## Consequences

- Separated worktree-location plugin instances **in the same server
  process** remain supported: they share the lock table, notifier, and
  spawn reservations by design.
- Two genuinely separate server processes (e.g. a standalone server per
  worktree) must use distinct projects/storage; pointing them at one
  project can lose roster/task/message updates without any error surfacing.
- The startup orphan sweep (#29) assumes a single process per location: it
  uses this process's spawn reservations to recognize in-flight spawns, and
  its grace bound only approximates another process's in-flight window.

## Revisit when

The host storage API gains conditional writes (etag/CAS) or transactions.
Then `put` should become reload-retry CAS on a record version, cross-process
coordination can be made safe, the characterization test in
`tests/service.test.ts` ("ADR 0011") must be rewritten, and this ADR
superseded.

## Alternatives considered

- **Owner/heartbeat marker with refusal.** Rejected: non-atomic, cannot
  distinguish a live peer from a crashed one's stale marker without false
  refusals or false negatives; clock/TTL tuning would be guesswork.
- **File locks beside plugin storage.** Rejected: plugin storage is
  host-managed (not a documented directory the plugin may lock/coordinate
  through across hosts), and a lock file would not make the storage writes
  themselves atomic.
- **Split storage keys per entity.** Deferred (see `docs/13` G7): reduces
  overwrite blast radius but does not fix lost updates without CAS.
