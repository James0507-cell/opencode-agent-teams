import { describe, expect, test } from "bun:test";
import {
  createTask,
  dependenciesSatisfied,
  findTask,
  updateTask,
  visibleTasks,
  writeScopeWarnings,
} from "../src/task-board";
import { createTeamRecord } from "../src/store";
import { TeamError, type Actor } from "../src/types";

const lead: Actor = { sessionID: "ses_lead", name: "lead", isLead: true };
const reviewer: Actor = {
  sessionID: "ses_reviewer",
  name: "reviewer",
  isLead: false,
};

function setup() {
  const team = createTeamRecord("ses_lead", "Test team", 1);
  team.members.push({
    name: "reviewer",
    sessionID: "ses_reviewer",
    agent: "general",
    description: "reviewer",
    status: "running",
    createdAt: 1,
    updatedAt: 1,
  });
  return team;
}

describe("task board", () => {
  test("creates incremental task IDs with revision 1", () => {
    const team = setup();
    const one = createTask(team, { subject: "First" }, 2, 10);
    const two = createTask(team, { subject: "Second" }, 3, 10);
    expect(one.id).toBe("task-1");
    expect(one.revision).toBe(1);
    expect(two.id).toBe("task-2");
    expect(team.tasks).toHaveLength(2);
  });

  test("rejects missing and cyclic dependencies", () => {
    const team = setup();
    expect(() =>
      createTask(team, { subject: "A", blockedBy: ["task-404"] }, 2, 10),
    ).toThrow(TeamError);

    const one = createTask(team, { subject: "A" }, 3, 10);
    const two = createTask(team, { subject: "B", blockedBy: [one.id] }, 4, 10);
    expect(() =>
      updateTask(
        team,
        { id: one.id, revision: 1, action: "edit", blockedBy: [two.id] },
        lead,
        5,
      ),
    ).toThrow(TeamError);
  });

  test("blocks a claim until dependencies complete", () => {
    const team = setup();
    const one = createTask(team, { subject: "A" }, 2, 10);
    const two = createTask(
      team,
      { subject: "B", blockedBy: [one.id] },
      3,
      10,
    );

    expect(() =>
      updateTask(team, { id: two.id, revision: 1, action: "claim" }, reviewer, 4),
    ).toThrow(TeamError);

    updateTask(team, { id: one.id, revision: 1, action: "claim" }, reviewer, 5);
    updateTask(team, { id: one.id, revision: 2, action: "complete" }, reviewer, 6);
    expect(dependenciesSatisfied(two, team.tasks)).toBe(true);

    const claimed = updateTask(
      team,
      { id: two.id, revision: 1, action: "claim" },
      reviewer,
      7,
    );
    expect(claimed.status).toBe("in_progress");
    expect(claimed.owner?.name).toBe("reviewer");
  });

  test("rejects stale revisions", () => {
    const team = setup();
    const task = createTask(team, { subject: "A" }, 2, 10);
    updateTask(team, { id: task.id, revision: 1, action: "claim" }, reviewer, 3);
    expect(() =>
      updateTask(team, { id: task.id, revision: 1, action: "complete" }, reviewer, 4),
    ).toThrow(TeamError);
  });

  test("reassigns only through the lead and preserves the new owner", () => {
    const team = setup();
    const task = createTask(team, { subject: "A" }, 2, 10);
    expect(() =>
      updateTask(
        team,
        { id: task.id, revision: 1, action: "reassign", owner: "reviewer" },
        reviewer,
        3,
      ),
    ).toThrow(TeamError);

    const reassigned = updateTask(
      team,
      { id: task.id, revision: 1, action: "reassign", owner: "reviewer" },
      lead,
      4,
    );
    expect(reassigned.status).toBe("in_progress");
    expect(reassigned.owner).toEqual({
      sessionID: "ses_reviewer",
      name: "reviewer",
    });
  });

  test("normalizes write scopes and warns on overlap", () => {
    const team = setup();
    const one = createTask(
      team,
      { subject: "A", writeScopes: ["./src/auth"] },
      2,
      10,
    );
    const two = createTask(
      team,
      { subject: "B", writeScopes: ["src/auth/login"] },
      3,
      10,
    );
    expect(one.writeScopes).toEqual(["src/auth"]);
    updateTask(team, { id: one.id, revision: 1, action: "claim" }, reviewer, 4);
    updateTask(team, { id: two.id, revision: 1, action: "claim" }, lead, 5);
    const warnings = writeScopeWarnings(team);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]?.scopes).toEqual(["src/auth"]);
  });

  test("rejects absolute and parent-relative scopes", () => {
    const team = setup();
    expect(() =>
      createTask(team, { subject: "A", writeScopes: ["/etc/passwd"] }, 2, 10),
    ).toThrow(TeamError);
    expect(() =>
      createTask(team, { subject: "A", writeScopes: ["../secret"] }, 3, 10),
    ).toThrow(TeamError);
    expect(() =>
      createTask(
        team,
        { subject: "A", writeScopes: ["a".repeat(513)] },
        4,
        10,
      ),
    ).toThrow(TeamError);
    expect(() =>
      createTask(
        team,
        {
          subject: "A",
          writeScopes: Array.from({ length: 51 }, (_, index) => `src/${index}`),
        },
        5,
        10,
      ),
    ).toThrow(TeamError);
  });

  test("enforces the active task limit and hides deleted tasks", () => {
    const team = setup();
    createTask(team, { subject: "A" }, 2, 1);
    expect(() => createTask(team, { subject: "B" }, 3, 1)).toThrow(TeamError);

    const task = findTask(team, "task-1");
    expect(task).toBeDefined();
    updateTask(team, { id: task!.id, revision: 1, action: "delete" }, lead, 4);
    expect(visibleTasks(team)).toHaveLength(0);
    createTask(team, { subject: "C" }, 5, 1);
    expect(team.tasks).toHaveLength(2);
  });
});
