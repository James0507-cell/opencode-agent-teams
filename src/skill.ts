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
- Use \`general\` (or another agent whose policy allows \`team_list\`, \`team_send\`, \`team_task_list\`, \`team_task_get\`, and \`team_task_update\`). \`explore\` denies team tools and is rejected at spawn.

## Lead workflow

1. Decide the smallest team that fits. Two or three focused teammates is better than a large roster.
2. Create shared work with \`team_task_create\`. Use \`blocked_by\` for ordering and \`write_scopes\` for advisory file ownership.
3. Spawn each teammate with a self-contained assignment: context, expected output, completion criteria, and the task-board workflow.
4. Let teammates claim ready tasks themselves. The lead can reassign tasks when needed.
5. Use \`team_wait\` instead of polling. It is any-event and may return on a start, status, usage, or task event; repeat it until required work is complete.
6. Read final structured replies with \`team_result\`. Use \`team_list\`, \`team_message_list\`, and \`team_task_list\` to verify state.
7. Interrupt, message, remove, or disband when the user asks or when work must stop.
8. Remove teammates and disband the team when the user is done, unless they asked to keep sessions/worktrees.

## Spawning

\`team_spawn\` input highlights:

- \`name\`: stable lowercase name used for messages, task owners, and TUI selection.
- \`agent\`: normally \`general\`.
- \`task\`: complete assignment. State that the teammate must check \`team_task_list\`, claim with the current revision, and complete the task.
- \`description\`: short roster label; defaults to the assignment prefix.
- \`model\`: optional \`{ providerID, id, variant }\`.
- \`result_schema\`: optional JSON Schema. Tell the teammate to return only JSON matching it; then call \`team_result\`.
- \`worktree: true\`: isolated Git worktree. Tell the teammate to commit before reporting, and clean up explicitly.
- \`seed_context: true\`: capped text-only parent excerpt. Not a fork; do not rely on tool calls or files being copied.

## Task board

- Workflow: \`team_task_list\` -> \`team_task_get\` -> \`team_task_update(action:"claim", revision)\` -> work -> \`team_task_update(action:"complete", revision)\`.
- Every mutation needs the task \`generation\` and current \`revision\`.
- Task readiness never starts an owner. Send a message when a teammate should act on an unblocked task.
- Write scopes are advisory, not locks. Split write work into disjoint scopes.

## Messaging and waiting

- \`team_send\` stores before delivery and supports \`queue\` or \`steer\`.
- Messages are user-role prompts, not a native agent-message channel. Delivery is acceptance-based.
- Task changes do not wake agents. Use \`team_send\` when another member must act.
- \`team_wait\` wakes on team activity; a single call is not a completion guarantee. Re-read the roster/tasks or wait again.
- Do not poll in a loop from a teammate; end the turn and let a follow-up wake it.

## Results and usage

- \`team_result\` reads the last assistant reply and validates it against \`result_schema\`.
- Without a schema, it still returns text and parses JSON when possible.
- \`team_list\` exposes cached \`cost\`, \`tokens\`, \`budgetExceeded\`, and \`hasResultSchema\`.
- \`maxMemberCostUsd\` can fail/interrupt an over-budget member and refuse new sends. Usage is a cache, not billing.

## Worktrees

- \`team_spawn({ worktree: true })\` creates a worktree and starts the child there.
- The lead and other members use a different checkout; uncommitted changes are not shared.
- Cleanup is opt-in and non-forced. A dirty worktree is kept and the failure is reported.
- The plugin never merges, rebases, pushes, or deletes the teammate branch.

## TUI

- The user can open \`/agent-teams\` (or \`/teams\`) in the TUI.
- With the panel focused: \`↑\`/\`↓\` select, \`i\` interrupt, \`x\` remove, \`s\` message, \`d\` disband, \`r\` refresh, \`f\` fullscreen, \`q\` close.
- Destructive panel actions use confirmation dialogs.

## Safety and cleanup

- Destructive actions are lead-only and permission-gated through the model tools.
- \`team_remove\` keeps child sessions/worktrees unless explicitly told to delete them.
- \`team_disband\` deletes shared team state; sessions and worktrees are opt-in cleanup.
- Removed names stay reserved. Inspect retained messages before resending after a crash.
- If a spawn is rejected with \`AGENT_MISSING_TEAM_TOOLS\`, choose another agent such as \`general\`.
`;
