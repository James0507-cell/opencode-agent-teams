# Testing and validation

**Last run:** 2026-12-09
**Verified against:** `main` after PR #39 (`fix/issues-34-37-bugs`) and PR #40 (`fix/issues-27-30-residuals`), plus the #31–#38 follow-up — re-verify claims below against current `src/` before citing them; this file previously presented three already-fixed findings as live (#38).
**Environment:** OpenCode 2.4.5, `@opencode/plugin` 2.4.5, Bun 1.4.5, Linux x86_64.

---

## 1. Strategy

The plugin has four test layers:

1. **Unit tests** — pure domain logic, storage, retention, and synchronization; no OpenCode, network, or model.
2. **Coordinator tests** — the real `TeamService` with a fake runtime and in-memory store.
3. **Tool-layer and adapter tests** — the real tool handlers with permission stubs; the OpenCode adapter against a stub plugin context.
4. **Live integration** — a real OpenCode server loads the plugin, a model calls the tools, and child sessions run.

The `TeamRuntime` seam is the key testability decision: the coordinator is exercised with a fake runtime, so spawn/message/task tests do not need a model.

---

## 2. Automated tests

### 2.1 Commands

```sh
bun install
bun run typecheck
bun test
bun run test:coverage   # report only
bun run coverage        # coverage gate: fails below the recorded src/ baseline (#33)
bun run smoke
bun run e2e             # real-server boot test (Phase A; --strict in CI, --live for Phase B)
bun run check           # typecheck + tests + coverage gate + smoke
```

### 2.2 Current result

```text
$ tsc --noEmit        # clean
$ bun test            # all pass (counts drift between runs — run the suite)
$ bun run scripts/smoke.ts
plugin smoke ok: opencode-agent-teams
```

### 2.3 Coverage map

