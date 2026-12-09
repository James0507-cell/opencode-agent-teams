# Product requirements

**Product:** OpenCode Agent Teams
**Status:** 0.4.0. The server core is hardened and live-validated on OpenCode 2.4.5, with usage/cost controls, structured results with a completion gate, predicate waits, owner wake-ups, an interactive RPC/TUI panel, optional worktree isolation, and context handoff. True fork remains unavailable in the 2.4.5 server plugin API.

---

## 1. Problem

OpenCode's native subagent tool is a strong one-parent delegation primitive, but it stops short of team coordination:

- Subagents are addressed by session ID, not stable names.
- There is no roster or discovery tool for a tree of agents.
- Siblings cannot message each other.
- There is no shared task board, dependency graph, or ownership record.
- There is no model-facing wait/interrupt control surface.
- There is no shared team policy, roster, or task board.

Users working on multi-module refactors, multi-angle reviews, or long research tasks end up manually orchestrating child sessions, copying context between them, and tracking work outside the agent runtime.

DeepSeek Harness demonstrates a useful shape for solving this: keep the ordinary subagent runtime, then add a durable shared task board and a small control surface. This plugin brings that shape to OpenCode.

---

## 2. Goals

### Primary goals

1. Let a lead session create named teammates with independent context and model selection.
2. Let the lead and teammates coordinate through a durable shared task board.
3. Let teammates message the lead and each other without routing everything through the lead.
4. Provide wait and interrupt controls so the lead can collect results and stop runaway work.
5. Preserve a clear, auditable record of members, tasks, messages, and revisions in durable plugin storage.
6. Stay a coordination layer: no fork of OpenCode, no separate agent runtime.

### Secondary goals

1. Mirror the current DSH Agent Teams model where it is a good fit.
2. Keep the runtime seam testable with a fake implementation.
3. Make the plugin safe by default: enabled but explicitly disableable, capped, permission-checked, single-process.
4. Leave room for a TUI/GUI task panel and fork-context teammates.

### Non-goals (MVP)

- Replacing OpenCode's native `subagent` tool or catalog.
- Worktree isolation, automatic merging, or filesystem locking.
- Multi-process/distributed task-board coordination.
- Exactly-once messaging.
- External agent backends (Claude Code, Codex, ACP).
- A full web application or a separate team service.
- Automatic task ownership release on ordinary inactivity; ownership is released on member removal, confirmed session deletion, or explicit release.

---

## 3. Users and personas

### P1 — Lead agent

A primary OpenCode session working on a task that benefits from parallel roles. It wants to:

- decide whether to split work;
- create named teammates;
- assign and track tasks;
- collect results and resolve conflicts;
- stop a teammate that is going in the wrong direction.

### P2 — Teammate agent

A child session with a clear assignment. It wants to:

- see the task board and its own task;
- claim ready work;
- coordinate with peers when a finding changes their next step;
- report completion without excessive narration.

### P3 — Human operator

A developer using OpenCode. They want to:

- enable or disable the plugin;
- see what each teammate is doing;
- cap cost and concurrency;
- trust that teammates cannot silently exceed permissions;
- inspect why a task or message failed.

---

## 4. User stories and acceptance criteria

### US-1 — Spawn a named teammate

**As** a lead agent, **I want** to create a named teammate with an assignment, **so that** I can delegate a role and address it later.

Acceptance:

- `team_spawn` is lead-only.
- The teammate gets a child session with `parentID = lead session`.
- The name is unique, valid, and not `lead`.
- The agent must have mode `subagent` or `all`.
- The assignment is delivered as the first prompt.
- The roster records name, session ID, agent, model, description, and status.
- Capacity is enforced (`maxMembers`, default 8).

### US-2 — See the team

**As** any team member, **I want** a roster and status summary, **so that** I know who is available and what work exists.

Acceptance:

- `team_list` returns team ID, title, lead, members, status, capacity, task counts, message counts, and write-scope warnings.
- It works from the lead and from a teammate.
- It does not expose full message bodies or task descriptions beyond what is needed.

### US-3 — Message a peer

**As** a teammate, **I want** to send a self-contained message to the lead or another teammate, **so that** I can share a finding without waiting for the lead to relay it.

Acceptance:

- `team_send` accepts `to`, `message`, and optional `delivery`.
- The target can be `lead` or a member name.
- Self-messages are rejected.
- Messages are stored before delivery and marked `delivered` or `failed`.
- A running target receives `steer` or `queue` input; an idle target resumes.
- Message size is capped.

