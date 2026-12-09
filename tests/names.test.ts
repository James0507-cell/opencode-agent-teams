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
    expect(nextMemberName([])).toBe("agent-1");
    expect(nextMemberName([member("agent-1")])).toBe("agent-2");
    expect(
      nextMemberName([member("agent-1"), member("agent-2")]),
    ).toBe("agent-3");
  });

  test("reserves removed names but keeps searching beyond the old roster size", () => {
    const removed = member("agent-1");
    removed.status = "removed";
    expect(nextMemberName([removed])).toBe("agent-2");
    expect(nextMemberName([removed, member("agent-2"), member("agent-3")])).toBe(
      "agent-4",
    );
  });

  test("exhausted default names raise NAME_EXHAUSTED, not TEAM_FULL", () => {
    const reserved = new Set(
      Array.from({ length: 10_000 }, (_, index) => `agent-${index + 1}`),
    );
    let error: unknown;
    try {
      nextMemberName([], reserved);
    } catch (caught) {
      error = caught;
    }
    expect(error).toBeInstanceOf(TeamError);
    expect((error as TeamError).code).toBe("NAME_EXHAUSTED");
  });

  test("detects duplicate names", () => {
    expect(isNameTaken([member("reviewer")], "reviewer")).toBe(true);
    expect(isNameTaken([member("reviewer")], "checker")).toBe(false);
  });
});
