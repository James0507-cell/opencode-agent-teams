import { describe, expect, test } from "bun:test";
import {
  isToolAvailable,
  missingTeamTools,
  type PermissionRule,
} from "../src/agent-policy";

const general: PermissionRule[] = [
  { action: "*", resource: "*", effect: "allow" },
];

const explore: PermissionRule[] = [
  { action: "*", resource: "*", effect: "allow" },
  { action: "*", resource: "*", effect: "deny" },
  { action: "shell", resource: "*", effect: "allow" },
  { action: "grep", resource: "*", effect: "allow" },
  { action: "glob", resource: "*", effect: "allow" },
  { action: "webfetch", resource: "*", effect: "allow" },
  { action: "websearch", resource: "*", effect: "allow" },
  { action: "read", resource: "*", effect: "allow" },
];

describe("agent tool policy", () => {
  test("allows tools under an allow-all policy", () => {
    for (const tool of ["team_send", "team_task_list", "team_task_update"]) {
      expect(isToolAvailable(tool, general)).toBe(true);
    }
    expect(missingTeamTools(general)).toEqual([]);
  });

  test("detects an allowlist that denies team tools", () => {
    expect(isToolAvailable("team_send", explore)).toBe(false);
    expect(missingTeamTools(explore)).toEqual([
      "team_list",
      "team_send",
      "team_task_list",
      "team_task_update",
    ]);
  });

  test("the last matching rule wins", () => {
    expect(
      isToolAvailable("team_send", [
        { action: "*", resource: "*", effect: "deny" },
        { action: "team_send", resource: "*", effect: "allow" },
      ]),
    ).toBe(true);
    expect(
      isToolAvailable("team_send", [
        { action: "team_send", resource: "*", effect: "allow" },
        { action: "*", resource: "*", effect: "deny" },
      ]),
    ).toBe(false);
  });

  test("ask still makes the tool available", () => {
    expect(
      isToolAvailable("team_send", [
        { action: "team_send", resource: "*", effect: "ask" },
      ]),
    ).toBe(true);
  });

  test("undefined or empty rulesets are allowed for compatibility", () => {
    expect(isToolAvailable("team_send", undefined)).toBe(true);
    expect(missingTeamTools([])).toEqual([]);
  });
});
