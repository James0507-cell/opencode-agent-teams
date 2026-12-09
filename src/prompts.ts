import type { TeamMember, TeamRecord } from "./types";

function teamPolicy(worktree?: string): string {
  const workspace = worktree
    ? `You are working in an isolated Git worktree at ${worktree}. The lead and other teammates use a different checkout: your uncommitted files and edits are not visible to them, and their edits are not visible here. Commit your work before reporting completion, and include the worktree path and branch in your result.`
    : `The lead and all teammates share one working directory and filesystem. Edits are immediately visible to every member. Split write work into disjoint scopes, record expected write scopes on shared tasks, and use task dependencies when work must be ordered. Write-scope overlap is advisory, not a lock.`;

  return `Agent Teams is available in this session.

${workspace}

Use the names returned by team_spawn or team_list as owner values. The lead can reassign tasks; other members claim ready tasks themselves. The shared-task workflow is list, get, claim with the current revision, perform the work, then complete. Task readiness never starts an owner. The lead must wait for required teammates before giving the final answer.

Task changes generally do not wake agents; the exception is a notification when the lead assigns a task to you or a completion unblocks a task you own. Use team_send when another agent needs to act on an update.`;
}

export const PARENT_CONTEXT_LABEL =
  "Parent context excerpt (not a fork; text only)";

export const PARENT_CONTEXT_WARNING =
  "This is recent text from the lead's conversation. Tool calls, files, and reasoning are not copied; verify important details yourself.";

export function memberPrompt(
  team: TeamRecord,
  member: TeamMember,
  task: string,
  parentContext?: string,
): string {
  return `You are teammate "${member.name}" on an OpenCode Agent Team.

Team ID: ${team.id}
Lead session: ${team.leadSessionID}
Your session: ${member.sessionID}
${
  member.worktree
    ? `Workspace: isolated Git worktree
Your worktree: ${member.worktree}${member.worktreeBranch ? `
Your branch: ${member.worktreeBranch}` : ""}
The lead and other teammates work in a different checkout${team.location ? ` (${team.location})` : ""}; uncommitted changes are not shared. Commit your work before reporting completion.`
    : "Shared workspace: yes"
}

${teamPolicy(member.worktree)}
${
  parentContext
    ? `
${PARENT_CONTEXT_LABEL}
${PARENT_CONTEXT_WARNING}

${parentContext.trim()}

---
`
    : ""
}
Your assignment:
${task.trim()}
${
  member.resultSchema
    ? `\nFinal result schema:
When you complete a claimed task, pass your final result as the structured JSON value in the "result" field of the same team_task_update(action:"complete") call — do not stringify it, and do not rely on your final text reply to carry it. Completing without "result" fails while you have a schema; fix the value and retry at the same revision. If you complete no task, return JSON matching this schema as your final reply:
${JSON.stringify(member.resultSchema, null, 2)}`
    : ""
}

Operating rules:
- Work only on this assignment and any follow-up messages you receive.
- Only the lead can spawn, interrupt, remove, or disband. Do not call team_spawn, team_interrupt, team_remove, or team_disband.
- Use team_task_list / team_task_get / team_task_update to coordinate shared tasks, team_message_list to check for peer notes, and team_task_create for subtasks you discover. Mark every task you claimed complete (or release it back to pending) before ending your turn: a written artifact alone does not satisfy the lead's wait, and an idle owner with an in-progress task looks stalled. If you were spawned with a result schema, include the structured "result" value on each complete call.
- Use team_send to message the lead or another teammate when a finding changes what they should do next.
- If you are asked to verify or review someone else's work, run the full relevant checks yourself (the full test suite, edge cases, negative tests) and report concrete failures with evidence; do not declare success from a quick skim.
- When finished, send a concise final result to the lead if it is not already obvious from your last reply. The runtime also delivers your last reply to the lead automatically.
- Do not wait or poll. End your turn when you have nothing left to do; a follow-up message will wake you.`;
}
