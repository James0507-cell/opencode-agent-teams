import { describe, expect, test } from "bun:test";
import {
  isActionAvailable,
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
      "team_message_list",
      "team_task_create",
      "team_task_list",
      "team_task_get",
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

  test("detects a coarse team-action denial even when tool names are allowed", () => {
    const coarseDeny: PermissionRule[] = [
      { action: "*", resource: "*", effect: "allow" },
      { action: "team", resource: "*", effect: "deny" },
    ];
    expect(isToolAvailable("team_send", coarseDeny)).toBe(true);
    expect(isActionAvailable("team", "send", coarseDeny)).toBe(false);
    expect(missingTeamTools(coarseDeny)).toEqual([
      "team_send",
      "team_task_create",
      "team_task_update",
    ]);
    expect(
      missingTeamTools([
        ...coarseDeny,
        { action: "team", resource: "send", effect: "allow" },
        { action: "team", resource: "task:create", effect: "allow" },
        { action: "team", resource: "task:update", effect: "allow" },
      ]),
    ).toEqual([]);
  });

  test("detects wildcard tool and resource denials", () => {
    expect(
      missingTeamTools([
        { action: "*", resource: "*", effect: "allow" },
        { action: "team*", resource: "*", effect: "deny" },
      ]),
    ).toEqual([
      "team_list",
      "team_send",
      "team_message_list",
      "team_task_create",
      "team_task_list",
      "team_task_get",
      "team_task_update",
    ]);
    expect(
      isActionAvailable("team", "task:update", [
        { action: "*", resource: "*", effect: "allow" },
        { action: "team", resource: "task:*", effect: "deny" },
      ]),
    ).toBe(false);
  });

  test("denying message-list or task-create alone fails the gate", () => {
    expect(
      missingTeamTools([
        { action: "*", resource: "*", effect: "allow" },
        { action: "team_message_list", resource: "*", effect: "deny" },
      ]),
    ).toEqual(["team_message_list"]);
    expect(
      missingTeamTools([
        { action: "*", resource: "*", effect: "allow" },
        { action: "team", resource: "task:create", effect: "deny" },
      ]),
    ).toEqual(["team_task_create"]);
    // Lead-oriented tools are not required of teammates.
    expect(
      missingTeamTools([
        { action: "*", resource: "*", effect: "allow" },
        { action: "team_wait", resource: "*", effect: "deny" },
        { action: "team_result", resource: "*", effect: "deny" },
      ]),
    ).toEqual([]);
  });

  test("undefined or empty rulesets are allowed for compatibility", () => {
    expect(isToolAvailable("team_send", undefined)).toBe(true);
    expect(missingTeamTools([])).toEqual([]);
  });
});
