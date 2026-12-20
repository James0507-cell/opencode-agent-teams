import { describe, expect, test } from "bun:test";
import {
  createTask,
  dependenciesSatisfied,
  findTask,
  pruneDeletedTasks,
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
      createTask(team, { subject: "A", writeScopes: ["C:secret"] }, 4, 10),
    ).toThrow(TeamError);
    expect(() =>
      createTask(team, { subject: "A", writeScopes: ["~/secret"] }, 5, 10),
    ).toThrow(TeamError);
    expect(() =>
      createTask(
        team,
        { subject: "A", writeScopes: ["a".repeat(513)] },
        6,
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
        7,
        10,
      ),
    ).toThrow(TeamError);
  });

  test("canonicalizes scopes and compares them by path segment", () => {
    const team = setup();
    const first = createTask(
      team,
      { subject: "A", writeScopes: ["src//auth", "./src/./auth"] },
      2,
      10,
    );
    const second = createTask(
      team,
      { subject: "B", writeScopes: ["src/authz"] },
      3,
      10,
    );
    const third = createTask(
      team,
      { subject: "C", writeScopes: ["src/auth/login"] },
      4,
      10,
    );
    expect(first.writeScopes).toEqual(["src/auth"]);
    // Pending pairs warn too (before either is claimed).
    expect(writeScopeWarnings(team)).toEqual([
      { taskA: "task-1", taskB: "task-3", scopes: ["src/auth"] },
    ]);

    updateTask(team, { id: first.id, revision: 1, action: "claim" }, reviewer, 5);
    updateTask(team, { id: second.id, revision: 1, action: "claim" }, reviewer, 6);
    expect(writeScopeWarnings(team)).toEqual([
      { taskA: "task-1", taskB: "task-3", scopes: ["src/auth"] },
    ]);

    updateTask(team, { id: third.id, revision: 1, action: "claim" }, reviewer, 7);
    expect(writeScopeWarnings(team)).toEqual([
      { taskA: "task-1", taskB: "task-3", scopes: ["src/auth"] },
    ]);
  });

  test("rejects deleting a task that others depend on", () => {
    const team = setup();
    const one = createTask(team, { subject: "A" }, 2, 10);
    const two = createTask(
      team,
      { subject: "B", blockedBy: [one.id] },
      3,
      10,
    );
    updateTask(team, { id: one.id, revision: 1, action: "claim" }, reviewer, 4);
    updateTask(team, { id: one.id, revision: 2, action: "complete" }, reviewer, 5);

    expect(() =>
      updateTask(team, { id: one.id, revision: 3, action: "delete" }, lead, 6),
    ).toThrow(TeamError);
    updateTask(team, { id: two.id, revision: 1, action: "edit", blockedBy: [] }, lead, 7);
    const deleted = updateTask(
      team,
      { id: one.id, revision: 3, action: "delete" },
      lead,
      8,
    );
    expect(deleted.status).toBe("deleted");
  });

  test("blocks completion when dependencies are unmet; reassignment pre-assigns pending", () => {
    const team = setup();
    const one = createTask(team, { subject: "A" }, 2, 10);
    const two = createTask(
      team,
      { subject: "B", blockedBy: [one.id] },
      3,
      10,
    );
    updateTask(team, { id: one.id, revision: 1, action: "claim" }, reviewer, 4);
    updateTask(team, { id: one.id, revision: 2, action: "complete" }, reviewer, 5);
    updateTask(team, { id: two.id, revision: 1, action: "claim" }, reviewer, 6);

    // Simulate a dependency becoming incomplete after the claim.
    one.status = "pending";
    expect(() =>
      updateTask(team, { id: two.id, revision: 2, action: "complete" }, reviewer, 7),
    ).toThrow(TeamError);

    one.status = "completed";
    const three = createTask(
      team,
      { subject: "C", blockedBy: [two.id] },
      8,
      10,
    );
    // Reassigning a blocked task pre-assigns it: owner recorded, still
    // pending (not claimable) until the blocker completes.
    const preassigned = updateTask(
      team,
      { id: three.id, revision: 1, action: "reassign", owner: "reviewer" },
      lead,
      9,
    );
    expect(preassigned.status).toBe("pending");
    expect(preassigned.owner?.name).toBe("reviewer");
    expect(preassigned.revision).toBe(2);

    updateTask(team, { id: two.id, revision: 2, action: "complete" }, reviewer, 10);
    const claimed = updateTask(
      team,
      { id: three.id, revision: 2, action: "claim" },
      reviewer,
      11,
    );
    expect(claimed.status).toBe("in_progress");
  });

  test("rejects reopening a task with an active dependent", () => {
    const team = setup();
    const one = createTask(team, { subject: "A" }, 2, 10);
    const two = createTask(
      team,
      { subject: "B", blockedBy: [one.id] },
      3,
      10,
    );
    updateTask(team, { id: one.id, revision: 1, action: "claim" }, reviewer, 4);
    updateTask(team, { id: one.id, revision: 2, action: "complete" }, reviewer, 5);
    updateTask(team, { id: two.id, revision: 1, action: "claim" }, reviewer, 6);

    expect(() =>
      updateTask(team, { id: one.id, revision: 3, action: "reopen" }, reviewer, 7),
    ).toThrow(TeamError);
  });

  test("rejects invalid completed-task dependencies and completed dependents", () => {
    const team = setup();
    const one = createTask(team, { subject: "A" }, 2, 10);
    const two = createTask(
      team,
      { subject: "B", blockedBy: [one.id] },
      3,
      10,
    );
    updateTask(team, { id: one.id, revision: 1, action: "claim" }, reviewer, 4);
    updateTask(team, { id: one.id, revision: 2, action: "complete" }, reviewer, 5);
    updateTask(team, { id: two.id, revision: 1, action: "claim" }, reviewer, 6);
    updateTask(team, { id: two.id, revision: 2, action: "complete" }, reviewer, 7);

    const pending = createTask(team, { subject: "C" }, 8, 10);
    expect(() =>
      updateTask(
        team,
        {
          id: one.id,
          revision: 3,
          action: "edit",
          blockedBy: [pending.id],
        },
        lead,
        9,
      ),
    ).toThrow(TeamError);

    expect(() =>
      updateTask(team, { id: one.id, revision: 3, action: "reopen" }, lead, 10),
    ).toThrow(TeamError);
  });

  test("rejects stale task generation", () => {
    const team = setup();
    const task = createTask(team, { subject: "A" }, 2, 10);
    expect(task.generation).toBe(team.generation);
    expect(() =>
      updateTask(
        team,
        {
          id: task.id,
          generation: "other-generation",
          revision: 1,
          action: "claim",
        },
        reviewer,
        3,
      ),
    ).toThrow(TeamError);
  });

  test("a failed edit does not half-mutate the task", () => {
    const team = setup();
    const task = createTask(team, { subject: "A" }, 2, 10);
    expect(() =>
      updateTask(
        team,
        {
          id: task.id,
          revision: 1,
          action: "edit",
          subject: "Changed",
          description: "Changed too",
          writeScopes: ["/absolute/bad"],
        },
        lead,
        3,
      ),
    ).toThrow(TeamError);
    const after = findTask(team, task.id)!;
    expect(after.subject).toBe("A");
    expect(after.description).toBe("");
    expect(after.writeScopes).toEqual([]);
    expect(after.revision).toBe(1);
  });

  test("reopening a deleted task reports TASK_DELETED", () => {
    const team = setup();
    const task = createTask(team, { subject: "A" }, 2, 10);
    updateTask(team, { id: task.id, revision: 1, action: "claim" }, reviewer, 3);
    updateTask(team, { id: task.id, revision: 2, action: "delete" }, reviewer, 4);
    expect(() =>
      updateTask(team, { id: task.id, revision: 3, action: "reopen" }, lead, 5),
    ).toThrow(
      expect.objectContaining({ code: "TASK_DELETED" }),
    );
  });

  test("creator may edit/delete an unowned pending task; others may not", () => {
    const team = setup();
    const other: Actor = {
      sessionID: "ses_other",
      name: "other",
      isLead: false,
    };
    const task = createTask(team, { subject: "A" }, 2, 10, reviewer);
    expect(task.createdBy?.name).toBe("reviewer");
    expect(() =>
      updateTask(
        team,
        { id: task.id, revision: 1, action: "edit", subject: "Hijack" },
        other,
        3,
      ),
    ).toThrow(TeamError);
    const edited = updateTask(
      team,
      { id: task.id, revision: 1, action: "edit", subject: "Renamed" },
      reviewer,
      4,
    );
    expect(edited.subject).toBe("Renamed");
    const deleted = updateTask(
      team,
      { id: task.id, revision: 2, action: "delete" },
      reviewer,
      5,
    );
    expect(deleted.status).toBe("deleted");
  });

  test("records completion attribution and clears it on reopen", () => {
    const team = setup();
    const task = createTask(team, { subject: "A" }, 2, 10);
    updateTask(team, { id: task.id, revision: 1, action: "claim" }, reviewer, 3);
    const completed = updateTask(
      team,
      { id: task.id, revision: 2, action: "complete" },
      lead,
      4,
    );
    expect(completed.completedBy?.name).toBe("lead");
    expect(completed.completedAt).toBe(4);
    const reopened = updateTask(
      team,
      { id: task.id, revision: 3, action: "reopen" },
      lead,
      5,
    );
    expect(reopened.completedBy).toBeUndefined();
    expect(reopened.completedAt).toBeUndefined();
  });

  test("only the pre-assigned owner (or lead) may claim an owned pending task", () => {
    const team = setup();
    const other: Actor = {
      sessionID: "ses_other",
      name: "other",
      isLead: false,
    };
    const task = createTask(team, { subject: "A", owner: "reviewer" }, 2, 10);
    expect(task.owner?.name).toBe("reviewer");
    expect(task.status).toBe("pending");
    expect(() =>
      updateTask(team, { id: task.id, revision: 1, action: "claim" }, other, 3),
    ).toThrow(TeamError);
    const claimed = updateTask(
      team,
      { id: task.id, revision: 1, action: "claim" },
      reviewer,
      4,
    );
    expect(claimed.status).toBe("in_progress");
  });

  test("tracks claimedAt from claim/reassign until the task leaves in_progress", () => {
    const team = setup();
    const task = createTask(team, { subject: "A" }, 2, 10);
    expect(task.claimedAt).toBeUndefined();

    const claimed = updateTask(
      team,
      { id: task.id, revision: 1, action: "claim" },
      reviewer,
      5,
    );
    expect(claimed.claimedAt).toBe(5);

    const released = updateTask(
      team,
      { id: task.id, revision: claimed.revision, action: "release" },
      reviewer,
      6,
    );
    expect(released.claimedAt).toBeUndefined();

    const reassigned = updateTask(
      team,
      {
        id: task.id,
        revision: released.revision,
        action: "reassign",
        owner: "reviewer",
      },
      lead,
      7,
    );
    expect(reassigned.status).toBe("in_progress");
    expect(reassigned.claimedAt).toBe(7);

    const completed = updateTask(
      team,
      { id: task.id, revision: reassigned.revision, action: "complete" },
      reviewer,
      8,
    );
    expect(completed.claimedAt).toBeUndefined();

    const reopened = updateTask(
      team,
      { id: task.id, revision: completed.revision, action: "reopen" },
      lead,
      9,
    );
    expect(reopened.claimedAt).toBeUndefined();

    const claimedAgain = updateTask(
      team,
      { id: task.id, revision: reopened.revision, action: "claim" },
      reviewer,
      10,
    );
    expect(claimedAgain.claimedAt).toBe(10);

    const deleted = updateTask(
      team,
      { id: task.id, revision: claimedAgain.revision, action: "delete" },
      reviewer,
      11,
    );
    expect(deleted.claimedAt).toBeUndefined();

    // Reassigning a blocked task leaves it pending with no claim time.
    const blocker = createTask(team, { subject: "blocker" }, 20, 10);
    const blocked = createTask(
      team,
      { subject: "blocked", blockedBy: [blocker.id] },
      21,
      10,
    );
    const pendingReassign = updateTask(
      team,
      { id: blocked.id, revision: 1, action: "reassign", owner: "reviewer" },
      lead,
      22,
    );
    expect(pendingReassign.status).toBe("pending");
    expect(pendingReassign.claimedAt).toBeUndefined();
  });

  test("reassigning to a failed member is rejected", () => {
    const team = setup();
    team.members.push({
      name: "broken",
      sessionID: "ses_broken",
      agent: "general",
      description: "broken",
      status: "failed",
      createdAt: 1,
      updatedAt: 1,
    });
    const task = createTask(team, { subject: "A" }, 2, 10);
    expect(() =>
      updateTask(
        team,
        { id: task.id, revision: 1, action: "reassign", owner: "broken" },
        lead,
        3,
      ),
    ).toThrow(TeamError);
    expect(() =>
      createTask(team, { subject: "B", owner: "broken" }, 4, 10, lead),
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

  test("deleted-task eviction removes the oldest deletions by time, not creation order", () => {
    const team = setup();
    const first = createTask(team, { subject: "first" }, 10, 1_000);
    for (let index = 0; index < 100; index += 1) {
      const task = createTask(team, { subject: `older-${index}` }, 1_000 + index, 1_000);
      updateTask(
        team,
        { id: task.id, revision: 1, action: "delete" },
        lead,
        2_000 + index,
      );
    }
    // The first-created task is deleted last: its tombstone is the newest.
    updateTask(team, { id: first.id, revision: 1, action: "delete" }, lead, 5_000);
    expect(team.tasks.filter((task) => task.status === "deleted")).toHaveLength(
      101,
    );

    expect(pruneDeletedTasks(team)).toBe(true);

    const ids = team.tasks.map((task) => task.id);
    expect(ids).toContain("task-1");
    expect(ids).not.toContain("task-2");
    expect(ids).toHaveLength(100);
  });
});
