import type { TeamMember, TeamRecord } from "./types";

export const TEAM_POLICY = `Agent Teams is available in this session.

The lead and all teammates share one working directory and filesystem. Edits are immediately visible to every member. Split write work into disjoint scopes, record expected write scopes on shared tasks, and use task dependencies when work must be ordered. Write-scope overlap is advisory, not a lock.

Use the names returned by team_spawn or team_list as owner values. The lead can reassign tasks; other members claim ready tasks themselves. The shared-task workflow is list, get, claim with the current revision, perform the work, then complete. Task readiness never starts an owner. The lead must wait for required teammates before giving the final answer.

Task changes do not wake agents. Use team_send when another agent needs to act on an update.`;

export function memberPrompt(
  team: TeamRecord,
  member: TeamMember,
  task: string,
): string {
  return `You are teammate "${member.name}" on an OpenCode Agent Team.

Team ID: ${team.id}
Lead session: ${team.leadSessionID}
Your session: ${member.sessionID}
Shared workspace: yes

${TEAM_POLICY}

Your assignment:
${task.trim()}

Operating rules:
- Work only on this assignment and any follow-up messages you receive.
- You cannot spawn teammates; only the lead can. Do not call team_spawn.
- Use team_task_list / team_task_get / team_task_update to coordinate shared tasks.
- Use team_send to message the lead or another teammate when a finding changes what they should do next.
- When finished, send a concise final result to the lead if it is not already obvious from your last reply. The runtime also delivers your last reply to the lead automatically.
- Do not wait or poll. End your turn when you have nothing left to do; a follow-up message will wake you.`;
}

export function compactTeamContext(team: TeamRecord): string {
  const members = team.members
    .map((member) => `${member.name} (${member.status})`)
    .join(", ");
  return `Team ${team.id}; members: ${members || "none"}; tasks: ${team.tasks.length}.`;
}
