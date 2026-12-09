# Roadmap and risks

**Status:** M1–M3 complete in 0.3.0 (observability, usage/cost, structured results, worktree isolation, context handoff); 0.4.0 adds lean coordination (brief mutation results, predicate waits, owner wake-ups, completion gate, eval harness — see `docs/13`). M4 ecosystem work remains future scope.

---

## 1. Roadmap

| Milestone | Scope | Exit criteria |
|---|---|---|
| **M0 — Scaffold** | Package, types, store, task board, coordinator, tools, tests, docs. | `bun run check` green; live `team_list` and spawn/wait pass. |
| **M1 — MVP hardening** | Lifecycle controls, bounded retention, restart reconciliation, event ordering, reconnect, failure paths. | 118 automated tests pass; no known P1 data-loss bug. |
| **M2 — Observability** | Compact state/control RPC, interactive TUI panel, diagnostics, per-member usage/cost. | A human can inspect and control a live team from the TUI; 0.3.0 ships the Agent Teams panel. |
| **M3 — Advanced semantics** | Structured output, budget guard, worktree isolation, context handoff. | Structured results and budget tests pass; worktrees created/removed live. True fork remains blocked by the 2.4.5 plugin API (ADR 0007). |
| **M4 — Ecosystem** | External backends, multi-process CAS, team templates. | At least one external backend is supported and documented. |

---

## 2. Risks

| Risk | Likelihood | Impact | Mitigation |
|---|---|---|---|
| **Native subagent catalog separation** — plugin-created children are not known to appear in OpenCode's built-in `subagent` catalog. | High | Medium | Keep an explicit roster; rely on `parentID` auto-reports, not native continuation. Document the difference. |
| **Messaging is emulated** — `session.prompt` is a user-role message, not a native agent message. | Certain | Medium | Store-before-deliver, message IDs, sender framing, acceptance-based delivery, `team_message_list` recovery. |
| **Crash leaves queued mail** — a crash after storage but before delivery leaves a `queued` message. | Medium | Medium | Persist `queued`/`delivered`/`failed`; never prune queued messages; stable prompt IDs make retries idempotent; expose `team_message_list`; do not auto-replay. |
| **Tool gating is location-wide** — tools are registered for the location, not per session. | Certain | Medium | Gate every execute by active team membership; deny spawn/interrupt/remove/disband for non-leads; optional config disable. |
| **Destructive actions allowed by default** — the base agent policy allows every action. | Certain | High | Coarse resources; document explicit `ask`/`deny` rules for `remove`, `disband`, and `task:delete`; optional child-session deletion requires the flag. |
| **Single-record storage size** — one team blob can combine retained messages and task text. | Medium | Medium | `maxMessages`/`maxTasks` caps; lower them for large teams; a future version can split messages/tasks into separate keys. |
| **Tombstone growth** — removed members and deleted tasks are kept for auditability. | Medium | Low | Active caps exclude tombstones; future versions can add bounded tombstone retention or archival. |
| **Single-process CAS** — two OpenCode servers on one project can race. | Low–Medium | High | Document single-process; future lease/journal. Detect plugin instance count if possible. |
| **Auto-report noise** — every child finish wakes the lead, possibly with partial output. | High | Low–Medium | Teammate prompt asks for concise final reports; consider suppressing auto-report by using root sessions in a later mode. |
| **Status lag** — `team_list` can show `running` until an idle event is delivered. | Medium | Low | Treat status as a cache; `team_wait` and auto-report are the authoritative completion signals. Durable sequences prevent regressions. |
| **Depth policy mismatch** — `subagent_depth` may not govern plugin-created sessions. | Medium | Medium | Enforce `maxMembers`; document that plugin teams are flat at the lead level. Test nested spawn attempts. |
| **Assignment/message prompt failure** — child exists but never receives work. | Low | Medium | Mark `failed`, keep session ID, return an error; `team_interrupt`/`team_remove` and message inspection support recovery. |
| **Storage drift** — schema changes across plugin versions. | Medium | Medium | `schemaVersion`, `normalizeTeam`, optional fields, migration tests. |
| **API instability** — OpenCode V2 plugin APIs can change. | High | High | Pin the tested version; keep the runtime seam narrow; re-run the validation matrix on upgrade. |
| **Cost explosion** — each teammate is a full session. | Medium | High | `maxMembers` default 8; optional `maxMemberCostUsd` guard fails and interrupts an over-budget member and refuses new sends; docs recommend 2–3 to start. |
| **Shared checkout collisions** — `writeScopes` is advisory. | High | High | Disjoint scopes, lead review, tests, optional per-teammate worktrees. |
| **Retention loses old history** — delivered/failed messages are pruned. | Certain | Low | Configurable `maxMessages`; queued messages are never pruned; document that external audit needs an export. |
| **Removed names stay reserved** — a team cannot recycle a removed member's name. | Certain | Low | Keeps historical task owners unambiguous; default names search beyond the roster. |
| **Permission escalation** — a teammate may run under broad agent or session rules. | Low | High | No extra grants and no per-teammate permission override; spawn uses `subagent` permission; document the two-layer permission model and recommend explicit `ask`/`deny` rules. |
| **Plugin load failure on stale TS** — local plugin loads `src/index.ts`; a syntax error breaks setup. | Medium | Medium | Typecheck + smoke in CI; test against a packaged tarball before publish. |

