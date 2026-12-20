export const AGENT_TEAMS_SKILL_ID = "agent-teams";
export const AGENT_TEAMS_SKILL_PATH = "/builtin/agent-teams/SKILL.md";

export const AGENT_TEAMS_SKILL_DESCRIPTION =
  "Use when the user wants named teammates, peer messaging, a shared task board, structured teammate results, isolated Git worktrees, or team lifecycle control. Covers the lead workflow, waiting, cleanup, and when to use a native one-shot subagent instead.";

export const AGENT_TEAMS_SKILL_CONTENT = `# Agent Teams

Use this skill when work benefits from a **named, durable team** rather than a one-shot delegation: parallel research, implementation plus review, a shared task board with dependencies, peer messaging, or a team the user wants to inspect and control.

## Choose the right primitive

- Use OpenCode's native \`subagent\` tool for a single one-shot delegation whose result you only need once.
- Use \`team_spawn\` when you need a named teammate, follow-up messages, sibling coordination, a shared task board, usage tracking, a structured final result, or an isolated worktree.
- The lead session is the team. Do not try to spawn a teammate from a child session.
- Use \`general\` (or another agent whose policy allows the teammate workflow: \`team_list\`, \`team_send\`, \`team_message_list\`, \`team_task_create\`, \`team_task_list\`, \`team_task_get\`, and \`team_task_update\`). \`explore\` denies team tools and is rejected at spawn.

## Team sizing and decomposition

Teams multiply token use roughly linearly per teammate, so scale effort to the task:

- Simple lookup or one focused question: native subagent, or a single teammate at most.
- Default team size is 2–3 focused teammates. Go beyond that only when the slices are truly independent; three focused teammates usually beat five scattered ones.
- Split work by **context boundary**, not by phase: the teammate who implements a feature should also own its tests, because they already hold the context. Splitting plan/implement/test/review of the same feature across teammates loses context at every handoff.
- Size tasks as one clear deliverable each (a function, a test file, a review). Tasks that are too small drown in coordination overhead; tasks that are too large go unchecked for too long. For long work, aim for several tasks per teammate so progress is visible between completions.
- Keep write work in disjoint scopes (or use worktrees). Two teammates editing the same file is the most common way parallel implementation wastes a session.

## Lead workflow

1. Decide the smallest team that fits. Two or three focused teammates is better than a large roster.
2. Create shared work with \`team_task_create\`. Use \`blocked_by\` for ordering and \`write_scopes\` for advisory file ownership.
3. Spawn each teammate with a self-contained assignment: context, expected output, completion criteria, and the task-board workflow.
4. Let teammates claim ready tasks themselves. The lead can reassign tasks when needed.
5. Use \`team_wait\` instead of polling. Prefer a predicate, e.g. \`team_wait({ until: "all_tasks_completed" })\` or \`{ until: "member_idle", member: "reviewer" }\`, which blocks inside the one call until the condition holds. Plain \`team_wait\` is any-event: it may return on a start, status, or usage event, so repeat it or check the task board until required work is complete.
6. Read final structured results with \`team_result\` (the payload stored at completion, or the last reply when none was stored). Use \`team_list\`, \`team_message_list\`, and \`team_task_list\` to verify state.
7. Interrupt, message, remove, or disband when the user asks or when work must stop.
8. Remove teammates and disband the team when the user is done, unless they asked to keep sessions/worktrees.

## Spawning

\`team_spawn\` input highlights:

- \`name\`: stable lowercase name used for messages, task owners, and TUI selection.
- \`agent\`: normally \`general\`.
- \`task\`: complete assignment with an objective, expected output format, tool/source guidance, clear boundaries (what is out of scope), and completion criteria. Vague briefs cause duplicated work and gaps. State that the teammate must check \`team_task_list\`, claim with the current revision, and complete the task.
- \`description\`: short roster label; defaults to the assignment prefix.
- \`model\`: optional \`{ providerID, id, variant }\`.
- \`result_schema\`: optional JSON Schema. Tell the teammate to pass its structured result as the \`result\` value on each \`team_task_update(action:"complete")\` call (not as a stringified final reply); then call \`team_result\` to read the stored payload.
- \`worktree: true\`: isolated Git worktree. Tell the teammate to commit before reporting, and clean up explicitly.
- \`seed_context: true\`: capped text-only parent excerpt. Not a fork; do not rely on tool calls or files being copied.

## Task board

- Workflow: \`team_task_list\` -> \`team_task_get\` -> \`team_task_update(action:"claim", revision)\` -> work -> \`team_task_update(action:"complete", revision)\` (schema-bearing members also pass \`result\`).
- Every mutation needs the task \`generation\` and current \`revision\`.
- Assigning a ready task (create with \`owner\`, or \`reassign\`) wakes the new owner, and a completion wakes the owner of a newly-ready dependent, when \`wakeOnTaskReady\` is enabled (the default). Blocked tasks can be pre-assigned: they stay pending with an owner, wake on unblock, and only that owner (or the lead) may claim them. For unowned ready tasks, send a message when a teammate should act on them.
- Write scopes are advisory, not locks. Split write work into disjoint scopes.

## Messaging and waiting

- \`team_send\` stores before delivery and supports \`queue\` or \`steer\`.
- Messages are user-role prompts, not a native agent-message channel. Delivery is acceptance-based.
- Task changes generally do not wake agents, except owner notifications on assignment/unblock. Use \`team_send\` when another member must act.
- \`team_wait\` with a predicate (\`until\`) blocks until that exact condition holds and reports \`satisfied\` (\`member_idle\` = inactive only; \`all_idle\` = every non-removed member inactive, failed/empty never satisfies; \`task_completed\` = completed only; \`all_tasks_completed\` needs a non-empty board; timeout always means \`satisfied: false\`). Plain \`team_wait\` is not a completion guarantee; re-read the roster/tasks or wait again.
- On a predicate timeout, do not blindly re-wait: call \`team_task_list\`, find the incomplete task and its owner (each task carries \`ownerStatus\` and \`stale: true\` when it is in_progress while its owner is not running/starting; \`claimedAt\` shows when it entered in_progress — a frequent failure is a finished artifact whose task was never marked complete, often with the owner already idle), then nudge the owner with \`team_send\` to complete it, complete/reassign it yourself as lead, or synthesize from the artifacts that exist.
- Do not poll in a loop from a teammate; end the turn and let a follow-up wake it.

## Verification

- For consequential work, spawn a dedicated verifier teammate with a blackbox brief: the artifact to check, concrete pass criteria (e.g. "run the full test suite and report every failure"), and permission to run negative tests. Verifiers that are only told to "check it works" tend to rubber-stamp.
- Do not split implementation and verification of the same feature across the plan/implement/test phases by default; a verifier is a separate, bounded check after the implementer finishes.
- Cap verifier↔implementer iterations (two rounds is a good default), then decide as lead: accept, fix yourself, or escalate to the user with the remaining issues stated.

## Results and usage

- \`team_result\` returns the structured payload stored from the member's latest completion (\`source: "completion_payload"\`, validated when supplied); if none was stored, it reads and validates the last assistant reply (\`source: "last_reply"\`).
- A member with a \`result_schema\` completes its own task by passing a matching \`result\` value in the \`complete\` call itself — completing without it fails \`RESULT_INVALID\` with the task unchanged, so retry with a corrected result at the same revision. The lead completing on its behalf without a payload remains the unconditional override; a lead-supplied payload is validated against the owner's schema and stored on the owner.
- Without a schema, it still returns text and parses JSON when possible.
- \`team_list\` exposes cached \`cost\`, \`tokens\`, \`budgetExceeded\`, \`hasResultSchema\`, and \`hasStoredResult\`.
- \`maxMemberCostUsd\` can fail/interrupt an over-budget member and refuse new sends. Usage is a cache, not billing.

## Worktrees

- \`team_spawn({ worktree: true })\` creates a worktree and starts the child there.
- The lead and other members use a different checkout; uncommitted changes are not shared.
- Cleanup is opt-in and non-forced. A dirty worktree is kept and the failure is reported.
- The plugin never merges, rebases, pushes, or deletes the teammate branch.

## TUI

- The user can open \`/agent-teams\` (or \`/teams\`) in the TUI; it shows a centered dialog over the session.
- With the dialog open: \`↑\`/\`↓\` select, \`i\` interrupt, \`x\` remove, \`s\` message, \`d\` disband, \`r\` refresh, \`q\`/\`esc\` close.
- Destructive dialog actions use confirmation dialogs.

## Safety and cleanup

- Destructive actions are lead-only and permission-gated through the model tools. The RPC/TUI path asserts the same configured \`team\` permissions, but the RPC host has no caller identity: anyone with server access who knows a teamID (the lead session ID, shown in summaries) can act as lead under the default allow policy — treat server access as the boundary there.
- \`team_remove\` keeps child sessions/worktrees unless explicitly told to delete them.
- \`team_disband\` deletes shared team state; sessions and worktrees are opt-in cleanup.
- Removed names stay reserved. Inspect retained messages before resending after a crash.
- If a spawn is rejected with \`AGENT_MISSING_TEAM_TOOLS\`, choose another agent such as \`general\`.
`;
