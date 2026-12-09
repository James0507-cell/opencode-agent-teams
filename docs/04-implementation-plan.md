# Implementation plan

**Status:** Phases 0–2 complete in 0.3.0, including usage/cost, structured results, RPC/TUI, worktree isolation, and live multi-agent validation. Phase 3–4 ideas remain future work (ADR 0007/0008/0009).

---

## 1. Delivery principles

1. **Coordination, not a new runtime.** Use OpenCode child sessions and the event stream; do not duplicate the agent loop.
2. **Test the core without a model.** The `TeamRuntime` seam lets unit tests exercise spawn, messaging, and task transitions.
3. **Ship the current DSH Team shape.** Lead session = team; shared task board; ordinary subagents; standard messaging.
4. **Fail loud, fail safe.** Caps, revision checks, permission assertions, and clear error codes.
5. **Document the limits.** Single process, shared checkout, acceptance-based messaging, advisory write scopes.

---

## 2. Phase 0 — Research and scaffold (complete)

### Deliverables

- [x] Research OpenCode subagent and plugin APIs.
- [x] Research current DSH subagents and Agent Teams.
- [x] Create project package, TypeScript config, license, gitignore.
- [x] Install `@opencode/plugin@2.4.5`, TypeScript, Bun types.
- [x] Create domain types and architecture.
- [x] Create research and product docs.

### Acceptance

- [x] `bun run typecheck` passes.
- [x] The plugin imports through OpenCode's loader.
- [x] A live `team_list` call returns a JSON envelope.

---

## 3. Phase 1 — Server-side MVP (complete)

### 3.1 Core

- [x] `TeamRecord`, `TeamMember`, `TeamTask`, `TeamMessage` types.
- [x] Config defaults and clamping.
- [x] Name validation and default naming.
- [x] Durable store adapter + memory store.
- [x] Per-team mutex and event notifier.
- [x] Task board: create, claim, complete, release, reopen, edit, reassign, delete.
- [x] Dependency validation and cycle detection.
- [x] Write-scope normalization and overlap warnings.
- [x] Revision CAS.
- [x] Coordinator: resolve team, spawn, send, wait, interrupt, remove, disband, message/task methods.
- [x] Event router: `session.status` + idle/execution/deleted, ordering guards, reconnect/resync.
- [x] Hydration without auto-resume, with session reconciliation and lead verification.

### 3.2 Tools

- [x] `team_spawn`
- [x] `team_list`
- [x] `team_send`
- [x] `team_wait`
- [x] `team_message_list`
- [x] `team_interrupt`
- [x] `team_remove`
- [x] `team_disband`
- [x] `team_task_create`
- [x] `team_task_list`
- [x] `team_task_get`
- [x] `team_task_update`
- [x] `team_result`

### 3.3 Safety

- [x] Lead-only spawn/interrupt/remove/disband/reassign.
- [x] Member-only team tools and active-member checks.
- [x] `subagent` permission on spawn.
- [x] Coarse `team` permission resources.
- [x] Caps: `maxMembers`, `maxTasks`, `maxMessageBytes`, `maxMessages`.
- [x] Agent mode check (`subagent`/`all`).
- [x] Team/task generation checks and runtime input validation.

### 3.4 Tests

- [x] Automated test suite (`bun test`; counts drift — run the suite).
- [x] Fake runtime for coordinator tests.
- [x] Plugin registration, disabled config, and hydration-failure test.
- [x] Live OpenCode spawn/list/wait check.

### 3.5 Remaining live validation

- [x] Live two-teammate `team_send` test.
- [x] Live `team_task_*` test.
- [x] Live restart hydration with real sessions.
- [x] Event status transitions (unit).
- [x] Message failure path (unit).
- [x] Assignment failure path (unit).
- [x] `team_wait` timeout and abort (unit).
- [x] Lead-only interrupt (unit).
- [x] Member removal and disband (unit).
- [x] Live worktree isolation and cleanup.
- [x] Live permission denial and restart after SIGKILL.
- [x] Structured-result live check (valid and invalid replies).
- [ ] Cost-guard live check: blocked because the test provider reports `$0` cost for every session; automated tests cover the guard.
- [x] TUI command, no-team panel, and a live one-member roster in a real terminal; long-roster scrolling remains manual.

### Phase 1 acceptance criteria

- A lead can spawn two named teammates, list them, and see statuses.
- A teammate can message the lead and the lead receives it.
- A teammate can claim and complete a task; the lead sees the completed count.
- A stale task update is rejected with the current generation or revision.
- `team_wait` returns on a live event and on timeout.
- `bun run check` passes.
- The plugin loads in a clean OpenCode project and registers all tools.

**Estimate:** 1–2 additional engineering days for the missing live tests and failure-path tests.

---

## 4. Phase 2 — Hardening and recovery

### Work breakdown

