export type PermissionEffect = "allow" | "deny" | "ask";

export interface PermissionRule {
  action: string;
  resource: string;
  effect: PermissionEffect;
}

/**
 * Tools a teammate needs to participate in team coordination. `team_send`
 * lets it report, and the task tools let it claim/complete shared work.
 */
export const REQUIRED_TEAMMATE_TOOLS = [
  "team_list",
  "team_send",
  "team_task_list",
  "team_task_update",
] as const;

function ruleMatches(
  rule: PermissionRule,
  toolName: string,
): boolean {
  const actionMatches = rule.action === "*" || rule.action === toolName;
  const resourceMatches =
    rule.resource === "*" ||
    rule.resource === toolName ||
    rule.resource.startsWith(`${toolName}:`) ||
    rule.resource.startsWith(`${toolName}/`);
  return actionMatches && resourceMatches;
}

/**
 * Evaluate an agent permission ruleset for a tool. The last matching rule wins,
 * matching OpenCode's ruleset semantics. `ask` still makes the tool available.
 * An empty/undefined ruleset is treated as allowed for compatibility.
 */
export function isToolAvailable(
  toolName: string,
  permissions: readonly PermissionRule[] | undefined,
): boolean {
  if (!permissions || permissions.length === 0) return true;
  let effect: PermissionEffect | undefined;
  for (const rule of permissions) {
    if (ruleMatches(rule, toolName)) effect = rule.effect;
  }
  return effect !== "deny";
}

export function missingTeamTools(
  permissions: readonly PermissionRule[] | undefined,
): string[] {
  return REQUIRED_TEAMMATE_TOOLS.filter(
    (tool) => !isToolAvailable(tool, permissions),
  );
}
