# Improvement research: what best-in-class multi-agent teams do, and what to adopt next

> **Historical snapshot (2026-12-09, baseline 0.3.0).** Several defaults and proposals below have since shipped or been superseded (predicate waits, wake-on-task-ready, structured-result gate, capacity/wait semantics). Read it as research history, not current-state guidance; shipped behavior is documented in docs/03, docs/05, and docs/11.

**Date:** 2026-12-09
**Baseline:** `opencode-agent-teams` 0.3.0 on OpenCode 2.4.5 (`@opencode/plugin@2.4.5`)
**Method:** current upstream DSH design, Claude Code Agent Teams, Anthropic multi-agent guidance, multi-agent failure/evaluation research, current OpenCode docs/protocol, and re-inspection of the pinned 2.4.5 plugin types in `node_modules`.

This is a research/roadmap document, not a commitment. Items marked **spike** need a small live verification before they are designed around.

---

## 1. What the reference systems do today

### 1.1 DSH (current upstream, evolved since the 0.3.0 research snapshot)

Source: `deepseek-harness` `docs/subsystems/agent-team.md` and package READMEs.

- **Team mode is explicit opt-in per root session, default off.** A saved `team/mode` selection gates the team task tools and policy prompt for the whole tree; turning it off hides the tools for subsequent steps while retaining tasks and subagents. New sessions (including forks) default to off unless `defaultEnabled` is set.
- **Fork teammates exist.** `subagent` starts fresh; `subagent_fork` inherits completed turns. Teammates are standard subagents addressable by name, assignable at **any depth** through subagent discovery — there is no separate roster authority.
- **Waiting is inbox-only, deliberately.** `wait_agent` waits for the caller's next-step inbox input. Task commits do **not** end waits, deliver messages, or start idle agents. Agents explicitly send a message when another agent must act. Our plugin's `team_wait` is any-event (status, usage, task, message) — the opposite choice, and the source of noisy lead wakeups.
- **Tool results are compact by contract.** Every team tool declares its complete result schema and renders compact JSON (no indentation) so no result wastes tokens. Success returns the committed task revision rather than a whole board view.
- **No automatic ownership release — deliberate.** Inactivity, interruption, process exit, and failed work do not release a task owner; only the owner or the lead releases/reassigns. DSH documents no `leaseUntil`/`heartbeatAt`/`attempt` fields. Any lease design here should surface *staleness* to the lead rather than silently stealing work.
- Still single-process, shared checkout, advisory `writeScopes` (warnings never block), one process, historical mailbox records never delivered.

### 1.2 Claude Code Agent Teams (experimental)

Source: Claude Code docs, "Orchestrate teams of Claude Code sessions".

- **Opt-in, off by default**, with an explicit warning that teams add coordination overhead and use "significantly more tokens"; recommended only when parallel exploration adds real value (research/review, competing-hypothesis debugging, disjoint modules). Sequential or same-file work should stay single-session/subagents.
- **Sizing guidance:** start with 3–5 teammates; aim for 5–6 tasks per teammate (smaller tasks drown in overhead, larger tasks go too long unchecked). Three focused teammates often outperform five scattered ones.
- **Self-claiming:** teammates pick up the next unassigned, unblocked task themselves; dependencies auto-unblock on completion (file-locked claiming).
- **Quality gates as hooks:** `TeammateIdle`, `TaskCreated`, `TaskCompleted` hooks can exit with code 2 to send feedback and keep the agent working — a completion gate, not just a status.
- **Plan approval:** in plan mode a teammate plans read-only, sends a plan-approval request, and only implements after approval.
- **Shutdown handshake:** the lead sends a shutdown request; the teammate approves (graceful exit) or rejects with an explanation.
- **Delegate mode:** lead restricted to coordination tools so it doesn't grab tasks itself.
- Known limits mirror ours: task status lag (teammates forget to complete tasks), one team per session, lead fixed for life, no nested teams.

### 1.3 Anthropic multi-agent guidance

Sources: "How we built our multi-agent research system"; "When to use multi-agent systems (and when not to)" (2026); "Multi-agent coordination patterns".

- **Economics first:** multi-agent systems use ~15× the tokens of chat (agents ~4×); token usage alone explained 80% of performance variance. Use teams only where the task value justifies it and work is heavy-parallelizable. Coding has fewer truly parallel parts than research.
- **Teach the lead to delegate:** each subagent needs an objective, output format, tool/source guidance, and clear boundaries. Vague briefs cause duplicated work and gaps. This maps directly to our `team_spawn` prompt quality and the bundled skill.
- **Scale effort to complexity in the prompt:** simple fact-finding = 1 agent; comparisons = 2–4; complex research = more, with divided responsibilities. Agents otherwise over-invest in simple queries.
- **Context-centric decomposition:** split work by context boundaries, not by SDLC phase. One agent should own a feature *and its tests*; splitting planner/implementer/tester/reviewer across agents creates a "telephone game" that can spend more tokens coordinating than executing.
- **Verification subagent pattern:** a dedicated blackbox verifier with concrete criteria works because it needs minimal context. Guard against the "early victory problem" (verifier runs one test, declares success) with explicit comprehensive criteria; cap verifier↔generator iterations with a fallback.

