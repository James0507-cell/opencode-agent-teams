# Changelog

All notable changes to this project are documented here.

## [Unreleased]

### Changed

- TUI redesigned as a centered dialog: `/agent-teams` now opens an xlarge centered dialog over the session instead of a sidebar session panel. New layout with header, stats strip, status-glyph roster rows with selection highlighting, section headers, bounded scrolling, and a key-help footer. `q`/`esc` close; message/remove/disband swap to host dialogs and reopen afterwards. The old `f` fullscreen control is gone.

### Fixed

- Team budget integrity and precedence (#73): evicting removed-member tombstones past the 50-row bound now moves their cached cost/tokens into the team's persisted `retiredUsage` (normalized on read, included in `team_list`/RPC/TUI budget totals), so team spend is never reset by tombstone eviction; work-admission paths (`send`, resend, teammate-owned task creation, claim, reassign) check the team budget before per-member caps so `TEAM_BUDGET_EXCEEDED` wins consistently when both are exhausted, documented in `docs/05` and `docs/11`.
- Task/result edge cases (#59): `parseJsonText` now scans every fenced block (JSON-labelled first, then the raw and stripped bodies of other fences, then the whole reply), so a valid `json` result fence after another code block, or an inline unlabeled fence such as `true`/`42`, validates; `notifyTaskOwners` lookup failures are logged and never turn an already-committed task mutation into an error; deleted-task tombstones are evicted oldest-deletion-first via `updatedAt`; `team_wait` rejects a non-number `timeout_ms` with `INVALID_ARGUMENT`.
- TUI dialog no longer crashes on `opencode-native` (#54): `EmptyBody`'s loading/error/ready branches were IIFE children of nested `<Show>` elements that type-asserted the load result and dereferenced `result.output.found` while the load was still in the `loading` status — valid under the TypeScript TUI's lazy Solid transform, but fatal under the native JS host's eager JSX evaluation (upstream anomalyco/opencode#70681), which crashed the dialog before any RPC was sent. The branches are now keyed function children narrowed by status, with a guarded `output?.found` read so even an eagerly invoked branch in the wrong status renders the loading UI instead of throwing; rendered text for all four outcomes is unchanged.
- Legacy tombstone eviction is registry-first at every prune site (#53): `pruneRemovedMembers` now registers the evicted tombstones' retained sessions/worktrees before their rows are filtered, inside the shared helper itself — spawn's commit phase, `team_remove` and its post-commit phases, the `session.deleted` event path, resync, and lead-missing cleanup are all safe regardless of call order, so a pre-registry team used without a successful hydrate (direct service use, or the hydrate-failure recovery path where tools still load) can no longer evict an unregistered retained tombstone and feed its session/worktree to the startup sweep. A registry failure aborts the caller's record put with the record intact and retryable; the hydrate-only backfill is superseded by the helper. The sweep's fail-closed abort when the registry cannot be read is now pinned by a test.
- Retention/sweep residuals (#46–#49): a persistent retained-artifact registry now protects deliberately kept sessions/worktrees independently of the team record, so `team_disband` defaults, tombstone eviction, and lead-missing record deletion no longer feed them to the startup orphan sweep; the 50-tombstone bound applies to all non-pending tombstones (retained and verified-missing included) and holds immediately when a removal returns; verified-missing sessions are marked deleted only when absent from the session inventory and become evictable; pending-deletion tombstones are attempted during lead-missing cleanup (record kept on failure) and logged distinctly from retained sessions; the orphan sweep keeps a worktree when its session's interrupt/removal failed, and lead-missing cleanup reports errors on every terminal path. Registry entries are cleared after confirmed deletions and garbage-collected when absent from a fetched inventory.
- Concurrent `retry_id` resends of the same message no longer report a false delivery failure (#50): resends are serialized per message, so the second caller observes the delivered record (`MESSAGE_ALREADY_DELIVERED`, one prompt) or re-prompts after a failed first attempt instead of failing with a misleading "team removed or member removed" error for a delivered message. Defence in depth: a delivery whose mark reports the record already delivered now returns success idempotently.
- Retained-session tombstones are no longer evicted past the 50-tombstone bound (#43): a removed member whose session was deliberately kept (`delete_session` not requested) keeps its tombstone — and with it the `sessionID` reference — until the session is actually deleted or the team is disbanded, so the next startup's orphan sweep can no longer delete a kept session as "unrecorded". Eviction order is now oldest-`removedAt` first (was array/creation order).
- Post-merge review follow-ups (#42): lead-missing cleanup now mirrors `team_disband`'s delta loop — a member spawned during cleanup is cleaned up before the team record is deleted — and logs the removed members it excludes (with retained-session/worktree detail) instead of silently orphaning them; the startup orphan sweep no longer deletes a session whose interrupt failed (the title pattern is a heuristic, not proof of plugin origin); `KeyedMutex` acquire timeouts are clamped to the `setTimeout` limit instead of overflowing; the coverage gate (`scripts/coverage.ts`) now cleans its temp directory on failure exits and fails closed on an empty lcov filter; docs/06 §3.8 and the docs/08 sweep pointer corrected; CI workflow actions SHA-pinned. The #36 in-flight-send regression test now asserts the guarantee the fake actually provides (delivery rejected/tombstone) rather than prompt cancellation.
- Documentation drift swept: session-panel claims replaced with the centered-dialog reality (docs/03), hydrate demotion wording corrected to evidence-based reconciliation (docs/02, docs/08, ADR 0005 amended inline), ADR 0010 fullscreen element marked superseded, docs/13 bannered as a historical snapshot, brief-example payloads in docs/05 corrected to the shapes actually returned, and hand-written test counts removed from living docs (suite counts drift; run `bun test`).
- Startup validation is surfaced instead of silent: config parsing reports unknown keys, string coercions, clamps, and invalid values once at startup (plus an effective-config line that also warns state/locks are single-process), examples/README show the full options form including `maxMemberCostUsd`/`wakeOnTaskReady`, and a disabled install now registers no TUI entry points. The spawn agent gate now requires the full teammate workflow (`team_message_list` and `team_task_create` added; lead-oriented `team_wait`/`team_result` stay optional for teammates).
- Error surface consistency: unexpected non-domain tool failures are wrapped in a structured `INTERNAL` envelope (logged with cause) instead of escaping raw; serialized-size validation counts UTF-8 bytes, not UTF-16 code units; `team_send` validates message emptiness/size before budget/target refusal so callers fix the right problem. Retention wording corrected: effective message retention is max(queued, cap), and deleted tasks/tombstones are retained until disband (single-process storage has no CAS/etag — documented limitation, startup warned).
- RPC destructive actions now assert the same configured `team` permissions as the model tools when a permission handler is injected (production wiring passes the host permission service; state reads stay assert-free). The RPC host exposes no caller identity and `teamID` is the broadcast lead session ID, so under the default allow policy server access remains the authorization boundary — SECURITY.md, the skill, and docs/12 now state this trust model precisely instead of claiming unconditional lead-only gating.
- TUI traps fixed: failed nested remove/send/disband actions reopen the dialog (finally-reopen with the error toast) instead of stranding the user; interrupt now confirms via the host confirm dialog like remove/disband; `escape` is bound (in an always-enabled close layer alongside `q`, which also works while busy and suppresses reopen); selection survives remounts per session; the selected row scrolls into view on long rosters.
- Message delivery honesty and idempotent retry: prompts to idle/not-yet-running targets (and the lead) now pass `resume: true` through the runtime seam (spawn assignments too), so the documented idle-resume behavior is actually implemented; `team_send` gains `retry_id` to resend a stored failed/queued message under its original stable prompt ID (original sender or lead only, `MESSAGE_ALREADY_DELIVERED`/`MESSAGE_FORBIDDEN` guards) so accept-then-error failures collapse via host dedup instead of duplicating on a fresh resend; delivery-failure errors now surface when the stored record could not be marked failed (`storedStatus: "queued"`, still retryable). Tool/docs wording now states delivered means inbox acceptance, not read/acted-on.
- Budget enforcement is unified across discovery paths: hydrate/resync now fail and interrupt an over-budget `starting`/`running` member exactly like the live usage-event path (previously flag-only), inactive members are flagged without status change, usage merges are monotonic (stale low readings cannot un-trip the guard), a failed budget interrupt is recorded on the member's cap error, and the RPC/TUI state DTO computes `budgetExceeded` live from cached cost against the configured cap so it agrees with `team_list`.
- Cleanup ordering: `team_disband` now runs requested interrupts, session deletions, and worktree removals before deleting the team record (with a delta loop for members spawned during cleanup), so an abort or cleanup failure leaves the record — the only cleanup inventory — intact and the disband retryable instead of orphaning requested deletions. Removed members' kept sessions are included in `delete_sessions` disbands (sessions actually deleted earlier are tracked via `sessionDeleted` and skipped). `team_remove` records a failed session deletion as retryable pending cleanup on the tombstone and can be repeated to finish it.
- Worktree inventory: spawns record `worktreeBranch` (best-effort from the host VCS API at creation) on the member, summary, and state DTO, and the assignment prompt names it; worktree directory names are now injective (stable hash suffix — previously distinct names like `a-b`/`a--b` could collide after sanitisation); location matching canonicalizes path spellings (trailing slashes, duplicate separators, `.`/`..`, backslashes) instead of exact-string equality; spawn commit compensation errors are no longer swallowed when a typed revalidation error is rethrown. Branches are recorded but never deleted by the plugin (documented). `SECURITY.md` worktree wording corrected.
- Capacity reporting now matches enforcement: team summaries expose `capacity.occupied` (every non-removed member, the population the spawn quota counts) alongside `running`, `TEAM_FULL` errors carry `{occupied, limit}` details and explain that finished/failed members keep their slots until removed, and the TUI shows occupied/limit. Default-name exhaustion is now `NAME_EXHAUSTED`, distinct from capacity `TEAM_FULL`. Member summaries also surface the spawn-time `model`.
- `team_wait` predicates are exact: `member_idle` means `inactive` only (failed/removed no longer satisfy), `all_idle` requires a non-empty roster with every non-removed member `inactive` (failed blocks), `task_completed` means `completed` only (deleted no longer satisfies), `all_tasks_completed` requires at least one visible task, empty collections never satisfy `all_*` vacuously, and `timedOut: true` now always implies `satisfied: false`. Wait-timeout bounds are unified (`WAIT_TIMEOUT_MIN_MS`/`MAX_MS`, 1000–300000) across tool schema, service, and config: explicit timeouts below the minimum are rejected instead of clamped.
- Completion wake-up is now reachable through the public API: tasks can be pre-assigned while blocked (`team_task_create` gains `owner`; `reassign` no longer requires satisfied dependencies and leaves the task `pending` until unblock), only the owner or lead may claim a pre-assigned task, and completing a blocker now actually wakes pending dependents' owners (one combined message per owner). Ready creation/reassignment wakes as before; blocked assignment does not wake prematurely. Removing a member also releases its pending pre-assigned tasks.
- Task-board minors: failed `edit` no longer half-mutates (all fields validate before assignment); reopening a deleted task reports `TASK_DELETED` instead of a misleading not-completed error; the creator may edit/delete their own unowned pending task; completions record `completedBy`/`completedAt` (cleared on reopen); `reassign`/create-owner targets must be live members (failed members rejected); mutation results now carry write-scope `warnings`, overlap warnings include pending pairs, and task lists return full `blockedBy`/`writeScopes` arrays (only descriptions truncate) so list output is safe to round-trip. The `generation` CAS remains required at the tool layer (the production boundary); direct internal board/service callers may omit it.
- Completion gate catch-22 fixed: a schema-bearing teammate now supplies its structured result as the `result` value on the `team_task_update(action:"complete")` call itself. The payload (any JSON value, ≤ 64 KiB; explicit `null` counts as supplied) is validated against the member's schema inside the lock and stored as the member's latest result (`storedResult{value, taskID, completedAt}`), which `team_result` then returns (`source: "completion_payload"`) in preference to the final reply. Previously completion required an already-valid latest reply, which a real teammate cannot produce before its completion call — first completions failed `RESULT_INVALID` and tasks lingered `in_progress`. Missing/invalid payloads still fail `RESULT_INVALID` with the task unchanged for a corrected same-revision retry; ineligible completions still surface the authoritative task error. Lead override without a payload is unchanged; a lead-supplied payload is validated and stored on the owner. This also closes the stale-reply residual: a stored/final reply can no longer complete a different task. Reopening/deleting the completing task clears its stored result.
- Restart hydration no longer marks busy teammates idle: `hydrate()` now reconciles member status from session evidence (busy timestamp stays `running`, explicit failed/succeeded outcomes apply, no evidence leaves status unchanged), matching event-stream resync. Previously a server restart mid-turn falsely satisfied `team_wait` `all_idle`/`member_idle` waits.
- TUI selection is anchored to the member's session ID instead of a roster index, so a removal elsewhere (which re-sorts tombstones last in the state DTO) can no longer silently retarget interrupt/remove/message to a different teammate; when the anchored member leaves the payload the dialog selects nothing and refuses destructive actions until the user moves again.
- `team_spawn` no longer holds the whole-team lock across runtime I/O (agent lookup, seed-context read, worktree/session creation, assignment prompt): it now reserves the name/capacity slot under a short lock, runs I/O unlocked, then commits and finalizes in short locked phases, mirroring `team_send`. A hung assignment prompt or slow worktree creation no longer blocks unrelated team operations or event handling. Concurrent spawns fail fast on a reserved name/slot instead of queueing behind the in-flight spawn.
- Result-schema completion gate is coupled to the task being completed: the latest reply is now validated only when the acting member owns that `in_progress` task at the supplied revision, and those premises are revalidated on the committing snapshot inside the lock. Previously the gate validated whatever the latest reply was, before the lock, so invalid replies masked authoritative task errors (`TASK_NOT_FOUND`, `TASK_STALE_REVISION`, `TASK_FORBIDDEN`, …) for ineligible completions.
- `team_wait` timeout recovery guidance: the tool description, lead skill, and teammate prompts now direct a timed-out predicate wait to board inspection (find the incomplete task/owner — often a finished artifact whose task was never completed), owner nudges via `team_send`, lead completion/reassignment, or synthesis from artifacts; teammates are told to complete or release claimed tasks before ending their turn.
- TUI dialog refresh flicker: polls returning an unchanged payload no longer re-render (payload dedupe via `payloadKey`), the `refreshing…` header toggle is gone, and the header clock is fixed-width `HH:MM:SS` advancing only on payload change. Idle dialogs are now pixel-stable across polls.

- RPC/TUI control honesty and abort handling (#60): control handlers forward the RPC call AbortSignal to the service so an aborted `interrupt`/`remove`/`disband`/`send` stops instead of continuing destructive work; `remove` returns cleanup `errors` (interrupt, session delete, worktree remove) and any `worktreeRemoved` path, and the TUI warns instead of toasting unconditional success; a disband that keeps the team record after cleanup failure is reported as "Disband did not complete; team kept" rather than "Team disbanded"; `looksUnavailable` matches only explicit HTTP/status-404 wording, not digits inside identifiers.

## [0.4.0] — 2026-12-09

Lean coordination release: predicate waits, owner wake-ups, structured-result completion gate, effort/decomposition guidance, and a live eval harness. See `docs/13-improvement-research.md` for the research behind these changes.

### Changed

- Mutation tools (`team_spawn`, `team_send`, `team_interrupt`, `team_remove`, `team_task_create`, `team_task_update`) now return a brief team view (`teamID`, `generation`, `capacity`, task/message counts) instead of the full roster summary, keeping per-operation payloads proportional to the change. `team_list` and `team_wait` still return the full summary. See `docs/13-improvement-research.md`.
- `team_wait` accepts an `until` predicate (`all_idle`, `member_idle`, `task_completed`, `all_tasks_completed`) that loops internally until the condition holds, instead of returning on the first team event; results now include `satisfied`.
- New `wakeOnTaskReady` option (default `true`): `team_task_update` messages the owner when a lead assigns/reassigns a task to them or when a completion unblocks a task they own; the result lists `notified` members. Delivery failures are logged, not fatal.
- Completion gate: a member spawned with `result_schema` can only complete a task when its latest reply validates against the schema (`RESULT_INVALID` otherwise, task unchanged). The lead completing on a member's behalf remains an override.
- Lead skill and teammate prompts now encode effort scaling (smallest team that fits, 2–3 by default), context-centric decomposition (feature and its tests stay with one teammate), task sizing, predicate waits, a blackbox verifier recipe with concrete criteria, and the `result_schema` completion gate.
- `scripts/eval.ts` (`bun run eval`): live native-vs-team scenario harness with required-content scoring. First runs (2026-12-09, one sample per cell, trivial tasks): all arms scored 1.00; team wall time was ~1.7–2.1× native. See `docs/06-testing-and-validation.md` §3.5.

### Tests

- Expanded to 197 tests / 771 expectations across 14 files, including brief mutation results, predicate waits, owner wake-ups, the completion gate, config parsing, and skill content.

## [0.3.0] — 2026-12-08

### Added

- Per-member usage tracking: `cost`, `tokens`, and `usageUpdatedAt` are refreshed from session metadata events and exposed in `team_list`.
- `maxMemberCostUsd` budget guard. When a member reaches the cap it is marked `budgetExceeded`, failed and interrupted if active, and further `team_send` work is refused with `MEMBER_BUDGET_EXCEEDED`.
- `team_result` for reading a teammate's last assistant reply, with optional JSON Schema validation through Ajv (`result_schema` on `team_spawn`). Invalid replies return `valid: false` with field errors.
- `team.state` RPC (`opencode.agent-teams`) returning a bounded, versioned DTO with no message bodies, plus `interrupt`/`remove`/`disband`/`send` control methods. `found: false` is a normal result.
- An interactive TUI `session.panel` named **Agent Teams**, plus palette and slash commands: `/agent-teams` (alias `/teams`), polling every two seconds and refreshing on session events.
- Focused panel controls for teammate selection, interrupt, remove (with session/worktree options), messaging the teammate or lead, disband (with cleanup options), refresh, fullscreen, and close; destructive actions use confirmation dialogs.
- A lead-facing `agent-teams` skill registered through `ctx.skill.transform` so the model can load the workflow on demand.
- Spawn-time agent policy validation: agents whose ruleset denies the required team tools are rejected with `AGENT_MISSING_TEAM_TOOLS` (for example, `explore`).
- Optional per-teammate Git worktree isolation via `team_spawn({ worktree: true })`: the plugin creates a uniquely named worktree, starts the child session at that directory, records the path on the member, and tells the teammate that the lead uses a different checkout.
- `team_remove({ remove_worktree: true })` and `team_disband({ remove_worktrees: true })` for explicit, non-forced worktree cleanup. Cleanup failures are reported; worktrees are kept by default.
- Runtime seam methods `createWorktree`/`removeWorktree`, child-session `location` passthrough, and `TeamMember.worktree`/summary visibility.
- `team_spawn({ seed_context: true })` for an explicit, opt-in parent-context handoff. It prepends a clearly labeled, truncated excerpt of the lead's recent user/assistant text to the teammate assignment. This is text-only and not a fork: tool calls, files, and reasoning are not copied. See [ADR 0007](docs/adr/0007-fork-via-context-handoff.md).
- `maxSeedContextChars` setting (default 20,000; clamped 1,000–100,000) capping the seeded excerpt.
- Runtime `getConversationText()` seam that formats recent user/assistant text and marks truncation, with fake-runtime support for tests.
- Members and team summaries expose only `seededContext` and `contextSeedChars`; the excerpt itself is never written to plugin storage.
- Package exports `./rpc` and `./tui`, TUI peer/dev dependencies, and a CI packaging job.

### Changed

- Spawn failure recovery now removes both the child session and any worktree it created when persistence fails, and removes an orphaned worktree when child creation fails.
- The TUI plugin uses the distinct id `opencode-agent-teams.tui` and passes the session location with RPC calls.
- Docs cover usage/budgets/results, RPC/TUI, worktree isolation, and the no-fork decision.

### Fixed

- Live `session.usage.updated` events report cache counters as `tokens.cache.{read,write}`; the handler now normalizes them to `cacheRead`/`cacheWrite` instead of storing a malformed token shape. The usage test now uses the real event payload.
- The budget flag is recomputed from persisted cost and the current cap on hydrate/resync, so raising the cap clears a stale `budgetExceeded` flag and lowering it re-arms the guard. A budget-failed member keeps its `failed` status and cap error through the guard's own interrupt event.
- Structured results support schemas with `$id` (Ajv `addUsedSchema: false`); `$async` schemas are rejected with `INVALID_RESULT_SCHEMA` instead of silently reporting invalid results.
- Agent-policy spawn validation now checks the coarse `team` actions used at execution (`send`, `task:update`), not only tool-name visibility.
- Seeding parent context now happens before worktree creation, so an abort during the read cannot leak an unrecorded worktree; an abort after worktree creation removes it.
- Background status/usage events are written only by the team's own location; a worktree-location instance can no longer resurrect removed members or a disbanded team through a stale event write. Team locks are process-wide, serializing plugin instances loaded in one server process.
- The RPC/TUI member projection orders active members before removed tombstones, so the 50-member cap cannot hide current work.
- TUI RPC errors handle plain `{ type, message }` objects, read the host client per call (survives server restarts), and route with the root session's location.
- Oversized newest parent-context messages keep their end (the conclusion), matching the fake runtime and test expectations.
- Removed dead `TEAM_POLICY`/`isTeamState` exports and corrected the budget/removal doc comments.
- `team_disband({ delete_sessions: true })` skips removed members' sessions instead of reporting `Session.NotFoundError` for sessions already deleted by `team_remove`.
- Waiters share a process-wide notifier, so a worktree-location `team_wait` wakes when the lead-location instance processes the event.
- Resync preserves budget-failed status/error, and clearing the cap moves a cap-failed member to inactive; legacy stored `$async` schemas are rejected at read time; wildcard permission rules (`team*`, `task:*`, `?`) are evaluated.
- Hydration reloads and applies each team under the shared team lock, closing the last same-process startup race with a concurrent removal.

### Tests

- Expanded to 185 tests / 715 expectations across 14 files, including worktree isolation and recovery, context seeding and truncation, agent policy, usage/budget reconciliation, structured results with `$id`, RPC state/control handlers, skill registration, and TUI module/error loading.

## [0.2.0] — 2026-12-08

### Added

- `team_remove` for lead-only member removal: interrupts active work, releases in-progress tasks, fails queued mail, preserves the member record for auditability, and optionally deletes the child session.
- `team_disband` for lead-only team teardown: interrupts active members, deletes shared roster/task/message state, and optionally deletes child sessions.
- `team_message_list` for inspecting recent messages, filtering by delivery status, and reading a full message by ID.
- `maxMessages` retention setting (default 200); queued messages are never pruned.
- Restart reconciliation that verifies member sessions and releases tasks from confirmed-missing sessions.
- Event-stream reconnect with exponential backoff and post-reconnect status resync.
- Event ordering by `created` timestamp plus durable sequence; `session.status` is the primary activity signal, a failed status survives a following idle, and the failure message is exposed as `lastError` until the next turn.
- Stable prompt IDs for assignments and messages, plus abort-signal propagation into session create/prompt/interrupt/remove.
- Per-team `generation` and per-task generation guards, rejecting stale snapshots after a team is re-created.
- Coarse permission resources (`send`, `interrupt`, `remove`, `disband`, `task:create`, `task:update`, `task:delete`) with target/action metadata.
- Runtime input validation with structured `INVALID_ARGUMENT` errors and payload caps.
- Dependency integrity: `complete`/`reassign` re-check dependencies; deleting a blocker with non-deleted dependents is rejected, and reopening is rejected while a dependent is in progress or completed. Completed tasks cannot gain incomplete dependencies.
- Empty optional descriptions are accepted and can clear a task/spawn description; required text remains non-empty.
- Future-schema or corrupt storage records are reported and never overwritten.
- Legacy teams without a location are adopted only by a location that can see their lead; other locations skip them.
- Wait version counter closes the notify-before-registration race; aborts are reported as `aborted` rather than `timedOut`.
- Resync restores running/failed/inactive state from session timestamps/outcome and verifies the lead session.
- `team_remove`/`team_disband` include destructive flags in permission metadata and attempt interrupts regardless of cached status.
- Task-list description, dependency, and write-scope truncation; message-list text truncation.

### Changed

- First-team creation is serialized, so concurrent initial calls cannot overwrite each other with empty records.
- Reopening a completed task now requires the task owner or the lead, matching the documented contract.
- Invalid configuration types now fall back to defaults instead of being coerced to minimum values.
- Removed member names stay reserved to keep historical task owners unambiguous.
- Only task creation and spawn create the lead's team record on demand; `team_list` and `team_task_list` are read-only and do not write storage.
- Child-session creation no longer replaces parent metadata inheritance.
- Removed unused runtime, prompt, and task-board helpers.

### Fixed

- Message delivery status can no longer overwrite a failed/cancelled state after the fact.
- Transient session lookup failures during hydration no longer mark every member as removed.
- Session creation failures are reported as structured `SESSION_CREATE_FAILED` tool errors.
- `team_wait` reports `TEAM_NOT_FOUND` if the team is disbanded while waiting.
- Storage normalization now validates nested members/tasks/messages and recovers ID counters instead of trusting malformed records.
- Storage scans stop on a repeated cursor instead of looping forever.
- The event loop no longer blocks on storage I/O while the host waits for the subscriber.

### Tests

- Expanded from 30 to 118 tests across 10 files, including tool handlers, permissions, runtime adapter, concurrency, event sequencing, restart recovery, reconnect, and retention.

## [0.1.0] — 2026-12-08

### Added

- Initial plugin scaffold for OpenCode 2.4.5.
- Named teammate spawn with child sessions (`team_spawn`).
- Team roster and status summary (`team_list`).
- Durable peer messaging with steer/queue delivery (`team_send`).
- Event-driven wait (`team_wait`).
- Lead-only interrupt (`team_interrupt`).
- Shared task board with dependencies, revisions, ownership, and advisory write scopes (`team_task_create`, `team_task_list`, `team_task_get`, `team_task_update`).
- Plugin storage adapter, memory store, JSON normalization, and restart hydration.
- Per-team mutex, revision CAS, caps, and permission assertions.
- 30 unit/registration tests.
- Live OpenCode validation for `team_list` and spawn/wait/auto-report.
- Research, product, architecture, tool-contract, testing, roadmap, and ADR documentation.