---

## 3. Open questions

1. **Fork mode:** a true fork still needs a server-plugin `fork` API. 0.3.0 uses the text-only `seed_context` handoff; revisit when the API exists (ADR 0007).
2. **Tool hiding:** can OpenCode dynamically hide tools per session/agent? If so, team tools could disappear for non-members instead of returning `NOT_A_TEAM_MEMBER`. A disabled plugin already registers no tools.
3. **Message channel:** should messages use `session.synthetic` instead of user prompts? A synthetic message may pollute the transcript less, but may not start a turn the same way.
4. **Task-change wakeups:** DSH does not wake agents on task changes; our notifier currently does. Should `team_wait` ignore task-only changes?
5. **Team-level budget:** per-member caps are implemented; a team-wide cap and pre-turn admission check remain open.
6. **Packaging:** publish as an npm package, a Git URL, or a local directory? The package exports TypeScript source and remains `private: true`.
7. **TUI/RPC:** resolved by ADR 0008; a GUI can reuse `TeamRpc`.

---

## 4. Decision log

| Date | Decision | Rationale |
|---|---|---|
| 2026-12-08 | Build a plugin, not an MCP server. | Only a plugin can create child sessions and subscribe to in-process events without a second process/auth. |
| 2026-12-08 | Team ID = lead session ID. | Mirrors DSH’s current Team model and avoids a separate team service. |
| 2026-12-08 | Current DSH Team shape (task board + subagents), not historical roster/mailbox. | Matches the current official design and is simpler. |
| 2026-12-08 | Store-before-deliver messaging. | Durable audit and recoverable failures; acceptance-based delivery is acceptable. |
| 2026-12-08 | In-process mutex + generation/revision CAS. | Sufficient for one OpenCode server; simple and testable. |
| 2026-12-08 | Keep `TeamRuntime` narrow. | Unit tests without a model; isolates OpenCode API churn. |
| 2026-12-08 | Fresh children only for MVP. | Fork wiring is additional complexity; fresh covers the main use case. |
| 2026-12-08 | Removal writes a tombstone; disband deletes the team record. | Keeps historical owners referable while giving the lead a clean teardown. |
| 2026-12-08 | Removed names stay reserved. | Avoids ambiguity in historical task owners and messages. |
| 2026-12-08 | Bound message history; never prune queued mail. | Prevents unbounded storage while keeping recoverable work visible. |
| 2026-12-08 | Do not auto-replay queued messages on restart. | Preserves the no-auto-resume rule; the lead inspects and resends. |
| 2026-12-08 | Only confirmed not-found errors remove sessions during hydration. | A transient API failure must not wipe the roster. |
| 2026-12-08 | Use durable event sequences for status. | Late events cannot regress `running`/`removed` state. |

---

## 5. Release gates

### MVP gate

- [x] Typecheck.
- [x] 118 automated tests across 10 files at the 0.2.0 gate; 185 across 14 files at 0.3.0.
- [x] Tool-layer and runtime-adapter tests.
- [x] Live `team_list`.
- [x] Live spawn/wait/auto-report.
- [x] Restart reconciliation unit tests.
- [x] Failure-path tests (assignment, message, creation, hydration, removal).
- [x] Message inspection/recovery tooling.
- [x] README + docs updated for 0.2.0.
- [x] Live peer message.
- [x] Live task board.
- [x] Live restart with real sessions.

### Beta gate

- [x] All MVP gate items.
- [x] TUI panel (interactive controls; command, roster, message, interrupt, remove, and disband live-verified; long-roster scrolling manual) or equivalent live observability.
- [x] Budget/cost visibility and optional per-member cap (cost guard live check blocked by a zero-cost provider; automated coverage).
- [ ] At least one external user trial.

### 1.0 gate

- [x] Stable storage schema (`schemaVersion: 1`) and normalization of optional fields.
- [x] No known P1 data-loss bugs.
- [x] Multi-process limitations documented.
- [ ] Published package with a compatibility matrix.