### 1.4 Failure research (MAST, NeurIPS 2025)

"Why Do Multi-Agent LLM Systems Fail?" — 14 failure modes across system design, inter-agent misalignment, and task verification. The most frequent system-design failures include step repetition (15.7%), reasoning/action mismatch (13.2%), and **not recognizing task completion (12.4%)**. Interventions on the same model: better agent role specifications improved success by +9.4%; adding a high-level objective verification step improved it by +15.6%. Process-level evaluation (GEMMAS) likewise shows systems with equal accuracy can differ massively in redundant communication paths — outcome-only metrics hide coordination waste.

### 1.5 OpenCode upstream primitives relevant to this plugin

Verified against the pinned `@opencode/plugin@2.4.5` types (`node_modules/@opencode/plugin/dist/promise/`):

| Primitive | In 2.4.5 plugin `SessionDomain`? | Notes |
|---|---|---|
| `session.synthetic` | ✅ yes (`session.d.ts:215`) | Input `{sessionID, id?, text, description?, metadata?, delivery?, resume?}`. Model reads it as user input the user didn't type. Directly answers roadmap open question 3 in `docs/07`. |
| `session.wait` (experimental) | ✅ yes, returns `void` | No timeout, no outcome/text in 2.4.5. Newer upstream core work (post-2.4.5) adds `session.spawn` with a `notify` flag (suppress parent auto-report) and a `wait` returning `{outcome, text}` — **plugin-domain exposure unconfirmed; spike on upgrade.** |
| `session.create({permissions})` / `session.update({permissions})` | ✅ yes (client types) | Per-session permission rules at spawn and mutable later. Currently unused (`runtime.ts` passes none). The lever for host-enforced teammate roles and dynamic plan-mode unlocking. |
| `ctx.vcs` (`get/base/status/branch.list/diff`) | ✅ yes | Read-only repo intelligence. Currently only `worktree.create/remove` are used. |
| `session.fork` | ❌ client/HTTP only (`SessionForkInput {sessionID, before?}`) | Still not in the plugin domain in 2.4.5 — ADR 0007 remains correct for the plugin layer. |
| `experimental.idle` hook | ✅ yes | Runs before a session goes idle with a list of still-running background work (incl. subagent children). Possible completion-gate/compression hook; experimental. |

---

## 2. Gap analysis against this codebase

| # | Gap (evidence) | Why it matters (research) |
|---|---|---|
| G1 | **Every mutation returns the full team summary** (`tools.ts:436-440, 637, 699`; `service.ts:2114-2154`). Lead context grows O(team) per op. | DSH returns compact committed revisions; token economics dominate (Anthropic). |
| G2 | **`team_wait` is any-event** and also fires on usage updates (`service.ts:642-682, 1908-1944`). Lead must loop wait→list→wait at model level. | DSH deliberately made waits inbox-only; MAST: not-recognizing-completion 12.4%. A predicate wait inside one tool call removes whole model turns. |
| G3 | **Task readiness never wakes the owner** (`prompts.ts:12-14`); lead must remember `team_send`. Unowned ready tasks are invisible until someone looks. | Claude teams auto-unblock and self-claim; stuck-task/task-lag is their top known limitation. |
| G4 | **No host-enforced teammate roles.** All-or-nothing tool policy (`agent-policy.ts:82-105`) forces `general` for everyone; spawn passes no session permissions (`runtime.ts:204-216`); read-only reviewer/researcher roles are prompt-only. | Claude plan-approval and role specialization; verifier pattern needs blackbox least-privilege. `explore` rejection is a symptom. |
| G5 | **Completion is honor-system.** `complete` never checks `result_schema` validity; verification is a separate manual `team_result` read. | Claude `TaskCompleted` exit-2 gates; MAST verification failures ~23% combined; +15.6% from objective verification. |
| G6 | **Duplicate completion channel.** Native auto-report wakes the lead *and* the prompt tells teammates to `team_send` their result (`prompts.ts:70`). | Wasted lead turns/tokens every completion; upstream `spawn({notify})` exists precisely to fix this. |
| G7 | **Whole-blob storage churn.** Every get normalizes and every put clones+rewrites the entire team record (`store.ts:371-398`), including per-usage-event writes under the team lock. | Caps bound it, but cost grows with history; status/usage-only writes shouldn't rewrite tasks/messages. |
| G8 | **No staleness signal for owned tasks.** `TeamTask` has no lease/heartbeat/attempt fields (`types.ts:98-111`); a dead-but-not-removed owner blocks dependents silently. | Claude's task-lag limitation; DSH's deliberate no-auto-release argues for lead-visible staleness, not silent stealing. |
| G9 | **No effort-scaling or decomposition guidance** beyond "smallest team" in the skill. | Anthropic: effort-scaling rules and context-centric decomposition are the two highest-leverage prompt interventions. |
| G10 | **No evaluation harness.** Live tests are trivial ("reply ok"); nothing measures tokens/time/tool-calls/outcome vs. native subagents. | Anthropic: start with ~20 real-pattern evals immediately; effects are large. GEMMAS: measure process waste, not just outcomes. |
| G11 | **Worktree state is opaque.** `team_list` shows path only; lead can't see dirty/ahead/diffstat without leaving the tool surface. | `ctx.vcs` read APIs exist and are unused; Claude/DSH both leave merge to the lead — visibility is the safe upgrade. |
| G12 | **Peer messages are user-role prompts** with text framing (`service.ts:588`). Attribution/titles are convention, not protocol. | `session.synthetic` (with `description` + metadata) is available in 2.4.5 and unspiked. |

