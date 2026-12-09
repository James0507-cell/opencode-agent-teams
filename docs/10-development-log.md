# Development log

**Current release:** `0.4.0` (coordination + observability + cost controls + lean predicate waits, owner wake-ups, completion gate, eval harness)
**Last verified:** 2026-12-08, OpenCode 2.4.5, Bun 1.4.5, Linux x86_64.

---

## 1. Milestones

| Milestone | Status | Notes |
|---|---|---|
| M0 — Scaffold | Complete | Package, types, store, task board, coordinator, tools, initial docs. |
| M1 — MVP hardening | Complete | Lifecycle controls, retention, restart reconciliation, event ordering/reconnect, permission resources, runtime failure wrapping. |
| M2 — Observability | Complete | `team_list`, `team_message_list`, `lastError`, usage/cost, state/control RPC, interactive TUI panel, lead skill. |
| M3 — Advanced semantics | Complete (fork blocked) | Structured results, per-member budget, worktree isolation, text-only context handoff. True fork needs a server-plugin API (ADR 0007). |
| M4 — Ecosystem | Pending | External backends, multi-process coordination, templates. |

---

## 2. Completed work

### Core

- Team identity = lead session ID; child sessions with `parentID`.
- Named teammates: validation, reserved `lead`, removed-name reservation, default `agent-N` search.
- Durable plugin storage with nested-record normalization and counter recovery.
- Per-team `KeyedMutex`; first-team creation serialized.
- Task board: create, claim, complete, release, reopen, edit, reassign, delete; generation/revision CAS; dependency validation and cycle detection; write-scope normalization/warnings; caps.
- Messaging: store-before-deliver, `queued` → `delivered`/`failed`, stable prompt IDs, bounded retention, queued messages never pruned.
- Lifecycle: lead-only interrupt, remove, disband; optional child-session deletion; task release and queued-mail failure on removal; lead-session deletion clears team storage.
- Restart: verify member sessions, remove confirmed-missing sessions, release tasks, fail queued mail addressed to them, demote surviving running members; transient lookup failures do not delete roster state.
- Events: `session.status` + execution/idle/deleted; ordering by `created` and durable sequence; sticky failed status; `lastError`; reconnect with exponential backoff and conservative resync.
- Runtime seam: not-found-aware agent/session lookups; structured errors; abort signals; no session metadata override.
- Usage: per-member `cost`/`tokens` from session metadata; `maxMemberCostUsd` guard fails/interrupts over-budget members and refuses new sends.
- Structured results: `result_schema` at spawn, Ajv validation, `team_result` reading the last reply.
- Agent policy: spawn rejects agents whose ruleset denies required team tools (`AGENT_MISSING_TEAM_TOOLS`).
- Worktree isolation: optional per-teammate Git worktree, location-aware child session, opt-in non-forced cleanup.
- Context handoff: opt-in, capped, text-only parent-context excerpt (ADR 0007).
- RPC/TUI: bounded state DTO, control methods, and the interactive **Agent Teams** session panel (ADR 0008/0010).

### Tools

`team_spawn`, `team_list`, `team_send`, `team_wait`, `team_message_list`, `team_result`, `team_interrupt`, `team_remove`, `team_disband`, `team_task_create`, `team_task_list`, `team_task_get`, `team_task_update`.

### Permissions

- `subagent` for spawn.
- Coarse `team` resources: `send`, `interrupt`, `remove`, `disband`, `task:create`, `task:update`, `task:delete`.
- Permission metadata carries target/task/action.
- Read-only tools do not prompt.
- Permission rejection propagates as a tool failure.

### Documentation

- README, CHANGELOG, tool contracts, architecture, product requirements, testing/validation, roadmap/risks.
- CONTRIBUTING, SECURITY, configuration/operations, compatibility.
- ADRs 0001–0006, including lifecycle/retention and TUI deferral.
- ADR 0007 (no true fork; context handoff), ADR 0008 (RPC/TUI adoption), ADR 0009 (worktree isolation).
- Usage/budget/results and RPC/TUI guides.
- PR template and CI hardening, including a packaging job.

---

## 3. Verification

```text
bun run check
$ tsc --noEmit
185 pass
0 fail
715 expect() calls
Ran 185 tests across 14 files.
plugin smoke ok: opencode-agent-teams
```

