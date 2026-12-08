# Research and validation

**Date:** 2026-12-08
**Target:** OpenCode 2.4.5, `@opencode/plugin` 2.4.5
**Reference design:** DeepSeek Harness (dsh), current Agent Teams subsystem (experimental).

---

## 1. Research questions

1. How does OpenCode's native subagent tool work, and what does it not provide?
2. How do DeepSeek Harness subagents and Agent Teams work in the current build?
3. Which OpenCode V2 plugin APIs can reproduce the current DSH Team behavior?
4. Is a plugin a better implementation layer than an MCP server or an OpenCode fork?
5. What are the concrete gaps, and what must be validated before committing to a design?

---

## 2. Sources

### OpenCode

- Agents: https://opencode.ai/docs/agents
- Tools / Subagent: https://opencode.ai/docs/tools
- Building plugins: https://opencode.ai/docs/build/plugins
- Server plugin API: https://opencode.ai/docs/build/plugins/server
- OpenAPI schema: https://opencode.ai/docs/openapi.json
- Config schema: https://opencode.ai/config.json
- Installed package: `@opencode/plugin@2.4.5` (types inspected locally)

### DeepSeek Harness

- Subagents subsystem: https://github.com/deepseek-ai/deepseek-harness/blob/master/docs/subsystems/subagent.md
- Agent Teams subsystem: https://github.com/deepseek-ai/deepseek-harness/blob/master/docs/subsystems/agent-team.md
- `tool-subagent`: https://github.com/deepseek-ai/deepseek-harness/blob/master/packages/subagent/tool-subagent/README.md
- `tool-subagent-control`: https://github.com/deepseek-ai/deepseek-harness/blob/master/packages/subagent/tool-subagent-control/README.md
- `agent-team`: https://github.com/deepseek-ai/deepseek-harness/blob/master/packages/team/agent-team/README.md
- `tool-agent-team`: https://github.com/deepseek-ai/deepseek-harness/blob/master/packages/team/tool-agent-team/README.md

### Secondary / historical context

- DSH Agent Teams overview: https://dsh-plugin.org/tutorials/dsh-agent-teams
- Agents vs subagents vs teams: https://dsh-plugin.org/tutorials/agent-subagent-team-compare
- DSH overview and defaults: https://www.eesel.ai/blog/deepseek-harness
- Older roster/mailbox troubleshooting: https://dsh-plugin.org/tutorials/fix-agent-teams-and-subagent-tooling

---

## 3. Key findings

### 3.1 OpenCode subagents

- `subagent` takes an agent ID, a short description, and a prompt.
- It starts a child session with fresh context, returns a `sessionID` immediately, and runs in the background.
- The parent receives a `<subagent>` report when the child goes idle and after each later round.
- The parent can continue the same child by passing `sessionID`; a follow-up to a running child joins its current run.
- Only `subagent`-mode agents can be launched.
- Parent `subagent` permissions gate which agents may be launched; the child uses its own permissions.
- Default nesting depth is 1 (`experimental.subagent_depth`).
- There is no native roster, sibling messaging, task board, `wait_agent`, or `interrupt_agent`.
- No concurrency limit is documented or configurable in the V2 config schema.

### 3.2 DSH subagents

- Provider-based: `spawn`, `fork`, DSH SDK, ACP, Claude Code, Codex.
- Local spawn/fork children are continuable; external backends are one-shot.
- Unique names (`agent-1`, `reviewer`, `reviewer/checker`).
- Default 8 live children in a shared tree-wide slot pool.
- Default max depth 1.
- Control tools: `list_agents`, `send_message`, `interrupt_agent`, `wait_agent`.
- Two-way messaging: running target gets steer input; idle target resumes.
- Per-child model/preset/reasoning effort/output schema/cancellation.

### 3.3 DSH Agent Teams (current)

The current design is **not** a separate orchestrator. It is a durable shared task board layered over the ordinary subagent tree:

