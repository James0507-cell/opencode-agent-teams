export type PermissionEffect = "allow" | "deny" | "ask";

export interface PermissionRule {
  action: string;
  resource: string;
  effect: PermissionEffect;
}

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

function actionRuleMatches(
  rule: PermissionRule,
  action: string,
  resource: string,
): boolean {
  const actionMatches = rule.action === "*" || rule.action === action;
  const resourceMatches =
    rule.resource === "*" ||
    rule.resource === resource ||
    rule.resource.startsWith(`${resource}:`) ||
    rule.resource.startsWith(`${resource}/`);
  return actionMatches && resourceMatches;
}

/**
 * Evaluate a coarse plugin action (for example `team`/`send`). Last matching
 * rule wins; `ask` still leaves the action available.
 */
export function isActionAvailable(
  action: string,
  resource: string,
  permissions: readonly PermissionRule[] | undefined,
): boolean {
  if (!permissions || permissions.length === 0) return true;
  let effect: PermissionEffect | undefined;
  for (const rule of permissions) {
    if (actionRuleMatches(rule, action, resource)) effect = rule.effect;
  }
  return effect !== "deny";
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
  const required: Array<{
    tool: string;
    actions: ReadonlyArray<readonly [action: string, resource: string]>;
  }> = [
    { tool: "team_list", actions: [] },
    { tool: "team_send", actions: [["team", "send"]] },
    { tool: "team_task_list", actions: [] },
    { tool: "team_task_update", actions: [["team", "task:update"]] },
  ];
  return required
    .filter(
      (check) =>
        !isToolAvailable(check.tool, permissions) ||
        check.actions.some(
          ([action, resource]) =>
            !isActionAvailable(action, resource, permissions),
        ),
    )
    .map((check) => check.tool);
}