### US-4 — Wait without polling

**As** a lead, **I want** to wait for the next team event, **so that** I do not busy-poll while teammates work.

Acceptance:

- `team_wait` resolves on the next member status change, message, or task mutation, or on timeout.
- It returns a fresh team summary, `timedOut`, and `aborted`.
- It respects the caller's abort signal.
- The default timeout is configurable.
- A single wait may observe a `running` status; call it again for the next event.

### US-5 — Interrupt a teammate

**As** a lead, **I want** to stop a teammate's current turn, **so that** I can correct course without deleting its session.

Acceptance:

- `team_interrupt` is lead-only.
- It calls `session.interrupt` on the target.
- The teammate remains available for follow-ups.
- Queued messages stay parked; an already-admitted inbox item may still run. Use `team_remove({ delete_session: true })` for a hard stop.
- The roster status becomes inactive when the host reports an interruption.

### US-6 — Create and claim shared tasks

**As** any team member, **I want** a shared task board with dependencies, **so that** work can be divided and ordered.

Acceptance:

- Any member can create a task.
- Tasks have `subject`, optional `description`, `blockedBy`, and advisory `writeScopes`.
- A task is claimable only when pending and all blockers are completed.
- Claims set an owner and `in_progress`.
- Completion requires ownership or lead authority and satisfied dependencies.
- Reopening a completed blocker is rejected while a dependent is in progress or completed.
- Deleting a blocker is rejected while live tasks depend on it.
- A completed task cannot be edited to add an incomplete dependency.
- Release/reopen/delete increment the revision; no per-revision history is retained.
- `maxTasks` is enforced (default 256).

### US-7 — Safe compare-and-set updates

**As** a teammate, **I want** stale task updates rejected, **so that** two members cannot silently overwrite each other.

Acceptance:

- Every task update requires `generation` and `revision`.
- A stale revision returns `TASK_STALE_REVISION` with the current revision; a stale generation returns `TASK_GENERATION_MISMATCH`.
- The read-check-write is serialized per team.
- A dependency cycle is rejected.
- A deleted task is a tombstone, not a reusable ID.

### US-8 — Recover after restart

**As** a human operator, **I want** team state to survive a restart, **so that** I can inspect what happened and continue deliberately.

Acceptance:

- Teams, members, tasks, and messages are stored as durable JSON.
- On plugin load, the lead session is verified; a team whose lead is confirmed missing is removed.
- The session-to-team index is rebuilt.
- Confirmed-missing members are marked removed; their in-progress tasks are released and queued mail addressed to them is failed.
- Surviving members are reconciled from session evidence (busy timestamps stay `running`, explicit outcomes apply, no evidence leaves status unchanged); queued mail to surviving members remains visible.
- Work is not auto-resumed.

### US-9 — Control cost and blast radius

**As** a human operator, **I want** caps and permissions, **so that** a team cannot grow without bound.

Acceptance:

- `maxMembers`, `maxTasks`, and `maxMessageBytes` are enforced.
- Spawn uses the `subagent` permission action.
- Coordination actions use a `team` permission action.
- Each teammate runs under the target agent's permission rules plus the session-scoped rules in effect when the child session is created. The plugin adds no grants and passes no per-teammate permissions override.

---

## 5. Functional requirements

