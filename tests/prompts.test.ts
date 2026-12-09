import { describe, expect, test } from "bun:test";
import {
  PARENT_CONTEXT_LABEL,
  memberPrompt,
} from "../src/prompts";
import { createTeamRecord } from "../src/store";
import type { TeamMember } from "../src/types";

function member(overrides: Partial<TeamMember> = {}): TeamMember {
  return {
    name: "reviewer",
    sessionID: "ses_reviewer",
    agent: "general",
    description: "Reviewer",
    status: "running",
    createdAt: 1_000,
    updatedAt: 1_000,
    ...overrides,
  };
}

describe("memberPrompt", () => {
  const team = createTeamRecord("ses_lead", "Alpha", 1_000, "gen1", "/project");

  test("shared-workspace prompt carries identity, assignment, and rules", () => {
    const prompt = memberPrompt(team, member(), "Review the diff");
    expect(prompt).toContain('You are teammate "reviewer"');
    expect(prompt).toContain("Lead session: ses_lead");
    expect(prompt).toContain("Your session: ses_reviewer");
    expect(prompt).toContain("Shared workspace: yes");
    expect(prompt).toContain("share one working directory");
    expect(prompt).toContain("Review the diff");
    expect(prompt).toContain("before ending your turn");
    expect(prompt).not.toContain(PARENT_CONTEXT_LABEL);
  });

  test("worktree prompt names the isolated checkout", () => {
    const prompt = memberPrompt(
      team,
      member({ worktree: "/worktrees/reviewer" }),
      "Review the diff",
    );
    expect(prompt).toContain("isolated Git worktree");
    expect(prompt).toContain("Your worktree: /worktrees/reviewer");
    expect(prompt).toContain("different checkout");
    expect(prompt).toContain("Commit your work before reporting completion");
    expect(prompt).not.toContain("Shared workspace: yes");
  });

  test("seeded context is labeled and excerpted", () => {
    const prompt = memberPrompt(
      team,
      member(),
      "Review the diff",
      "earlier lead context",
    );
    expect(prompt).toContain(PARENT_CONTEXT_LABEL);
    expect(prompt).toContain("earlier lead context");
  });

  test("schema prompt carries the schema and its heading", () => {
    const schema = {
      type: "object",
      required: ["summary"],
      properties: { summary: { type: "string" } },
    };
    const prompt = memberPrompt(
      team,
      member({ resultSchema: schema }),
      "Return a summary",
    );
    expect(prompt).toContain("Final result schema:");
    expect(prompt).toContain('"summary"');
    expect(prompt).toContain('"required"');
  });
});