- `TeamId` = root/lead session ID; no separate team service.
- Teammates are standard subagents.
- Peer messaging uses standard `send_message`.
- `team_task_create`, `team_task_list`, `team_task_get`, `team_task_update`.
- Tasks have `revision` (CAS), `blockedBy`, advisory `writeScopes`, and statuses `pending` / `in_progress` / `completed` / `deleted`.
- `maxTasks` default 256; the plugin is enabled by default, and `enabled: false` loads it without registering team tools.
- Tasks persist in the lead session log and replay into an `agentTeam` projection.
- Known limits: one process, shared checkout, no worktree isolation, no filesystem lock, no automatic ownership release, task changes do not wake agents.

Older write-ups describe a flat named roster, durable team mailbox, `maxMembers` 8 → 16, and `maxPendingMessages`. Those are historical log formats now; the current Team implementation uses standard subagent names and messaging.

### 3.4 OpenCode plugin API validation

Inspected against `@opencode/plugin@2.4.5` and the OpenAPI schema:

| Capability | API | Validation |
|---|---|---|
| Create child session | `ctx.session.create({ parentID, agent, model, metadata, permissions })` | Live check passed |
| Auto-report to parent | `parentID` child sends `<background-result kind="subagent">` and wakes parent | Live check passed |
| Prompt/follow-up | `ctx.session.prompt({ sessionID, text, delivery, resume })` | Type + unit check |
| Steer vs queue | `delivery: "steer" | "queue"` | Type check |
| Wait | `ctx.session.wait({ sessionID })` | Type check; no timeout parameter |
| Interrupt | `ctx.session.interrupt({ sessionID, resume? })` | Type + unit check |
| Event stream | `ctx.event.subscribe({ types, signal })` | Type + live plugin load |
| Durable storage | `ctx.storage.get/set/remove/scan` | Type + unit check |
| Custom tools | `ctx.tool.transform(editor => editor.add(...))` | Live `team_list` call |
| Permission assert | `ctx.permission.assert({ sessionID, agent, action, resources, source })` | Type check; live tool path available |
| Agent lookup | `ctx.agent.get({ agentID })` returns `{ data: Agent.Info }` | Type + unit check |
| Agent registration | `ctx.agent.transform(...)` | Documented, not used by MVP |

Important details discovered:

- `ctx.session.wait` has **no timeout**. The plugin implements its own timeout and event-driven wait.
- `ctx.session.create` with `parentID` produces a real child session and the auto-report behavior; this is the key primitive that makes the plugin viable.
- `ctx.storage` is durable JSON scoped to the plugin; `scan` supports prefix pagination.
- Plugin tools are registered per location, not per session. The plugin must gate at execution time.
- `ctx.agent.get` returns an envelope (`{ location, data }`), not the agent directly.

---

## 4. Design conclusions

1. **Build a plugin, not an MCP server.** Only a server plugin can create child sessions, prompt them, subscribe to their events, and use plugin storage without external API auth or a second process.
2. **Use the current DSH Team model.** Team ID = lead session ID; teammates are ordinary child sessions; add a shared task board and a control surface. Do not build a separate roster/mailbox authority.
3. **Keep a runtime seam.** The coordinator depends on a small `TeamRuntime` interface, so unit tests use a fake and production uses the OpenCode adapter.
4. **Use store-before-deliver, acceptance-based messaging.** Store the message before prompt delivery, record `queued` → `delivered`/`failed`, bound retention, and document the lack of exactly-once semantics. Queued messages remain inspectable for manual retry.
5. **Serialize task mutations per team.** Use an in-process mutex plus revision checks. A multi-process CAS is out of scope for the MVP.
6. **Gate team tools at execution.** Tool registration is location-wide; restrict spawn/interrupt/remove/disband to the lead and reject calls when the caller is not an active member. `enabled: false` registers no team tools.
7. **Do not assume the native subagent catalog includes plugin children.** The plugin owns its roster; the child sessions are real children with auto-reports, but the built-in `subagent` catalog is a separate mechanism.