| ID | Requirement | Priority |
|---|---|---|
| FR-1 | Team ID is the lead session ID. | Must |
| FR-2 | Teammates are child sessions with `parentID = lead`. | Must |
| FR-3 | Names are unique among the lead's children, valid, and not `lead`. | Must |
| FR-4 | Agent must be `subagent` or `all`. | Must |
| FR-5 | Roster, tasks, and messages are durable. | Must |
| FR-6 | Task updates use revisions and reject stale writes. | Must |
| FR-7 | `blockedBy` is acyclic and must reference live tasks. | Must |
| FR-8 | Messaging stores before delivery and records outcome. | Must |
| FR-9 | Wait is event-driven and timeout-bounded. | Must |
| FR-10 | Interrupt is lead-only and preserves follow-up ability. | Must |
| FR-11 | Caps apply to members, tasks, message bytes, and retained messages. | Must |
| FR-12 | Tools are gated by active team membership; a disabled plugin registers no tools. | Must |
| FR-13 | Write-scope overlaps produce warnings, not locks. | Should |
| FR-14 | Restart hydrates state without auto-resuming. | Should |
| FR-19 | The lead can remove a member; its tasks are released and queued mail is failed. | Must |
| FR-20 | The lead can disband a team while child sessions remain. | Must |
| FR-21 | Message history is bounded; queued messages are never pruned. | Must |
| FR-22 | Retained messages and individual message text are inspectable. | Must |
| FR-23 | Stale events cannot regress member status. | Should |
| FR-24 | Task updates reject a stale team generation. | Must |
| FR-25 | Malformed tool inputs return a structured error, not a raw exception. | Must |
| FR-26 | Per-member usage is visible; an optional cost cap fails/interrupts an over-budget member and refuses new work. | Should |
| FR-27 | A teammate's last reply can be validated against an optional JSON Schema. | Should |
| FR-28 | A teammate can be spawned in an optional isolated Git worktree with explicit cleanup. | Should |
| FR-29 | A spawn can optionally prepend a capped, text-only parent-context excerpt (not a fork). | Could |
| FR-30 | Spawn rejects agents whose permission policy denies the team tools. | Must |
| FR-31 | A lead-facing skill explains when and how to use the team tools; the model loads it on demand. | Should |
| FR-15 | An interactive TUI team panel with member/lifecycle controls and confirmations. | Done (0.3.0) |
| FR-16 | Fork-context teammates. | Later (blocked by API; see ADR 0007) |
| FR-17 | External subagent backends. | Later |
| FR-18 | Multi-process task-board coordination. | Later |

---

## 6. Non-functional requirements

| ID | Requirement |
|---|---|
| NFR-1 | TypeScript strict mode passes. |
| NFR-2 | Unit tests run without network or a live model. |
| NFR-3 | The core coordinator is testable through a `TeamRuntime` fake. |
| NFR-4 | A failed prompt or event must not corrupt the stored roster. |
| NFR-5 | Storage values must be plain JSON and forward-normalizable. |
| NFR-6 | A tool error must be model-visible and must not crash the plugin. |
| NFR-7 | Permission rejection must propagate as a tool failure, not be swallowed. |
| NFR-8 | The plugin must load without a model call and register its tools. |
| NFR-9 | No secrets, prompts, or file contents are logged by the plugin. |
| NFR-10 | The single-process and shared-checkout limits are documented in the README and tool output. |

---

## 7. Success metrics

For the MVP:

- A lead can spawn 2–3 teammates and see them in `team_list`.
- A teammate can claim and complete a task, and the summary reflects it.
- A teammate can message the lead and the lead can `team_wait` for it.
- A stale task update is rejected with the current revision.
- The plugin loads and `team_list` works in a clean OpenCode project.
- `bun run check` is green.
- Removing a member releases its tasks; disband clears shared state.
- Queued messages survive retention and can be inspected.

Later:

- Live multi-agent task-board test with 3 teammates.
- Live restart-recovery test with queued messages.
- TUI panel usable for a full task cycle.
- No P1 data-loss bugs in a 1-hour team run.

---

## 8. Scope

### MVP (0.2.0)

- 12 tools.
- Roster, task board, messaging, message inspection, wait, interrupt, removal, disband.
- Durable storage, bounded retention, restart reconciliation.
- Caps, permissions, config, event ordering.
- Unit, tool-layer, adapter, and live `spawn/list/wait` validation.

### 0.3.0

- 13 tools, including `team_result`.
- Per-member cost/token visibility, optional `maxMemberCostUsd` guard, structured JSON results.
- Read-only `team.state` RPC and **Agent Teams** TUI panel.
- Optional per-teammate Git worktree isolation and cleanup.
- Opt-in, capped, text-only parent-context handoff (not a fork).
- Spawn-time agent policy validation.

### Beta

- Live structured-result and cost-guard validation.
- Interactive TUI visual QA.
- Better error diagnostics and event logging.
- Fork-context teammate support when the API allows it.

### Later

- External backends.
- Multi-process coordination.
- Team-level budgets.
- Worktree diff review/merge.
- Team templates/presets.

---

## 9. Open questions

1. Should `team_spawn` support a `fork` mode in the MVP, or is fresh context sufficient?
2. Should tools be hidden when the plugin is disabled, or is returning no tool registration sufficient? (Current: disabled means no team tools are registered.)
3. Should messages be delivered as `synthetic` messages instead of user prompts? (Current: user prompt with sender framing.)
4. Should task changes notify waiters, or only messages/status changes? (Current: notifier fires on task changes too, unlike DSH.)
5. How should the plugin expose a team-level cost/token budget? Per-member caps are implemented; a team-wide cap and pre-turn admission check remain open.