| Task | Detail | Status |
|---|---|---|
| Restart reconciliation | On hydrate, verify sessions via `session.get`; mark confirmed-missing members removed and release their tasks. | Done in 0.2.0; transient failures do not delete state. |
| Pending message delivery | On hydrate, optionally deliver queued messages stored before a crash. | Deferred: no auto-replay; `team_message_list` supports manual resend. |
| Delivery idempotency | Use a stable prompt ID per stored message. | Done in 0.2.0: `session.prompt({ id })`. |
| Event accuracy | Handle `session.status`, execution events, and durable sequences. | Done in 0.2.0. |
| Error surface | Structured errors and message inspection. | Partially done: `team_message_list`; a full diagnostic tool remains M3. |
| Task audit | Keep deleted tombstones and expose a deleted filter. | Tombstones kept; deleted filter deferred. |
| Config validation | Invalid types fall back; numeric values clamp. | Done in 0.2.0. |
| Cost visibility | Include tokens/cost in `team_list`. | Planned for M2/M3. |
| Lifecycle | Lead-only member removal and team disband with task/mail cleanup. | Done in 0.2.0. |
| Retention | Bound stored messages; never prune queued mail. | Done in 0.2.0. |

**Estimate:** remaining items are live validation, cost visibility, and a full diagnostic tool.

---

## 5. Phase 3 — UI and observability

### Work breakdown

| Task | Detail | Acceptance |
|---|---|---|
| TUI part | A panel listing members, statuses, tasks, and warnings. | Panel updates on team events without a restart. |
| RPC contract | Typed methods/events for roster/task updates. | TUI/GUI consume the same server state. |
| GUI part (optional) | Desktop task board with claim/complete/reassign actions. | A human can inspect and intervene. |
| Team log | Append task/message events to a session instruction entry or synthetic message. | A team run is inspectable from the session log. |
| Diagnostics | `team_doctor` tool: storage health, orphan sessions, pending messages. | A failed run can be diagnosed without reading code. |

**Estimate:** 2–4 weeks.

---

## 6. Phase 4 — Advanced team semantics

### Work breakdown

| Task | Detail | Acceptance |
|---|---|---|
| Fork teammates | `team_spawn({mode:"fork"})` uses `session.fork` and seeds context. | A fork teammate sees completed parent turns, not the in-flight turn. |
| Structured output | Per-teammate output schema and final capture. | The lead can request validated JSON. |
| Budget guard | Per-member token/cost ceiling. | A member stops or is interrupted at the cap. |
| Worktree isolation | Optional worktree per write-heavy teammate. | Write scopes map to distinct directories. |
| External backends | Claude Code/Codex/ACP adapters. | One-shot external teammates can be spawned and tracked. |
| Multi-process CAS | A lease or journal for shared projects. | Two servers do not overwrite tasks. |

**Estimate:** 4–8 weeks, depending on scope.

---

## 7. Work breakdown structure (MVP)

```text
A. Domain
   A1 types
   A2 config
   A3 names
   A4 errors
B. Persistence
   B1 TeamStore interface
   B2 plugin storage adapter
   B3 memory store
   B4 normalize/migrate
C. Coordination
   C1 KeyedMutex
   C2 TeamNotifier
   C3 task board
   C4 service
   C5 event router
D. Runtime
   D1 TeamRuntime
   D2 OpenCode adapter
E. Tools
   E1 schemas
   E2 permission assertions
   E3 handlers
F. Plugin
   F1 setup/hydrate
   F2 watch/cleanup
G. Validation
   G1 unit tests
   G2 registration test
   G3 live spawn/list/wait
H. Docs
   H1 research
   H2 requirements
   H3 architecture
   H4 tool contracts
   H5 testing
   H6 roadmap/risks
```

---

## 8. Definition of done (MVP)

- [x] All thirteen tools registered.
- [x] Happy-path spawn/list/wait works in a live OpenCode session.
- [x] Task board CAS and dependency logic are unit-tested.
- [x] Message store/deliver path is unit-tested.
- [x] Lifecycle removal/disband and retention are unit-tested.
- [x] Restart reconciliation is unit-tested.
- [x] `bun run check` is green.
- [ ] Live two-teammate message and task test.
- [ ] Live restart recovery with real sessions.
- [x] README and docs are complete.
- [x] No known P1 data-loss bug.

---

## 9. Release checklist

1. `bun install`
2. `bun run check`
3. Load the plugin in a clean project with the example config.
4. Run the live `team_list` prompt.
5. Run the live `team_spawn` + `team_wait` prompt.
6. Verify the child’s `<background-result>` appears in the lead.
7. Verify `team_list` shows the member as inactive after completion.
8. Tag the release and update the changelog.

---

## 10. Suggested commit sequence

1. `chore: scaffold opencode-agent-teams plugin`
2. `feat: add team types, config, and name validation`
3. `feat: add durable store and task board`
4. `feat: add coordinator and runtime seam`
5. `feat: register team tools`
6. `test: cover task board, store, service, and plugin registration`
7. `docs: add research, product, architecture, and validation plans`
8. `test: add live integration checks for spawn, message, and task board`