Coverage (0.3.0 suite): 91.9% functions, 88.4% lines across `src/` (the TUI module is loaded and its controls are exercised live); the TUI command, no-team state, roster, message, interrupt, remove, and disband were exercised in a real terminal.

Live checks on OpenCode 2.4.5 (0.2.0 and 0.3.0):

- Plugin loads from the local checkout and from a packed install.
- `team_list` returns the empty summary without creating storage.
- `team_spawn` creates a child session, delivers the assignment, and `team_list` shows the member.
- `team_wait` observes running → inactive transitions.
- Peer messaging, task create/claim/complete, interrupt, remove/disband, permission deny, and restart (graceful and SIGKILL) passed.
- Worktree isolation and cleanup passed in a scratch Git repository.
- The agent-policy fix rejects `explore` and recommends `general`.

Remaining live checks: structured-result validation, cost-guard trip, and interactive TUI rendering.

---

## 4. Bugs found and resolved

| Issue | Resolution |
|---|---|
| Concurrent first calls could overwrite each other with empty team records. | Serialized team creation under an init lock. |
| Any teammate could reopen another member's completed task. | Added owner-or-lead authorization. |
| Team member history/messages grew without bound. | Added `maxMessages`, queued-message preservation, message inspection. |
| Restart left members running forever. | Hydration verifies sessions and releases tasks from confirmed-missing sessions. |
| Transient session lookup failure could wipe the roster. | Missing-only on tagged/HTTP-404 errors; transient failures are logged and ignored. |
| Stale events could regress status. | `created` timestamp + durable sequence guards. |
| A failure could be erased by a following idle event. | Sticky failed status; `lastError` cleared on the next turn. |
| Runtime calls inside the team lock risked event-handler stalls. | Interrupt/remove/disband session calls moved outside the lock. |
| Prompt retries could duplicate a message. | Stable prompt ID per team generation and message ID. |
| Aborted tool calls could still create/prompt/interrupt. | Abort signals forwarded into session APIs; early `ABORTED` checks. |
| Permission rules needed stable resources. | Coarse permission resources and documented base allow-all policy. |
| Read-only listings created empty team storage. | `team_list`, `team_task_list`, `team_message_list` are read-only. |
| Malformed nested records could crash the coordinator. | Nested validation, invalid-entry filtering, counter recovery. |
| Repeated storage scan cursor could loop forever. | Cursor repetition and page-count guards. |
| Session creation failures surfaced as raw errors. | Structured `SESSION_CREATE_FAILED`; `INTERRUPT_FAILED` for interrupt. |
| Deleting a blocker stranded dependent tasks. | Reject delete/reopen with dependents; complete/reassign re-check dependencies. |
| Task IDs reset after team re-creation, allowing stale writes. | Team/task generation guards; task update requires the generation. |
| Malformed tool inputs could throw raw exceptions or split strings into arrays. | Runtime validation returns `INVALID_ARGUMENT`. |
| A notify between `team_wait` resolving and registering was lost. | Notifier version counter checked before and after registration. |
| Abort was reported as a timeout. | `aborted` is a separate wait outcome. |
| Resync could not recover missed busy/completion events. | Uses `time.busy`/`time.idle` and `outcome`, applied only if no newer event arrived. |
| A deleted lead session left an orphaned team after restart. | Hydrate/resync verify the lead and remove the record. |
| A transient 404 could wipe roster state. | Missing lookups are retried once before removal; transient errors are ignored. |
| Completed tasks could gain incomplete dependencies. | Reject blocked_by edits that add incomplete deps to a completed task. |
| Reopening a blocker with a completed dependent left invalid work. | Reopen rejects in-progress or completed dependents. |
| Empty optional descriptions were rejected. | Optional descriptions allow empty and can be cleared. |
| A future-schema record could be overwritten by team creation. | Unsupported/corrupt records are reported and never overwritten. |
| A legacy team without location could be deleted by another location. | Legacy teams are adopted only when their lead is visible; otherwise skipped. |
| Cross-location team tools could resolve another location's team. | Resolve rejects mismatched locations, including unlocated legacy records until adopted. |
| Spawn persistence failure orphaned a child session. | Best-effort session removal with `SPAWN_STORE_FAILED`. |
| A second notifier waiter replaced the first waiter's set. | Waiter sets are shared per team. |

---

## 5. Agent team log