| Area | Test file | What is covered |
|---|---|---|
| Names | `tests/names.test.ts` | normalization, invalid names, reserved `lead`, default naming that skips removed names |
| Config | `tests/config.test.ts` | defaults, clamping, invalid-type fallback, disabled plugin, cost and seed-context clamps |
| Task board | `tests/task-board.test.ts` | create, IDs, generations, revisions, deps, cycles, claims, completion, reopen/delete dependents, reassign, stale revision/generation, canonical write scopes, limits, tombstones |
| Messages | `tests/messages.test.ts` | retention cap, newest-first pruning, queued-message preservation, ordering |
| Store | `tests/store.test.ts` | plugin storage adapter, memory clone, normalization, config clamps, optional worktree/seed fields |
| Sync | `tests/sync.test.ts` | per-key serialization, independent keys, rejection isolation, acquire timeout with work abandonment (#28), waiter notify/timeout/abort |
| Agent policy | `tests/agent-policy.test.ts` | allow/deny rule ordering, missing team tools, spawn rejection for `explore` |
| Coordinator | `tests/service.test.ts` | spawn, primary-agent rejection, missing-team-tool rejection, lead-only spawn/interrupt, member cap, peer message, task flow, event wait, abort/timeout, assignment/message failure, concurrent first-team creation, removal, disband, hydration, message retention, event sequencing, generation checks, send/remove race, input validation, worktree spawn/recovery/cleanup, context seeding and truncation, usage/budget, structured results, lead-missing member cleanup (#34), resync seq guard + stale reconciliation + watch resync-on-drop (#35), post-commit re-interrupt (#36), budget-gated assignment/claim (#37), orphan sweep (#29), queued-cap + tombstone eviction (#30), multi-process lost-update characterization (ADR 0011) |
| Tools | `tests/tools.test.ts` | registration order, permission resources/metadata, permission rejection, member removal denial, CAS errors, message inspection, payload truncation, destructive flags, input validation, disband, worktree/seed passthrough, team_result |
| Runtime adapter | `tests/runtime.test.ts` | agent/session lookup, not-found classification, child creation, prompt forwarding, interrupt, conversation formatting/truncation, worktree create/remove (incl. not-found-as-success), session/worktree listing for the orphan sweep, location mapping |
| State projection | `tests/state.test.ts` | bounded DTO, caps, counts, warnings, no message bodies |
| RPC | `tests/rpc.test.ts` | state via the memory store, `found: false`, Standard Schema validation, interrupt/remove/disband/send handlers, stale generations |
| TUI | `tests/tui.test.ts` + `tests/tui-render.test.ts` | plugin id/setup, error formatting; dialog rendering and interactions in the @opentui test renderer: q/esc close incl. while busy, interrupt/remove/disband/message confirm + finally-reopen on failure, selection across remounts, long-roster scroll-into-view (#31) |
| Plugin | `tests/plugin.test.ts` | stable ID, tool registration, disabled config, hydration storage failure, RPC registration failure tolerance (#37), fake-context `team_list` execution, RPC state/control registration/disposal, skill registration/disposal, adapter worktree wiring |
| Real server | `scripts/e2e.ts` (not in `bun test`) | Phase A boot against pinned OpenCode 2.4.5: plugin load, RPC, real storage, session lifecycle; Phase B `--live` full model workflow (manual/nightly, #32) |

### 2.4 Test design notes

- `FakeRuntime` (`tests/helpers/fake-runtime.ts`) implements the same `TeamRuntime` interface as production and records prompts/interrupts.
- `MemoryTeamStore` clones on read/write so tests catch accidental mutation leakage.
- `TeamService` accepts an injected clock, so timestamps are deterministic.
- Tool execution tests use a recording permission stub and assert the JSON envelope, not model behavior.
- The runtime adapter tests distinguish tagged/HTTP-404 not-found errors from transient failures.

---

## 3. Live integration

### 3.1 Setup

```sh
mkdir -p /tmp/opencode/team-load-test
cat > /tmp/opencode/team-load-test/opencode.json <<'JSON'
{
  "$schema": "https://opencode.ai/config.json",
  "plugins": ["/absolute/path/to/opencode-agent-teams"]
}
JSON
```

Run with a standalone server so the user's background service is untouched:

```sh
cd /tmp/opencode/team-load-test
opencode run --standalone --print-logs \
  --model opencode-go/deepseek-v4.1-flash --auto \
  "Call the team_list tool exactly once with an empty object and reply with the raw JSON result only."
```

`--auto` auto-approves permission prompts. Run a separate manual check without it when validating `ask`/`deny` rules for `subagent` or `team` actions.

### 3.2 Test 1 — registration and `team_list`

Observed:

```text
msg="loading plugin" id=/home/james0507/Projects/opencode-agent-teams
entrypoint=file:///home/james0507/Projects/opencode-agent-teams/src/index.ts
```

Model call:

```text
execute {"code":"return await tools.team_list({})"}
```

Result:

```json
{
  "ok": true,
  "team": {
    "teamID": "ses_dae79394cffe5l7Mk040Gkxh2w",
    "title": "Team list JSON result request",
    "lead": { "sessionID": "ses_dae79394cffe5l7Mk040Gkxh2w", "name": "lead" },
    "members": [],
    "capacity": { "running": 0, "limit": 8 },
    "tasks": { "total": 0, "pending": 0, "in_progress": 0, "completed": 0 },
    "messages": { "queued": 0, "delivered": 0, "failed": 0 },
    "warnings": []
  }
}
```

**Pass:** plugin loads, tool is registered, the empty summary is correct, and the read does not write storage.

### 3.3 Test 2 — spawn, wait, auto-report

Prompt:

```text
Call team_spawn exactly once with name 'tester', agent 'explore',
and task 'Reply with the single word ok. Do not call any tools.'
Then call team_wait with timeout_ms 15000.
Finally call team_list and reply with the raw JSON of the team_list result only.
```

Observed tool sequence:

```text
execute {"code":"const spawned = await tools.team_spawn({...});
const waited = await tools.team_wait({ timeout_ms: 15000 });
const list = await tools.team_list({});
return JSON.stringify(list);"}
```

Observed roster:

```json
{
  "name": "tester",
  "sessionID": "ses_dae78ef15ffeb1iBUt2ZRNQck2",
  "agent": "explore",
  "status": "running",
  "description": "Reply with the single word ok. Do not call any tools."
}
```

Observed completion notice:

```text
`tester` finished: `ok`
```

**Pass:** child session created with `parentID`, assignment delivered, child ran, automatic `<background-result>` reached the lead, roster persisted, capacity reported.

### 3.4 0.2.0 live re-validation

After the hardening changes, the same scratch project was run again on OpenCode 2.4.5:

```sh
cd /tmp/opencode/agent-teams-live
opencode run --standalone --print-logs \
  --model opencode-go/deepseek-v4.1-flash --auto \
  "Call the team_list tool exactly once with an empty object and reply with the raw JSON result only."
```

Observed:

```json
{"ok":true,"team":{"teamID":"ses_dacd44b54ffekPsKjvKKfIaW5z","title":"No team yet","lead":{"sessionID":"ses_dacd44b54ffekPsKjvKKfIaW5z","name":"lead"},"members":[],"capacity":{"running":0,"limit":8},"tasks":{"total":0,"pending":0,"in_progress":0,"completed":0},"messages":{"queued":0,"delivered":0,"failed":0},"warnings":[]}}
```

**Pass:** plugin loads, `team_list` is registered, and the read returns an empty summary without creating storage.

A second run called `team_spawn({name:"tester", agent:"explore", task:"Reply with the single word ok..."})`, then `team_wait({timeout_ms:15000})`, then `team_list`. The roster showed `tester` as `running`, the child session was created with the lead as parent, and the assignment was accepted. `team_wait` woke on the execution-start event; a second wait is required to observe completion.

A third run spawned `tester2`, waited, waited again if the member was still running, then listed the team. The final summary showed `tester2` as `inactive` and `capacity.running: 0`:

```json
{"ok":true,"team":{"members":[{"name":"tester2","sessionID":"ses_daccc88b6ffezfQ8XIWffmxvmP","agent":"explore","status":"inactive","description":"Reply with the single word ok. Do not call any tools."}],"capacity":{"running":0,"limit":8},"messages":{"queued":0,"delivered":0,"failed":0}}}
```

**Pass:** the assignment was delivered, the event stream transitioned the member from running to idle, and the roster stayed consistent. This revalidates the spawn, assignment, wait, and status paths after the stable-prompt-ID and abort-signal changes.

After the second review wave (generation guards, validation, resync changes), a rerun spawned `tester3`, waited twice, and returned `status: "inactive"` with `capacity.running: 0` and a non-empty `generation` on the team summary. This confirms the plugin still loads, spawns, assigns, waits, and reconciles status after those changes.

### 3.5 Improvement eval and predicate-wait live check (2026-12-09)

`scripts/eval.ts` (`bun run eval`) runs scenarios in throwaway scratch projects under `/tmp/opencode`, once per arm (native subagent vs Agent Teams), with `opencode run --standalone --auto` on `opencode-go/deepseek-v4.1-flash`, and scores required-content checks. Single sample per cell; tasks are intentionally tiny, so wall-clock ratios measure coordination overhead, not steady-state throughput.

| Scenario | Arm | Score | Seconds |
|---|---|---|---|
| single-lookup | team | 1.00 | 9.8 |
| parallel-research | team | 1.00 | 61.2 |
| parallel-research | native | 1.00 | 29.5 |
| dependent-chain | team | 1.00 | 79.2 |
| dependent-chain | native | 1.00 | 46.0 |

All runs exited 0 with full check passes. On these trivial tasks the team arm took ~1.7–2.1× the native wall time, consistent with the coordination-overhead analysis in `docs/13`; it is not a quality regression measurement. The harness `toolEvents` counter is 0 for plain-text `opencode run` output (it only counts JSON event lines), so treat tool-call counts as unavailable in v1.

Targeted live check of the new predicate wait: a scratch run instructed the model to `team_spawn` a `tester` teammate, then `team_wait({until:"member_idle", member:"tester"})`, then `team_list`. The model returned `{"satisfied": true, "timedOut": false, "status": "inactive"}` in one wait call, confirming the predicate arguments work end-to-end against the real plugin.

Real-task validation of 0.4.0 (2026-12-09, scratch Git project, `opencode-go/deepseek-v4.1-flash`): the lead was instructed to delegate everything — an implementer teammate claimed and completed T1 ("Implement multiply with tests": `multiply(a,b)` in `src/calc.ts` plus `tests/calc.test.ts`), then a verifier teammate was reassigned T2 (blockedBy T1) and woke on assignment, independently re-read the files, ran `bun test`, and probed 22 edge cases before completing T2. The lead used one `team_wait({until:"all_tasks_completed"})` call and summarized correctly. Independent re-check after the run: `bun test` = 10 pass / 0 fail (27 assertions); only `src/calc.ts` modified and `tests/` added. Observed wart: each teammate's auto-report plus its `team_send` result delivered duplicate completion messages to the lead, costing two extra no-action lead turns — the known duplication upstream spawn-notify suppression would fix (see `docs/13`).


### 3.6 0.3.0 live QA

A dedicated live QA pass on OpenCode 2.4.5 exercised the coordination surface. Agent policy, structured results, and usage were tested on the pre-merge `9546559` snapshot; those code paths are unchanged by the later merges.

| Scenario | Result |
|---|---|
| Baseline `team_list` without storage writes | PASS |
| Peer messaging with `general` agents | PASS |
| Peer messaging with `explore` | **FAIL** — `explore` denies `team_*` tools; no message sent |
| Task create/claim/complete | PASS |
| Interrupt a running shell command | PASS (`interrupted: true`) |
| Remove while keeping the child session | PASS |
| Disband while keeping child sessions | PASS |
| Permission deny for `team:remove` | PASS (denied) |
| Restart after graceful stop and SIGKILL | PASS (members inactive, same generation) |
| Worktree isolation `worktree: true` | PASS — child ran in the worktree, `worktreeRemoved` cleared it, Git worktree list returned to the original checkout |
| Worktree cleanup `remove_worktree: true` | PASS |
| Agent-policy rejection (`explore`) | PASS — `AGENT_MISSING_TEAM_TOOLS` with the missing tool list; no child or member created, then `general` spawned successfully |
| Structured result, valid | PASS — `team_result` returned `valid:true`, `json.answer:42` |
| Structured result with `$id`, final main | PASS — `valid:true`, `json.answer:7` |
| Structured result, invalid | PASS — `valid:false`, `errors:[{path:"/answer",message:"must be number"}]` |
| Usage regression | PASS — `cost`, `tokens`, and `hasResultSchema` visible; usage can lag one refresh |
| Cost guard | **BLOCKED** — the test provider reports `cost: 0` for every session, so a `$0.000001` cap cannot trip; automated tests cover the guard |
| TUI command + panel | PASS — palette and slash commands opened the panel; no-team state and a real roster rendered; message, interrupt, remove, and disband controls exercised live |

The `explore` failure is an agent-policy limitation, not a transport bug: its ruleset denies `*/*` after the allowlist, so plugin team tools are not visible to the child. The plugin now validates the target agent's tool policy at spawn and rejects agents that cannot use the required team tools (`team_list`, `team_send`, `team_task_list`, `team_task_get`, `team_task_update`). Use `general` or another agent whose policy allows those tools.

Not yet live-tested: the cost guard (the test provider reports `$0` cost for every session, so the cap cannot trip; covered by automated tests), and long-roster TUI scrolling (empty and one-member states rendered correctly).

Worktree isolation and cleanup were live-tested in a scratch Git repository:
`team_spawn({worktree:true})` placed the child in the worktree, and
`team_remove({remove_worktree:true})` removed it and reported the directory.

Agent policy and usage were live-tested on the pre-merge `9546559` snapshot;
the merged code paths are unchanged. Structured results, including a schema
with `$id`, were revalidated on final main. The TUI command was opened in a real
terminal and rendered both the no-team state and a live roster; its message,
interrupt, remove, and disband controls were exercised from the panel.

### 3.7 Real configured OpenCode session (2026-12-08)

The plugin was added to the user's global `~/.config/opencode/opencode.json`
(with a timestamped backup) and hot-loaded into the running OpenCode 2.4.5
service. Tests were run directly from the live lead session, not a standalone
scratch server:

| Scenario | Result |
|---|---|
| Baseline `team_list` after global install | PASS — empty summary, no storage write |
| Task create → teammate claim → complete → `team_send` | PASS — task revision 1 → 3, message `delivered` |
| Automatic child report | PASS — the lead received the teammate's final result |
| Structured result with `result_schema` | PASS — `team_result` returned `valid:true`, `json.answer:42` |
| Interrupt a running teammate | PASS — `interrupted:true`; auto-report arrived as cancelled |
| Remove with `delete_session` | PASS — member tombstoned, child session deleted |
| Disband with `delete_sessions` | PASS after fix — removed members' sessions are skipped instead of re-deleted |
| Worktree spawn (`worktree: true`) | PASS — child reported the worktree for both `pwd` and `git rev-parse --show-toplevel` |
| Worktree cleanup (`remove_worktree: true`) | PASS — path removed, `git worktree list` returned to main only |
| TUI controls (message, interrupt, remove, disband) | PASS — all four actions completed from the focused panel with dialogs/toasts |
| `agent-teams` skill | PASS — advertised by the live host and loaded through the real `skill` tool |
| Disband after cleanup | PASS — no errors, no retained sessions or worktrees |

This round found one real bug: `team_disband({delete_sessions:true})` attempted
to delete sessions of members already removed with `delete_session:true`,
reporting `Session.NotFoundError`. The loop now skips removed members and a
regression test covers it.

The live provider reports `cost: 0` with non-zero tokens, so the cost cap still
cannot be tripped live; automated tests cover the guard.

### 3.8 Remaining live tests

| Test | Why |
|---|---|
| Structured result + schema rejection | PASS live (valid and invalid cases). |
| Cost guard trip and send refusal | BLOCKED live: the test provider reports `$0` cost for every session; automated tests cover the guard. |
| TUI command + panel | PASS: command palette, slash command, roster, and message/interrupt/remove/disband controls verified in a real terminal; automated render/interaction tests cover long-roster scroll-into-view, while real-terminal appearance still warrants periodic manual QA. |
| Message failure path | Automated coverage; simulate a deleted target and confirm `failed` status live. |
| Abort/timeout | Automated coverage; confirm `team_wait` resolves on abort and timeout live. |

### 3.9 Heavy research validation (2026-12-09)

Two 3-teammate heavy research runs (separate standalone servers in parallel, `opencode-go/deepseek-v4.1-flash`):

- **Task A — architecture audit of this repo: success.** Three auditors produced `notes/service.md` (1,938 words), `notes/storage.md` (2,629), and `notes/surface.md` (2,907); the lead synthesized `RESEARCH.md`. Independent verification: all 66 path:line citations resolve to existing files/lines. The audit surfaced real issues beyond the known list at the time (2026-12-09). **All four headline findings are now fixed** (audit misdirection from presenting them as live is tracked in #38): spawn no longer holds the team lock across runtime I/O — it uses short locked phases with unlocked worktree/session/prompt between (`fix: stop holding the team lock across spawn runtime I/O`); restart `hydrate` no longer marks members `inactive` unconditionally — reconciliation is evidence-based and leaves no-timestamp `starting`/`running` members unchanged (`fix: reconcile hydrated member status from session evidence`, stale bounds added later in #35); the result-schema gate **is** coupled to the specific task/revision/generation (`fix: couple the completion gate to the task and revision`, `completionGateTarget` in `src/service.ts`); and TUI selection is anchored to member identity, not a positional index (`fix: anchor TUI selection to member identity`).
- **Task B — web research (DSH / Claude Code teams / failure science): partial.** All three researchers delivered URL-dense notes (~8,000 words total) within ~5 minutes, but the lead never synthesized `COMPARISON.md`: its `all_tasks_completed` predicate waits (600s requested, clamped to 300s) repeated until the outer 1,500s timeout killed the run (exit 124). The board state was not recoverable after the kill, so the exact reason the predicate never satisfied is unproven; the likely cause is a task whose deliverable was written but not marked complete — completion is honor-system, and there is no artifact-based fallback. A separate single-agent recovery run synthesized `COMPARISON.md` (3,063 words) from the notes.

Takeaways: parallel research production is strong (both tasks produced thousands of cited words in minutes), but the coordination tail is the weak point — a lead waiting on `all_tasks_completed` needs a timeout recovery path (check the board, nudge the owner, synthesize from artifacts), and stale ownership visibility (P1 in `docs/13`) would have diagnosed Task B live.


---

## 4. Requirement-to-test matrix

| Requirement | Test coverage | Status |
|---|---|---|
| FR-1 Team ID = lead session | Service + live | Pass |
| FR-2 Child sessions with parentID | Service + live | Pass |
| FR-3 Unique valid names | Names + service | Pass |
| FR-4 Agent mode check | Service | Pass |
| FR-5 Durable roster/tasks/messages | Store + live roster/tasks | Pass |
| FR-6 Revision CAS | Task board + service | Pass |
| FR-7 Acyclic dependencies | Task board | Pass |
| FR-8 Store-before-deliver messaging | Service + live peer | Pass |
| FR-9 Event-driven wait | Service + live waits | Pass |
| FR-10 Lead-only interrupt | Service + live | Pass |
| FR-11 Caps | Config + task board + service | Pass |
| FR-12 Active-membership gating | Service + tools | Pass |
| FR-13 Write-scope warnings | Task board | Pass |
| FR-14 Hydration without auto-resume | Service + store + live restart | Pass |
| FR-19 Lead-only removal | Service + tools + live | Pass |
| FR-20 Lead-only disband | Service + tools + live | Pass |
| FR-21 Bounded message retention | Messages + service | Pass — terminal history capped by `maxMessages`; per-target queued mail capped at `maxMessages` with loud `MESSAGE_QUEUE_FULL` refusal, never silent drops (#30) |
| FR-22 Message inspection/recovery | Tools + service | Pass |
| FR-23 Event ordering guard | Service | Pass |
| FR-24 Stale generation rejection | Task board + service | Pass |
| FR-25 Input validation | Validation + service + tools | Pass |
| FR-26 Usage and cost cap | Service + config + tools + live usage/unit cap | Pass (cap trip blocked live by zero-cost provider) |
| FR-27 Structured results | Service + tools + live valid/invalid | Pass |
| FR-28 Worktree isolation | Service + runtime + live create/remove | Pass |
| FR-29 Parent-context handoff | Service + runtime + prompt tests | Pass |
| FR-30 Agent tool-policy check | Agent policy + service + live rejection | Pass |
| FR-31 Lead usage skill | Skill registration test + live host load | Pass |
| FR-15 Interactive TUI panel | State/control RPC tests + live terminal controls | Pass |
| FR-16 Fork-context teammates | ADR 0007; no server-plugin API | Blocked |
| FR-17 External backends | — | Later |
| FR-18 Multi-process coordination | — | Later |
| NFR-1 Typecheck | `bun run typecheck` | Pass |
| NFR-2 No-network unit tests | `bun test` | Pass |
| NFR-3 Runtime seam | FakeRuntime | Pass |
| NFR-4 Failure does not corrupt roster | Service failure paths + hydration tests | Pass — cleanup-first deletes; lead-missing paths interrupt/clean members before record deletion and retain the record on cleanup failure (#34) |
| NFR-5 Plain JSON storage | Store normalization | Pass |
| NFR-6 Model-visible tool errors | Tools `fail()` | Pass |
| NFR-7 Permission rejection propagates | Tools `assertPermission` | Pass |
| NFR-8 Load without model call | Plugin test + live load | Pass |
| NFR-9 No secret logging | Code review | Pass |
| NFR-10 Limits documented | README/docs + `team_list` description | Pass |

---

## 5. Manual test script (live team)

Use a scratch project and a cheap model.

1. Start OpenCode in the scratch project.
2. Ask: “Call team_spawn with name `researcher`, agent `general`, task: ‘Read README.md and write a 3-bullet summary to notes/research.md. Do not edit other files.’”
3. Ask: “Call team_spawn with name `reviewer`, agent `explore`, task: ‘Wait for notes/research.md, then review it and send findings to lead.’”
4. Ask: “Create a task `research` with write_scopes `notes/research.md`, then read its ID and create `review` with `blocked_by: ["task-1"]`.”
5. Ask: “Wait for the team and list tasks.”
6. Verify:
   - both members appear;
   - the research task is completed;
   - the review task becomes claimable only after research completes;
   - the reviewer’s message reaches the lead;
   - `team_list` shows the correct statuses.
7. Interrupt one member mid-run and verify the result reports `interrupted: true` and the member becomes inactive; if `interrupted` is false, wait for the next event.
8. Restart the server, call `team_list`, and verify members show inactive and tasks persist.
9. Every `team_task_update` must pass the task’s `generation` and current `revision`.

---

## 6. Known gaps

- The cost guard cannot trip live because the test provider reports `$0`; automated coverage exists.
- TUI dialog flows (including long-roster scrolling) are covered by render/interaction tests in the @opentui test renderer (#31); real-terminal appearance still warrants periodic manual QA.
- Multi-process use is unsupported (ADR 0011); a characterization test pins the whole-record last-writer-wins lost update.
- `team_wait` still wakes on team-wide activity (not only the caller's inbox); predicate `until` conditions filter *when* a wait returns, not which events wake the waiter.
- Status is event-driven: `team_list` can show `running` until the next event is delivered. Durable sequences prevent regressions, not lag.

---

## 7. CI

The repository runs this on every push and pull request (`.github/workflows/ci.yml`):

```yaml
- run: bun install --frozen-lockfile
- run: bun run check
```

A second job packs the plugin and asserts that `package/src/index.ts` is present in the tarball. `bun run check` includes the coverage gate (`scripts/coverage.ts`, baseline in that file; #33). A separate workflow (`.github/workflows/e2e.yml`) installs the pinned `@opencode/cli@2.4.5` and runs the real-server boot test (`scripts/e2e.ts --strict`) on every push/PR; the live model workflow (`--live`, Phase B) is manual-only via workflow dispatch (needs seeded credentials; see the script header) — do not run live model tests in the default CI path.