---

## 3. Prioritized roadmap

### P0 — next minor release: efficiency + guidance (low risk, high value)

1. **Slim mutation results (G1).** Task/message/spawn mutations return the changed entity + brief counts (members/tasks/messages) instead of the full summary; `team_list` stays the full view. Add a `team` summary only on request. *Acceptance:* per-op result size is O(change), verified by a size assertion in tool tests on a seeded large team.
2. **Predicate wait inside one tool call (G2).** Extend `team_wait` with `until` / target member / task conditions, evaluated by looping on the notifier inside the service until the predicate holds or the deadline passes. Keep `any` as the legacy default for compatibility. *Acceptance:* a single `team_wait({until:"member_idle", to:"x"})` returns only when x is idle/failed/removed; no model-level wait loop needed.
3. **Wake the assigned owner on unblock (G3, opt-in).** When a completion makes a task claimable *and* it has an owner (assign/reassign sets owner), deliver a store-before-deliver system message after releasing the lock. Config: `wakeOnTaskReady` (default off to respect DSH semantics; recommend on for the assigned-owner case once spiked). Unowned ready tasks only surface via wait/list.
4. **Effort-scaling + decomposition guidance (G9).** Encode in the skill and spawn descriptions: 1 teammate for simple lookups (or native subagent), 2–3 default, >5 only for independent slices; split by context boundary (feature+its tests together), never plan/impl/test of the same feature across agents; task sizing = one clear deliverable. Spike-free prompt/doc change.
5. **Completion gate for structured results (G5).** If a member has a `result_schema`, `complete` first validates the member's last reply; invalid → typed error with Ajv paths, task stays `in_progress` (the `TaskCompleted` exit-2 pattern). Plus a verifier-teammate recipe in the skill (blackbox criteria, "run the full suite", negative tests, max-iteration fallback).
6. **Build the eval harness before bigger features (G10).** `scripts/eval.ts`: ~12–20 small real-pattern tasks (independent research synthesis; disjoint two-module implementation; competing-hypothesis debugging; dependent chain), run native-vs-team arms on a fixed model, record wall time, input/output tokens (from usage events), tool-call count, wait cycles, and a 0–1 rubric score (single LLM judge or human). This becomes the regression gate for P0–P2.

### P1 — roles, channels, and storage (needs spikes)

