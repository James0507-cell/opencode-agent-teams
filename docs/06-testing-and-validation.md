# Testing and validation

**Last run:** 2026-12-08  
**Environment:** OpenCode 2.4.5, `@opencode/plugin` 2.4.5, Bun 1.4.5, Linux x86_64.

---

## 1. Strategy

The plugin has three test layers:

1. **Unit tests** — pure domain logic and storage, no OpenCode, no network, no model.
2. **Registration tests** — fake plugin context proves the nine tools are registered and a tool can execute.
3. **Live integration** — a real OpenCode server loads the plugin, a model calls the tools, and child sessions run.

The `TeamRuntime` seam is the key testability decision: the coordinator is exercised with a fake runtime, so spawn/message/task tests do not need a model.

---

## 2. Automated tests

### 2.1 Commands

```sh
bun install
bun run typecheck
bun test
bun run smoke
bun run check
```

### 2.2 Current result

```text
$ tsc --noEmit
$ bun test
 30 pass
 0 fail
 92 expect() calls
Ran 30 tests across 5 files.
$ bun run scripts/smoke.ts
plugin smoke ok: opencode-agent-teams
```

### 2.3 Coverage map

| Area | Test file | What is covered |
|---|---|---|
| Names | `tests/names.test.ts` | normalization, invalid names, reserved `lead`, default naming, duplicates |
| Task board | `tests/task-board.test.ts` | create, IDs, revisions, deps, cycles, claims, completion, reassign, stale revision, write scopes, limits, tombstones |
| Store | `tests/store.test.ts` | plugin storage adapter, memory clone, normalization, config clamps |
| Coordinator | `tests/service.test.ts` | spawn, primary-agent rejection, lead-only spawn/interrupt, member cap, peer message, task flow, event wait, abort/timeout, assignment failure, message failure |
| Plugin | `tests/plugin.test.ts` | stable ID, tool registration, live `team_list` execution with fake context |

### 2.4 Test design notes

- `FakeRuntime` implements the same `TeamRuntime` interface as production and records prompts/interrupts.
- `MemoryTeamStore` clones on read/write so tests catch accidental mutation leakage.
- `TeamService` accepts an injected clock, so timestamps are deterministic.
- Tool execution tests use a fake `ToolContext` and assert the JSON envelope, not model behavior.

---

## 3. Live integration

### 3.1 Setup

```sh
mkdir -p /tmp/opencode/team-load-test
cat > /tmp/opencode/team-load-test/opencode.json <<'JSON'
{
  "$schema": "https://opencode.ai/config.json",
  "plugins": ["/home/james0507/Projects/opencode-agent-teams"]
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
    "messages": { "queued": 0, "delivered": 0 },
    "warnings": []
  }
}
```

**Pass:** plugin loads, tool is registered, storage creates an implicit team, summary is correct.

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

### 3.4 Test 3 — pending live tests

These are required before calling the MVP production-ready:

| Test | Why |
|---|---|
| Two teammates + `team_send` peer message | Validates live inbox/steer/queue behavior. |
| Task create/claim/complete across two live sessions | Validates shared storage and CAS under real event timing. |
| Lead `team_interrupt` on a running child | Validates real cancellation. |
| Restart with a live team | Validates hydration and status reconciliation. |
| Message failure path | Simulate a deleted target and confirm `failed` status. |
| Abort/timeout | Confirm `team_wait` resolves on abort and timeout. |

---

## 4. Requirement-to-test matrix

| Requirement | Test coverage | Status |
|---|---|---|
| FR-1 Team ID = lead session | Service + live | Pass |
| FR-2 Child sessions with parentID | Service + live | Pass |
| FR-3 Unique valid names | Names + service | Pass |
| FR-4 Agent mode check | Service | Pass |
| FR-5 Durable roster/tasks/messages | Store + live | Pass |
| FR-6 Revision CAS | Task board + service | Pass |
| FR-7 Acyclic dependencies | Task board | Pass |
| FR-8 Store-before-deliver messaging | Service | Pass |
| FR-9 Event-driven wait | Service + live | Pass |
| FR-10 Lead-only interrupt | Service | Pass |
| FR-11 Caps | Config + task board + service | Pass |
| FR-12 Membership/mode gating | Service + tools | Pass |
| FR-13 Write-scope warnings | Task board | Pass |
| FR-14 Hydration without auto-resume | Design; no live test yet | Pending |
| NFR-1 Typecheck | `bun run typecheck` | Pass |
| NFR-2 No-network unit tests | `bun test` | Pass |
| NFR-3 Runtime seam | FakeRuntime | Pass |
| NFR-4 Failure does not corrupt roster | Service failure paths | Partial |
| NFR-5 Plain JSON storage | Store normalization | Pass |
| NFR-6 Model-visible tool errors | Tools `fail()` | Pass |
| NFR-7 Permission rejection propagates | Tools `assertPermission` | Pass by construction |
| NFR-8 Load without model call | Plugin test + live load | Pass |
| NFR-9 No secret logging | Code review | Pass |
| NFR-10 Limits documented | README/docs | Pass |

---

## 5. Manual test script (live team)

Use a scratch project and a cheap model.

1. Start OpenCode in the scratch project.
2. Ask: “Call team_spawn with name `researcher`, agent `general`, task: ‘Read README.md and write a 3-bullet summary to notes/research.md. Do not edit other files.’”
3. Ask: “Call team_spawn with name `reviewer`, agent `explore`, task: ‘Wait for notes/research.md, then review it and send findings to lead.’”
4. Ask: “Create tasks: `research` with write_scopes `notes/research.md`, and `review` blocked_by `research`.”
5. Ask: “Wait for the team and list tasks.”
6. Verify:
   - both members appear;
   - the research task is completed;
   - the review task becomes claimable only after research completes;
   - the reviewer’s message reaches the lead;
   - `team_list` shows the correct statuses.
7. Interrupt one member mid-run and verify it becomes inactive.
8. Restart the server, call `team_list`, and verify members show inactive and tasks persist.

---

## 6. Known gaps

- No live multi-agent task-board test yet.
- No restart test yet.
- No TUI/GUI test because no UI part exists yet.
- No multi-process test (out of scope).
- `team_wait` wakes on any team event, not only the caller’s inbox.
- The event router may lag the final status by one event; `team_list` can show `running` just before an idle event is processed.

---

## 7. CI recommendation

```yaml
# pseudo-CI
- run: bun install --frozen-lockfile
- run: bun run typecheck
- run: bun test
- run: bun run smoke
```

Do not run live model tests in normal CI. Run them as a nightly/manual job with a scratch project and a budget cap.
