# Roadmap and risks

**Status:** MVP server-side core; hardening and UI ahead.

---

## 1. Roadmap

| Milestone | Scope | Exit criteria |
|---|---|---|
| **M0 — Scaffold** | Package, types, store, task board, coordinator, tools, tests, docs. | `bun run check` green; live `team_list` and spawn/wait pass. |
| **M1 — MVP hardening** | Live two-teammate messaging, task board, restart hydration, failure paths. | All Phase 1 tests pass; no known P1 data-loss bug. |
| **M2 — Observability** | TUI panel, diagnostics, per-member usage/cost, event log. | A human can inspect and intervene in a live team. |
| **M3 — Advanced semantics** | Fork teammates, structured output, budget guard, worktree isolation. | Fork/structured-output tests pass; budget stops at cap. |
| **M4 — Ecosystem** | External backends, multi-process CAS, team templates. | At least one external backend is supported and documented. |

---

## 2. Risks

| Risk | Likelihood | Impact | Mitigation |
|---|---|---|---|
| **Native subagent catalog separation** — plugin-created children are not in OpenCode’s built-in `subagent` catalog. | High | Medium | Keep an explicit roster; rely on `parentID` auto-reports, not native continuation. Document the difference. |
| **Messaging is emulated** — `session.prompt` is a user-role message, not a native agent message. | Certain | Medium | Store-before-deliver, message IDs, sender framing, at-least-once semantics, dedupe on retry. |
| **No exactly-once delivery** — a crash after inbox acceptance but before marking delivered can duplicate on retry. | Medium | Medium | Persist `queued`/`delivered`; use stable message IDs and idempotent prompt IDs where supported. Document. |
| **Tool gating is location-wide** — tools are registered for the location, not per session. | Certain | Medium | Gate every execute by team membership/mode; deny spawn/interrupt for non-leads; optional config disable. |
| **Single-process CAS** — two OpenCode servers on one project can race. | Low–Medium | High | Document single-process; future lease/journal. Detect plugin instance count if possible. |
| **Auto-report noise** — every child finish wakes the lead, possibly with partial output. | High | Low–Medium | Teammate prompt asks for concise final reports; consider suppressing auto-report by using root sessions in a later mode. |
| **Status lag** — `team_list` can show `running` just before an idle event is processed. | Medium | Low | Treat status as a cache; `team_wait` and auto-report are the authoritative completion signals. |
| **Depth policy mismatch** — `subagent_depth` may not govern plugin-created sessions. | Medium | Medium | Enforce `maxMembers`; document that plugin teams are flat at the lead level. Test nested spawn attempts. |
| **Assignment/message prompt failure** — child exists but never receives work. | Low | Medium | Mark `failed`, keep session ID, return error; add a retry/diagnostic tool in M2. |
| **Storage drift** — schema changes across plugin versions. | Medium | Medium | `schemaVersion`, `normalizeTeam`, forward-compatible optional fields, migration tests. |
| **API instability** — OpenCode V2 plugin APIs can change. | High | High | Pin the tested version; keep the runtime seam narrow; re-run the validation matrix on upgrade. |
| **Cost explosion** — each teammate is a full session. | Medium | High | `maxMembers` default 8; per-member budget in M3; docs recommend 2–3 to start. |
| **Shared checkout collisions** — `writeScopes` is advisory. | High | High | Disjoint scopes, lead review, tests, optional worktrees in M3. |
| **Permission escalation** — a teammate may inherit broad rules. | Low | High | Child inherits parent permissions; no extra grants; spawn uses `subagent` permission; document. |
| **Plugin load failure on stale TS** — local plugin loads `src/index.ts`; a syntax error breaks setup. | Medium | Medium | Typecheck + smoke in CI; test against a packaged tarball before publish. |

---

## 3. Open questions

1. **Fork mode:** should the first release after MVP support `team_spawn({mode:"fork"})`? It improves continuity but complicates parent/roster semantics.
2. **Tool hiding:** can OpenCode dynamically hide tools per session/agent? If so, team tools could disappear when team mode is off instead of returning errors.
3. **Message channel:** should messages use `session.synthetic` instead of user prompts? A synthetic message may pollute the transcript less, but may not start a turn the same way.
4. **Task-change wakeups:** DSH does not wake agents on task changes; our notifier currently does. Should `team_wait` ignore task-only changes?
5. **Team deletion:** no `team_delete` tool yet. Should the lead be able to remove a team and its storage? The child sessions would remain.
6. **Member removal:** no `team_remove` tool yet. How should a removed member’s queued messages and tasks be handled?
7. **Budget:** read per-session usage from `ctx.session.get`/stats; enforce a hard cap by interrupting or refusing prompts.
8. **Packaging:** publish as an npm package, a Git URL, or a local directory? The package currently exports TypeScript source, which OpenCode loads.

---

## 4. Decision log

| Date | Decision | Rationale |
|---|---|---|
| 2026-12-08 | Build a plugin, not an MCP server. | Only a plugin can create child sessions and subscribe to in-process events without a second process/auth. |
| 2026-12-08 | Team ID = lead session ID. | Mirrors DSH’s current Team model and avoids a separate team service. |
| 2026-12-08 | Current DSH Team shape (task board + subagents), not historical roster/mailbox. | Matches the current official design and is simpler. |
| 2026-12-08 | Store-before-deliver messaging. | Durable audit and recoverable failures; at-least-once is acceptable. |
| 2026-12-08 | In-process mutex + revision CAS. | Sufficient for one OpenCode server; simple and testable. |
| 2026-12-08 | Keep `TeamRuntime` narrow. | Unit tests without a model; isolates OpenCode API churn. |
| 2026-12-08 | Fresh children only for MVP. | Fork wiring is additional complexity; fresh covers the main use case. |

---

## 5. Release gates

### MVP gate

- [x] Typecheck.
- [x] 30 unit/registration tests.
- [x] Live `team_list`.
- [x] Live spawn/wait/auto-report.
- [ ] Live peer message.
- [ ] Live task board.
- [ ] Restart hydration.
- [ ] README + docs complete.

### Beta gate

- [ ] All MVP gate items.
- [ ] TUI panel or equivalent observability.
- [ ] Failure-path tests.
- [ ] Budget/cost visibility.
- [ ] At least one external user trial.

### 1.0 gate

- [ ] Stable storage schema and migration policy.
- [ ] No known P1 data-loss bugs.
- [ ] Multi-process behavior documented or guarded.
- [ ] Published package with a compatibility matrix.
