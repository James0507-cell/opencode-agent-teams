# Compatibility

## 1. Tested matrix

| Component | Tested version |
|---|---|
| OpenCode (pinned CI target, full live QA) | 2.4.5 (`opencode --version`) |
| OpenCode (compatibility probe) | 2.6.4 |
| `@opencode/plugin` | 2.4.5 |
| `@opencode/client` | 2.4.5 |
| `@opencode/schema` | 2.4.5 |
| Bun | 1.4.5 |
| OS | Linux x86_64 |

`package.json` pins the tested OpenCode version in `engines.opencode` and uses `@opencode/plugin@2.4.5` types; the `bun run e2e` harness version-gates on `engines.opencode`, so it runs on 2.4.5 and skips on other versions.

Live validation in 0.3.0 covers plugin loading, `team_list`, `team_spawn`, assignment delivery, `team_wait`, peer messaging, task create/claim/complete, interrupt, remove/disband, permission deny, restart hydration after graceful stop and SIGKILL, worktree creation/cleanup, and a packed-install smoke. Structured-result validation and the cost guard have automated coverage; their live QA is tracked in [Testing and validation](06-testing-and-validation.md).

A live probe on **OpenCode 2.6.4** (isolated `opencode serve` with this repo loaded as a plugin) verified plugin load, all 13 tools, the skill, RPC `opencode.agent-teams:state`, session create/get/list/context/prompt/interrupt/remove/move, storage, worktree create/list/`vcs.get`/remove, `permission.assert`, and `event.subscribe` with `session.execution.*`. Four 2.6.4 differences are handled in `src/runtime.ts` / `src/tui.tsx`:

- `session.create` ignores `location` when `parentID` is set (the child is created at the parent's directory). The adapter keeps passing `location` (hosts that honor it at create skip the move) and calls `ctx.session.move({ sessionID, directory })` whenever the created session's location does not match the requested directory, so worktree teammates really run in their worktree. A failed move removes the just-created child session best-effort and propagates, so the spawn compensates instead of reporting false isolation or leaking an orphan session.
- A missing agent rejects with a plain `Error("Agent not found: <id>")` (no tag/status); the adapter maps it to an absent agent (`AGENT_NOT_FOUND`).
- Removing an already-gone worktree directory rejects with `Worktree.DirectoryUnavailableError`; worktree removal treats it as already-gone success (dirty/`Worktree.OperationError` failures still fail).
- The TUI refresh listener also accepts `session.execution.started/succeeded/failed/interrupted`, `session.deleted`, and `session.usage.updated` in addition to the legacy `session.status`/`session.idle`/`session.updated` names.

## 2. APIs used

Server part:

- `Plugin.define`, `setup`, `ctx.options`, `ctx.storage`, `ctx.tool.transform`;
- `ctx.permission.assert`;
- `ctx.session.create`, `get`, `context`, `prompt`, `interrupt`, `remove`, `move` (only when `create` does not apply the requested `location`);
- `ctx.worktree.create`, `remove`;
- `ctx.event.subscribe` with `types` and `signal`;
- `ctx.agent.get`.

TUI/RPC parts:

- `@opencode/plugin/rpc` (`Rpc.define`) and `@opencode/plugin/tui` (`Plugin.define`, `context.data.session.root`, `context.data.listen`, `context.client.rpc`, `context.ui.slot`, `context.keymap.layer`);
- `@opentui/core`, `@opentui/solid`, and `solid-js` as host-provided peers.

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
- There is no multi-process CAS. One OpenCode server per team; pointing two servers at the same storage is unsupported and can silently lose updates ([ADR 0011](adr/0011-single-process-storage.md)).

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
- A worktree teammate may be served by a plugin instance in the worktree location. Cross-location access is restricted to the recorded worktree member; same-process instances share the team lock table, but separate server processes are not serialized. Task revisions still reject stale task writes.
- The TUI part depends on the 2.4.5 TUI plugin API and OpenTUI/Solid peers. OpenCode 2.4.5 has no `session.updated` event; the panel uses `session.status`/`session.idle` plus polling and also tolerates `session.updated` and the 2.6.4 `session.execution.*`/`session.deleted`/`session.usage.updated` names. The command, no-team state, and a one-member roster were visually verified in a real terminal; long-roster scrolling remains manual QA.
- The RPC `team.state` read is bounded and read-only; `interrupt`/`remove`/`disband`/`send` are control methods that mirror the model tools. This is not an authorization boundary for tools; confirmations are UI-level, and server access controls who can call the mutations.

## 6. Packaging

The package is `private: true`, version 0.4.0, and exports TypeScript source from `src/index.ts`, `src/rpc.ts`, and `src/tui.tsx`. `bun pm pack` includes the source, docs, examples, and metadata; CI extracts the tarball entrypoint check. It is loaded from a local checkout, not from npm. Publishing requires a packaging decision, a build step if needed, and a packed-install smoke test; the existing `/tmp` packed-install smoke passed for the server part.