7. **Host-enforced role presets via session permissions (G4) — spike first.** Verify live whether `session.create({permissions})` rules compose with/override the agent ruleset as `agent-policy.ts` assumes. Then: `role: "researcher" | "reviewer" | "implementer"` presets that deny `team_spawn/remove/disband/interrupt` (and for researcher/reviewer, edit/write) at the host, relaxing `missingTeamTools` to a per-role required set. `session.update({permissions})` later enables plan-approval: spawn reviewer read-only, unlock edits after lead approval. This also solves the `explore` rejection for recon teammates if session rules can grant the team-tool subset.
8. **Synthetic peer messages (G12) — spike first.** Live-check `ctx.session.synthetic` vs `prompt` for steer/queue, idle/cold resume, transcript appearance, and idempotent retry with stable `id`. If equivalent, switch delivery to synthetic with `description: "From teammate <name>"` + metadata; keep store-before-deliver and `team_message_list` as the audit trail.
9. **Single completion channel (G6).** On OpenCode versions whose plugin domain exposes spawn-with-notify, create teammates with `notify: false` and make `team_send` to the lead the only completion signal (or vice versa via config). Feature-detect; stay on `create({parentID})` for 2.4.5.
10. **Split storage keys (G7).** `team/<id>/meta`, `/tasks`, `/messages` (schema v2 + migration via existing `normalizeTeam` tolerance), and stop rewriting tasks/messages on usage/status-only events (debounce usage writes; don't notify predicate waits on usage). Keep the single-process mutex/CAS model unchanged.
11. **Staleness visibility, not auto-steal (G8).** Add `claimedAt`/`lastActivityAt`/`attempt` to tasks, refreshed from member status/usage events; surface `stale` warnings (owner inactive beyond a threshold) in `team_list`/TUI. Release/reassign stays lead/owner-initiated, per DSH's authority argument. Optional later: lead-only "release expired" bulk action.
12. **Worktree visibility via `ctx.vcs` (G11).** Bounded `status`/`diffstat` (file count + insertions/deletions, capped bytes) per recorded worktree in `team_list` warnings; never auto-commit/merge. Helps the lead do the review/merge Claude and DSH both leave to humans.

### P2 — follow upstream / only with demand

13. **True fork teammates** when/if the plugin domain exposes `fork` (revisit ADR 0007 with a new ADR; DSH `subagent_fork` parity). Until then `seed_context` stays.
14. **Per-session team mode toggle** (DSH/Claude opt-in pattern): lead tool to enable/disable team tools for the tree without disbanding. Lower priority here because spawn is already explicit; value is catalog cleanliness, which tool-hiding limitations cap anyway.
15. **Graceful shutdown handshake** (Claude pattern: request → approve/reject with reason → cleanup). Only if `team_remove`'s hard interrupt proves too blunt in evals.
16. **Team-wide budget + admission control:** aggregate cap across members; refuse spawns/sends when the team budget is exhausted (extends the per-member guard in `docs/11`).
17. **Upstream watch:** experimental `idle` hook for completion gating, `wait` returning `{outcome, text}` (cheaper `team_result` than full-context scans), and `subagent_depth` interaction — re-check on each OpenCode upgrade per `docs/09`.

**Explicitly not recommended:** auto-merge of worktrees, nested teams/teammate-spawned teammates, team-lead transfer, cross-team messaging, broadcast-to-all — every reference system either forbids these or documents them as failure-prone. Multi-process CAS/external backends remain the existing M4 scope (`docs/07`).

---

## 4. Suggested sequencing

| Release theme | Scope | Gate |
|---|---|---|
| 0.4 "lean coordination" | P0 items 1–5 + eval harness (6) | Eval shows team arm ≤ agreed token/time overhead vs. 0.3.0 on the same tasks; lead wait-cycles ↓ |
| 0.5 "roles & channels" | Spikes 7–8 → items 7–9, storage split (10) | Live spike results recorded; schema v2 migration tests pass |
| 0.6 "upstream adoption" | Fork/notify/wait-outcome when the plugin domain exposes them; staleness (11), worktree visibility (12) | Compatibility matrix in `docs/09` updated per OpenCode version |

## 5. Open questions to resolve during spikes

1. Do session-level `permissions` at create/update override or merely intersect agent rules? (Determines item 7 entirely.)
2. Does `session.synthetic` resume cold sessions and honor `steer` identically to `prompt`? Any UI/transcript differences?
3. On which OpenCode version (if any) does the *plugin* domain gain `spawn({notify})` / `fork` / richer `wait`? (Core has them post-2.4.5; plugin exposure is the constraint.)
4. Default for `wakeOnTaskReady`: DSH says task changes must never wake agents; Claude auto-unblocks. Our assigned-owner-only middle ground needs eval evidence.
5. Should invalid structured results block `complete`, or only warn? (Blocking matches Claude's gate; warning is safer for free-form teammates — gate only applies when a schema was declared, so blocking is defensible.)

## References

- DSH agent-team subsystem: https://github.com/deepseek-ai/deepseek-harness/blob/master/docs/subsystems/agent-team.md
- Claude Code agent teams: https://code.claude.com/docs/en/agent-teams
- Anthropic, multi-agent research system: https://www.anthropic.com/research/multi-agent-research-system
- Anthropic, when to use multi-agent systems: https://claude.com/resources/articles/building-multi-agent-systems-when-and-how-to-use-them
- Cemri et al., "Why Do Multi-Agent LLM Systems Fail?" (MAST): https://arxiv.org/abs/2503.13657
- GEMMAS process evaluation: https://doi.org/10.18653/v1/2025.emnlp-industry.106 (EMNLP-Industry 2025)
- OpenCode tools/subagent and API (fork, synthetic, experimental wait): https://opencode.ai/docs/tools , https://opencode.ai/docs/api
- In-repo: `docs/01-research.md`, `docs/07-roadmap-and-risks.md`, `docs/adr/0007-fork-via-context-handoff.md`
