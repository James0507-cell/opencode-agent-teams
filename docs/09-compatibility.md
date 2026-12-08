# Compatibility

## 1. Tested matrix

| Component | Tested version |
|---|---|
| OpenCode | 2.4.5 (`opencode --version`) |
| `@opencode/plugin` | 2.4.5 |
| `@opencode/client` | 2.4.5 |
| `@opencode/schema` | 2.4.5 |
| Bun | 1.4.5 |
| OS | Linux x86_64 |

`package.json` pins the tested OpenCode version in `engines.opencode` and uses `@opencode/plugin@2.4.5`. A wider range is not claimed until it is tested.

Live validation in this release covers plugin loading, `team_list`, `team_spawn`, assignment delivery, `team_wait` invocation, and the automatic child report. Peer messaging, live task-board flows, interrupt/remove/disband, permission deny/ask, restart hydration, and worktree isolation are covered by automated tests but not yet live-validated. See [Testing and validation](06-testing-and-validation.md).

## 2. APIs used

Server part:

- `Plugin.define`, `setup`, `ctx.options`, `ctx.storage`, `ctx.tool.transform`;
- `ctx.permission.assert`;
- `ctx.session.create`, `get`, `prompt`, `interrupt`, `remove`;
- `ctx.worktree.create`, `remove`;
- `ctx.event.subscribe` with `types` and `signal`;
- `ctx.agent.get`.

The runtime seam is deliberately narrow (`src/runtime.ts`). Event handling depends on the 2.4.5 event names and payloads:

- `session.status` (busy/idle/retry);
- `session.idle` (deprecated fallback);
- `session.execution.started/succeeded/failed/interrupted`;
- `session.deleted`.

`session.inbox.delivered` is not used because message delivery is acceptance-based.

Optional worktree isolation depends on `ctx.location.project.id` and the host's `ctx.worktree` implementation. The adapter passes only a project ID and a safe generated name to create; the host chooses the actual directory. Removal passes `force: false`, so a dirty worktree fails and is reported rather than deleted. A worktree member accesses the team from the worktree location only when its recorded `TeamMember.worktree` matches that location.

## 3. Storage policy

- Durable values are plain JSON.
- `schemaVersion` is `1`. A record with any other schema version is rejected with `TEAM_SCHEMA_UNSUPPORTED` and is never overwritten by a v1 team.
- Optional fields may be added without a version bump; `normalizeTeam` validates nested records, fills defaults, drops invalid entries, deduplicates IDs/names, and recomputes counters. Legacy records without a location are adopted only when their lead is visible from that location. `TeamMember.worktree` is optional and is cleared after a requested worktree removal succeeds.
- Removing or renaming a required field, changing a status enum, or changing ID semantics requires a migration and a new ADR.
- There is no multi-process CAS. One OpenCode server per team.

## 4. Upgrade procedure

1. Pin the new OpenCode and `@opencode/plugin` versions.
2. Read the upstream plugin migration notes.
3. Update `package.json`, run `bun install`, and commit the lockfile.
4. Verify event names, session APIs, tool context fields, and permission assertions against the installed packages.
5. Run `bun run check`.
6. Run the live smoke and the required live checks in [Testing and validation](06-testing-and-validation.md).
7. Update this file, the README status, and the changelog.
8. Test a packed/installed copy, not only a workspace link, before publishing.

## 5. Deprecations and risks

- `session.idle` is marked deprecated in 2.4.5; `session.status` is the primary signal. The plugin keeps `session.idle` as a fallback.
- OpenCode event subscriptions are live-only: no replay and no automatic reconnection. The plugin reconnects with backoff, verifies the lead/member sessions (retrying a missing lookup once), and reconciles `time`/`outcome` when available; events that leave no session-state trace cannot be recovered.
- Server plugins cannot cancel an already-admitted inbox item. Use `delete_session`/`delete_sessions` when a removed teammate must be stopped completely.
- Worktree creation requires the host's Git/worktree support and a project location. Cleanup is non-forced, so dirty worktrees remain and are reported; the plugin never merges or pushes a teammate branch.
- A worktree teammate may be served by a plugin instance in the worktree location. Cross-location access is restricted to the recorded worktree member, but each instance has its own per-team mutex; task revisions still reject stale task writes.
- TUI and RPC parts are not included in 0.2.0. See [ADR 0006](adr/0006-defer-tui.md).

## 6. Packaging

The package is `private: true` and exports TypeScript source from `src/index.ts`. It is loaded from a local checkout, not from npm. Publishing requires a packaging decision, a build step if needed, and a packed-install smoke test.
