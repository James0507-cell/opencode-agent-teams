import { TeamError, type TeamMember } from "./types";

/** Mirrors DSH's model-facing name rule: 1-32 lower-case letters, digits, hyphens. */
const NAME_PATTERN = /^[a-z][a-z0-9-]{0,31}$/;

export function validateMemberName(raw: string): string {
  const name = raw.trim().toLowerCase();
  if (!NAME_PATTERN.test(name) || name === "lead") {
    throw new TeamError(
      "INVALID_MEMBER_NAME",
      `Invalid teammate name "${raw}". Use 1-32 lower-case letters, digits, or hyphens, starting with a letter, and not "lead".`,
    );
  }
  return name;
}

export function isNameTaken(members: readonly TeamMember[], name: string): boolean {
  return members.some((member) => member.name === name);
}
export function nextMemberName(members: readonly TeamMember[]): string {
  // Search beyond the current roster size: removed members keep their names
  // reserved for auditability, but they do not consume active capacity.
  for (let i = 1; i <= 10_000; i += 1) {
    const candidate = `agent-${i}`;
    if (!isNameTaken(members, candidate)) return candidate;
  }
  throw new TeamError("TEAM_FULL", "No free default teammate name is available.");
}