---

## 5. Validation log

### 5.1 Automated

```sh
bun run typecheck   # pass
bun test            # 118 pass, 0 fail across 10 files
bun run smoke       # plugin smoke ok: opencode-agent-teams
```

Covered:

- name validation and default naming
- task creation, dependency validation, cycle rejection
- claim/complete/release/reassign/delete transitions
- stale revision rejection
- write-scope normalization and overlap warnings
- task limit and deleted-task visibility
- storage persistence and normalization
- config defaults/clamps
- spawn, lead-only spawn, member limit, primary-agent rejection
- peer message delivery records
- task claim/complete from a teammate
- event-driven wait wakeup
- interrupt path
- plugin registration of all 12 tools and a real `team_list` call

### 5.2 Live OpenCode integration

Environment:

```text
OpenCode 2.4.5
Plugin loaded from /home/james0507/Projects/opencode-agent-teams
Temp project: /tmp/opencode/team-load-test
```

**Test 1 — tool registration**

Prompt: “Call the team_list tool exactly once with an empty object and reply with the raw JSON result only.”

Result: `{"ok":true,"team":{... "teamID":"ses_dae79394cffe5l7Mk040Gkxh2w" ...}}`

This proves the plugin loaded and the tool was registered.

**Test 2 — spawn, wait, auto-report**

Prompt: “Call team_spawn ... name 'tester', agent 'explore' ... call team_wait ... call team_list.”

Observed roster:

```json
{
  "name": "tester",
  "sessionID": "ses_dae78ef15ffeb1iBUt2ZRNQck2",
  "agent": "explore",
  "status": "running"
}
```

Observed completion notice in the lead transcript:

```text
`tester` finished: `ok`
```

This proves:

- child session creation with `parentID`
- assignment delivery to the child
- background execution
- automatic `<background-result>` delivery to the lead
- roster persistence and capacity reporting

### 5.3 What is not yet live-tested

- `team_send` between two live teammates.
- `team_task_*` under a live multi-agent session.
- restart hydration with a live server.
- `team_remove`/`team_disband` with live child sessions.
- permission ask/deny behavior (the smoke runs use `--auto`).
- message inspection/recovery of queued or failed mail.
- TUI/GUI panel.
- fork-context teammates.
- multi-process behavior.

---

## 6. Assumptions and open questions

| Assumption / question | Status | Impact |
|---|---|---|
| Plugin-created children are not in the native `subagent` catalog. | Likely; not documented. | Plugin keeps its own roster; native continuation not relied on. |
| `session.prompt` is a user-role message, not a native agent message. | Confirmed by schema. | Sender framing and acceptance-based delivery; no native ack. |
| Events carry a durable per-session sequence. | Confirmed by event schema. | Status updates ignore stale sequences. |
| `ctx.storage` is shared across sessions in one server. | Documented as plugin-scoped durable JSON. | Team board works across lead/teammates. |
| Plugin tools are location-wide, not session-scoped. | Confirmed by transform API. | Gate at execution; dynamic hiding is limited. |
| `parentID` auto-report fires after every child turn. | Observed. | Can be noisy; prompt discipline required. |
| `subagent_depth` governs plugin-created children. | Unknown. | Plugin enforces its own member limits. |
| Multiple OpenCode servers on one project can race. | Expected. | Out of scope; document single-process. |

---

## 7. Sources of truth for future changes

When OpenCode changes:

1. Re-read `https://opencode.ai/docs/build/plugins/server`.
2. Inspect the installed `@opencode/plugin` types, especially `plugin.d.ts`, `session.d.ts`, `tool.d.ts`, `storage.d.ts`.
3. Re-run `bun run check`.
4. Re-run the two live integration prompts above against a temp project.

When DSH changes:

1. Re-read `docs/subsystems/agent-team.md` and the `tool-agent-team` README.
2. Check whether the Team model has moved again (roster/mailbox vs task board).
3. Update the comparison table in this document if the reference design changes.
