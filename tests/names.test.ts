import { describe, expect, test } from "bun:test";
import {
  isNameTaken,
  nextMemberName,
  validateMemberName,
} from "../src/names";
import { TeamError, type TeamMember } from "../src/types";

function member(name: string): TeamMember {
  return {
    name,
    sessionID: `ses_${name}`,
    agent: "general",
    description: name,
    status: "running",
    createdAt: 1,
    updatedAt: 1,
  };
}

describe("member names", () => {
  test("normalizes and validates names", () => {
    expect(validateMemberName(" Reviewer ")).toBe("reviewer");
    expect(validateMemberName("agent-2")).toBe("agent-2");
  });

  test("rejects invalid and reserved names", () => {
    for (const name of ["lead", "Agent 1", "1agent", "-agent", "", "a".repeat(33)]) {
      expect(() => validateMemberName(name)).toThrow(TeamError);
    }
  });

  test("picks the first free default name", () => {
    expect(nextMemberName([], 8)).toBe("agent-1");
    expect(nextMemberName([member("agent-1")], 8)).toBe("agent-2");
    expect(
      nextMemberName([member("agent-1"), member("agent-2")], 8),
    ).toBe("agent-3");
  });

  test("detects duplicate names", () => {
    expect(isNameTaken([member("reviewer")], "reviewer")).toBe(true);
    expect(isNameTaken([member("reviewer")], "checker")).toBe(false);
  });
});
