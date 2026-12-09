export type PermissionEffect = "allow" | "deny" | "ask";

export interface PermissionRule {
  action: string;
  resource: string;
  effect: PermissionEffect;
}

function matchesPattern(value: string, pattern: string): boolean {
  if (pattern === "*") return true;
  if (!pattern.includes("*") && !pattern.includes("?")) return value === pattern;
  const escaped = pattern.replace(/[.+^${}()|[\]\\]/g, "\\$&");
  const regex = new RegExp(
    `^${escaped.replace(/\*/g, ".*").replace(/\?/g, ".")}$`,
  );
  return regex.test(value);
}

function ruleMatches(
  rule: PermissionRule,
  toolName: string,
): boolean {
  const actionMatches =
    matchesPattern(toolName, rule.action) || rule.action === "*";
  const resourceMatches =
    matchesPattern(toolName, rule.resource) ||
    rule.resource === "*" ||
    rule.resource.startsWith(`${toolName}:`) ||
    rule.resource.startsWith(`${toolName}/`);
  return actionMatches && resourceMatches;
}

function actionRuleMatches(
  rule: PermissionRule,
  action: string,
  resource: string,
): boolean {
  const actionMatches =
    matchesPattern(action, rule.action) || rule.action === "*";
  const resourceMatches =
    matchesPattern(resource, rule.resource) ||
    rule.resource === "*" ||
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

/**
 * Tools a teammate needs for the documented workflow (spawn prompts tell
 * teammates to list/check messages, create subtasks, claim/complete).
 * Lead-oriented tools (`team_wait`, `team_result`, spawn/interrupt/remove/
 * disband) are intentionally not required: prompts forbid teammates from
 * waiting or managing the team lifecycle.
 */
export function missingTeamTools(
  permissions: readonly PermissionRule[] | undefined,
): string[] {
  const required: Array<{
    tool: string;
    actions: ReadonlyArray<readonly [action: string, resource: string]>;
  }> = [
    { tool: "team_list", actions: [] },
    { tool: "team_send", actions: [["team", "send"]] },
    { tool: "team_message_list", actions: [] },
    { tool: "team_task_create", actions: [["team", "task:create"]] },
    { tool: "team_task_list", actions: [] },
    { tool: "team_task_get", actions: [] },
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