| Role | Scope | Outcome |
|---|---|---|
| Lead / architecture | Repository, architecture, implementation, integration, Git, final verification | 0.2.0 implemented, tested, documented, pushed. |
| Architecture Research Agent | Verify OpenCode 2.4.5 APIs, event payloads, TUI/RPC feasibility | Identified permission granularity, reconnect gaps, removal semantics, event ordering, abort/prompt-ID gaps; all P0/P1 addressed. |
| Documentation Agent | Audit docs against code | Identified stale counts, missing lifecycle/operations/security docs, permission wording; addressed and re-audited. |
| Independent Code Review Agent | Audit core modules for data loss, authorization, concurrency | Found task-dependent deletion, generation reuse, permission normalization, wait race, send/remove race, validation, payload-bound gaps, and location isolation; all P1 and high-value P2 items addressed. Final confirmation at `9c305b9`: no remaining P0/P1. |
| Testing (lead) | Unit, coordinator, tool-layer, adapter, sync, retention, reconnect | 118 tests across 10 files; ~93% line coverage. |

---

## 6. Git milestones

| Commit | Summary |
|---|---|
| `3d971a0` | Initial scaffold. |
| `bf06e8a` | Pin Bun package manager. |
| `9465453` | Harden lifecycle, recovery, and message retention. |
| `386893f` | Add tool, runtime, sync, config, and retention tests. |
| `c089747` | Harden runtime integration, event recovery, and permissions. |
| `3a54a64` | Document lifecycle, permissions, operations, and compatibility. |
| `6878d6f` | Keep runtime calls outside the team lock; conservative resync. |
| `c40842e` | Align read-only message listing; pin tested plugin API. |
| `48f58a4` | Add development log. |
| `c019747` | Serialize resync writes; clear stale failure state. |
| `0e5876f` | Record live spawn/wait/idle validation. |
| `23f36e9` | Close review findings on task integrity, generations, and waits. |
| `b4aaf94` | Align permissions, lifecycle, generations, and review docs. |
| `60c662d` | Record the second review wave and commits. |
| `25214bc` | Record final live validation and permission/contract corrections. |
| `f8604a8` | Avoid inferring running status from a stale resync outcome. |
| `24a1132` | Final contract, permission, and test-count corrections. |
| `21f41f4` | Add final fix commits to the development log. |
| `24d7627` | Complete the commit log. |
| `539119c` | Require team generation for destructive member operations. |
| `6eb266f` | Log the destructive-generation commit. |
| `18dca31` | Retry a missing session lookup before destructive reconciliation. |
| `60bb638` | Log the final reconciliation commit. |
| `54755dc` | Refresh model-facing task and wait descriptions. |
| `278e4c8` | Align CAS, lead verification, and dependent rules with code. |
| `c335748` | Close remaining P1 review findings. |
| `a7c3cc8` | Document dependency, description, schema, and location rules. |
| `795f273` | Log the final P1 fixes. |
| `3013ac1` | Deny unlocated legacy teams to non-owning locations. |
| `9c305b9` | Log the final location isolation fix. |
| `2be10f5` | Add usage visibility, cost guard, and structured results. |
| `5f54630` | Expose bounded read-only team state over RPC. |
| `0809907` | Add the Agent Teams TUI state panel. |
| `9546559` | Reject teammate agents that cannot use team tools. |
| `e879da1` | Verify the plugin packs with its entrypoint in CI. |
| `b499351` | Merge the read-only RPC and TUI branch. |
| `7ee1b8a` | Merge optional teammate worktree isolation. |
| `0df375a` | Merge optional parent-context handoff. |
| `a825272` | Release 0.3.0 (version, README, docs). |
| `904c038` | Record live QA for structured results, usage, policy, and TUI. |
| `3f8e696` | Normalize live usage-event cache counters. |
| `92eac47` | Address final review findings. |
| `3b271b3` | Reflect the review fixes in docs and counts. |
| `27678ba` | Share team waiters and close review residuals. |
| `df84ea1` | Apply hydration under the shared team lock. |

Remote: <https://github.com/James0507-cell/opencode-agent-teams>

---

## 7. Next work

1. Live structured-result and cost-guard validation (in progress).
2. Interactive TUI visual QA.
3. Team-level budget caps and pre-turn admission checks.
4. True fork if a future server plugin API exposes it.
5. External backend/multi-process coordination (M4).
6. Packaging decision and an npm publication path.
