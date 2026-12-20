import { describe, expect, test } from "bun:test";
import {
  TEAM_STATE_LIMITS,
  TEAM_STATE_SCHEMA_VERSION,
  projectTeamState,
} from "../src/state";
import { createTeamRecord } from "../src/store";
import type { TeamMember, TeamMessage, TeamTask } from "../src/types";

function member(
  name: string,
  overrides: Partial<TeamMember> = {},
): TeamMember {
  return {
    name,
    sessionID: `ses_${name}`,
    agent: "general",
    description: `${name} description`,
    status: "running",
    createdAt: 1_000,
    updatedAt: 1_000,
    ...overrides,
  };
}

function task(
  id: string,
  overrides: Partial<TeamTask> = {},
): TeamTask {
  return {
    id,
    generation: "gen1",
    revision: 1,
    subject: `Subject ${id}`,
    description: `Description ${id}`,
    status: "pending",
    blockedBy: [],
    writeScopes: [],
    createdAt: 1_000,
    updatedAt: 1_000,
    ...overrides,
  };
}

function message(
  id: string,
  status: TeamMessage["status"],
): TeamMessage {
  return {
    id,
    from: { sessionID: "ses_lead", name: "lead" },
    to: { sessionID: "ses_worker", name: "worker" },
    text: `secret body ${id}`,
    status,
    createdAt: 1_000,
  };
}

function makeTeam() {
  return createTeamRecord("ses_lead", "Alpha team", 1_000, "gen1", "/tmp/project");
}

describe("projectTeamState", () => {
  test("never carries stored completion payloads into the DTO", () => {
    const team = makeTeam();
    team.members = [
      member("worker", {
        storedResult: {
          value: { summary: "secret-result-value" },
          taskID: "task-1",
          completedAt: 123,
        },
      }),
    ];

    const dto = projectTeamState(team);
    const serialized = JSON.stringify(dto);
    expect(serialized).not.toContain("secret-result-value");
    expect(serialized).not.toContain("storedResult");
    expect(dto.members[0]?.sessionID).toBe("ses_worker");
  });

  test("projects a compact versioned DTO with counts and capacity", () => {
    const team = makeTeam();
    team.members = [
      member("worker", {
        cost: 0.42,
        budgetExceeded: true,
        description: "Implements the feature",
        model: { providerID: "prov", id: "model-1" },
      }),
      member("reviewer", {
        status: "starting",
        agent: "review",
        cost: 0,
      }),
      member("old", { status: "removed" }),
    ];
    team.tasks = [
      task("task-1", {
        status: "in_progress",
        owner: { sessionID: "ses_worker", name: "worker" },
        blockedBy: ["task-2"],
      }),
      task("task-2", { status: "pending" }),
      task("task-3", { status: "completed" }),
      task("task-4", { status: "deleted" }),
    ];
    team.messages = [
      message("msg-1", "queued"),
      message("msg-2", "delivered"),
      message("msg-3", "failed"),
    ];

    const state = projectTeamState(team, { maxMembers: 8 });

    expect(state.schemaVersion).toBe(TEAM_STATE_SCHEMA_VERSION);
    expect(state.teamID).toBe("ses_lead");
    expect(state.generation).toBe("gen1");
    expect(state.title).toBe("Alpha team");
    expect(state.memberCount).toBe(3);
    expect(state.members).toHaveLength(3);
    expect(state.members[0]).toEqual({
      name: "worker",
      sessionID: "ses_worker",
      agent: "general",
      model: { providerID: "prov", id: "model-1" },
      status: "running",
      description: "Implements the feature",
      cost: 0.42,
      budgetExceeded: true,
    });
    expect(state.capacity).toEqual({ running: 2, occupied: 2, limit: 8 });
    expect(state.taskCounts).toEqual({
      total: 3,
      pending: 1,
      in_progress: 1,
      completed: 1,
    });
    // Active tasks sort before pending, which sort before completed.
    expect(state.tasks.map((item) => item.id)).toEqual([
      "task-1",
      "task-2",
      "task-3",
    ]);
    expect(state.tasks[0]).toEqual({
      id: "task-1",
      generation: "gen1",
      subject: "Subject task-1",
      status: "in_progress",
      owner: "worker",
      ownerStatus: "running",
      revision: 1,
      blockedByCount: 1,
      blockedBy: ["task-2"],
    });
    expect(state.messageCounts).toEqual({
      queued: 1,
      delivered: 1,
      failed: 1,
    });
    expect(state.warnings).toEqual([]);
    expect(state.truncated).toEqual({
      members: false,
      tasks: false,
      warnings: false,
    });
  });

  test("never includes task descriptions or message bodies", () => {
    const team = makeTeam();
    team.members = [member("worker")];
    team.tasks = [
      task("task-1", { description: "TOP-SECRET-TASK-BODY" }),
    ];
    team.messages = [message("msg-1", "queued")];

    const serialized = JSON.stringify(projectTeamState(team));
    expect(serialized).not.toContain("TOP-SECRET-TASK-BODY");
    expect(serialized).not.toContain("secret body msg-1");
  });

  test("caps descriptions, blockedBy lists, and marks truncation", () => {
    const team = makeTeam();
    team.title = "T".repeat(TEAM_STATE_LIMITS.title + 20);
    team.members = [
      member("worker", {
        description: "D".repeat(TEAM_STATE_LIMITS.description + 20),
        name: "N".repeat(TEAM_STATE_LIMITS.name + 20),
        agent: "A".repeat(TEAM_STATE_LIMITS.name + 20),
      }),
    ];
    team.tasks = [
      task("task-1", {
        subject: "S".repeat(TEAM_STATE_LIMITS.subject + 20),
        blockedBy: Array.from(
          { length: TEAM_STATE_LIMITS.blockedBy + 5 },
          (_, index) => `task-${index + 10}`,
        ),
      }),
    ];

    const state = projectTeamState(team);

    expect(state.title).toHaveLength(TEAM_STATE_LIMITS.title);
    expect(state.members[0]!.description).toHaveLength(
      TEAM_STATE_LIMITS.description,
    );
    expect(state.members[0]!.descriptionTruncated).toBe(true);
    expect(state.members[0]!.name).toHaveLength(TEAM_STATE_LIMITS.name);
    expect(state.members[0]!.agent).toHaveLength(TEAM_STATE_LIMITS.name);
    const projectedTask = state.tasks[0]!;
    expect(projectedTask.subject).toHaveLength(TEAM_STATE_LIMITS.subject);
    expect(projectedTask.subjectTruncated).toBe(true);
    expect(projectedTask.blockedByCount).toBe(
      TEAM_STATE_LIMITS.blockedBy + 5,
    );
    expect(projectedTask.blockedBy).toHaveLength(TEAM_STATE_LIMITS.blockedBy);
  });

  test("bounds members, tasks, and warnings", () => {
    const team = makeTeam();
    team.members = Array.from(
      { length: TEAM_STATE_LIMITS.members + 3 },
      (_, index) => member(`member${index}`),
    );
    team.tasks = Array.from(
      { length: TEAM_STATE_LIMITS.tasks + 3 },
      (_, index) =>
        task(`task-${index + 1}`, {
          status: index < 21 ? "in_progress" : "pending",
          writeScopes: ["src/shared"],
        }),
    );

    const state = projectTeamState(team);

    expect(state.memberCount).toBe(TEAM_STATE_LIMITS.members + 3);
    expect(state.members).toHaveLength(TEAM_STATE_LIMITS.members);
    expect(state.truncated.members).toBe(true);
    expect(state.taskCounts.total).toBe(TEAM_STATE_LIMITS.tasks + 3);
    expect(state.tasks).toHaveLength(TEAM_STATE_LIMITS.tasks);
    expect(state.truncated.tasks).toBe(true);
    // Active tasks must survive the task cap even though they were first here.
    expect(state.tasks.slice(0, 2).map((item) => item.id)).toEqual([
      "task-1",
      "task-2",
    ]);
    expect(state.warnings).toHaveLength(TEAM_STATE_LIMITS.warnings);
    expect(state.truncated.warnings).toBe(true);
    expect(state.warnings[0]!.taskA).toBe("task-1");
    expect(state.warnings[0]!.taskB).toBe("task-2");
    expect(state.warnings[0]!.scopes).toEqual(["src/shared"]);
    expect(JSON.stringify(state).length).toBeLessThan(64_000);
  });

  test("keeps active members ahead of removed tombstones at the cap", () => {
    const team = makeTeam();
    team.members = [
      ...Array.from({ length: TEAM_STATE_LIMITS.members }, (_, index) =>
        member(`old${index}`, { status: "removed" }),
      ),
      member("active", { status: "running" }),
    ];

    const state = projectTeamState(team);

    expect(state.memberCount).toBe(TEAM_STATE_LIMITS.members + 1);
    expect(state.members).toHaveLength(TEAM_STATE_LIMITS.members);
    expect(state.members[0]?.name).toBe("active");
    expect(state.truncated.members).toBe(true);
  });

  test("reports in-progress write-scope overlaps as warnings", () => {
    const team = makeTeam();
    team.tasks = [
      task("task-1", {
        status: "in_progress",
        writeScopes: ["src/app"],
      }),
      task("task-2", {
        status: "in_progress",
        writeScopes: ["src/app/components"],
      }),
      task("task-3", {
        status: "completed",
        writeScopes: ["src/app"],
      }),
    ];

    const state = projectTeamState(team);

    expect(state.warnings).toEqual([
      {
        taskA: "task-1",
        taskB: "task-2",
        scopes: ["src/app"],
      },
    ]);
  });

  test("budgetExceeded is computed live when a cap is provided", () => {
    const team = makeTeam();
    team.members = [
      member("over", { cost: 0.05 }),
      member("flagged", { cost: 0.001, budgetExceeded: true }),
    ];

    const withCap = projectTeamState(team, { maxMemberCostUsd: 0.01 });
    expect(
      withCap.members.find((m) => m.name === "over")?.budgetExceeded,
    ).toBe(true);
    // Raised/raised-equivalent cap: persisted flag no longer matches live cost.
    expect(
      withCap.members.find((m) => m.name === "flagged")?.budgetExceeded,
    ).toBeUndefined();

    const withoutCap = projectTeamState(team);
    expect(
      withoutCap.members.find((m) => m.name === "over")?.budgetExceeded,
    ).toBeUndefined();
    expect(
      withoutCap.members.find((m) => m.name === "flagged")?.budgetExceeded,
    ).toBe(true);
  });

  test("projects team budget totals including removed members and provided caps", () => {
    const team = makeTeam();
    team.members = [
      member("worker", {
        cost: 0.25,
        tokens: {
          input: 100,
          output: 50,
          reasoning: 25,
          cacheRead: 10,
          cacheWrite: 5,
        }, // 190 tokens
      }),
      member("gone", {
        status: "removed",
        cost: 0.5,
        tokens: {
          input: 300,
          output: 10,
          reasoning: 0,
          cacheRead: 0,
          cacheWrite: 0,
        }, // 310 tokens
      }),
    ];

    const noCaps = projectTeamState(team);
    expect(noCaps.budget).toEqual({
      cost: 0.75,
      tokens: 500,
      maxCostUsd: null,
      maxTokens: null,
      exceeded: false,
    });

    const capped = projectTeamState(team, {
      maxTeamCostUsd: 0.75,
      maxTeamTokens: 10_000,
      maxMemberTokens: 200,
    });
    expect(capped.budget).toEqual({
      cost: 0.75,
      tokens: 500,
      maxCostUsd: 0.75,
      maxTokens: 10_000,
      exceeded: true,
    });
    // 190 tokens is under the 200-token member cap: the team cap does not
    // flag individual members.
    expect(
      capped.members.find((m) => m.name === "worker")?.budgetExceeded,
    ).toBeUndefined();

    const memberTokenCap = projectTeamState(team, { maxMemberTokens: 190 });
    expect(
      memberTokenCap.members.find((m) => m.name === "worker")
        ?.budgetExceeded,
    ).toBe(true);
  });

  test("includes retired usage from evicted tombstones in team budget totals", () => {
    const team = makeTeam();
    team.retiredUsage = { cost: 0.1, tokens: 200 };
    team.members = [
      member("worker", {
        cost: 0.25,
        tokens: {
          input: 100,
          output: 0,
          reasoning: 0,
          cacheRead: 0,
          cacheWrite: 0,
        },
      }),
    ];

    const state = projectTeamState(team, {
      maxTeamCostUsd: 0.35,
      maxTeamTokens: 250,
    });

    expect(state.budget?.tokens).toBe(300);
    expect(state.budget?.cost).toBeCloseTo(0.35, 6);
    expect(state.budget?.maxCostUsd).toBe(0.35);
    expect(state.budget?.maxTokens).toBe(250);
    expect(state.budget?.exceeded).toBe(true);

    // Without provided caps the totals still include retired usage.
    const uncapped = projectTeamState(team);
    expect(uncapped.budget?.tokens).toBe(300);
    expect(uncapped.budget?.cost).toBeCloseTo(0.35, 6);
    expect(uncapped.budget?.exceeded).toBe(false);
  });

  test("capacity limit is optional and does not affect running count", () => {
    const team = makeTeam();
    team.members = [member("worker")];

    expect(projectTeamState(team).capacity).toEqual({ running: 1, occupied: 1, limit: null });
  });

  test("projects task liveness annotations including stale owners", () => {
    const team = makeTeam();
    team.members = [
      member("worker", { status: "inactive" }),
      member("runner", { status: "running" }),
    ];
    team.tasks = [
      task("task-1", {
        status: "in_progress",
        owner: { sessionID: "ses_worker", name: "worker" },
        claimedAt: 500,
      }),
      task("task-2", {
        status: "in_progress",
        owner: { sessionID: "ses_runner", name: "runner" },
        claimedAt: 600,
      }),
      task("task-3", {
        status: "in_progress",
        owner: { sessionID: "ses_lead", name: "lead" },
      }),
      task("task-4", {
        status: "pending",
        owner: { sessionID: "ses_missing", name: "ghost" },
      }),
    ];

    const state = projectTeamState(team);
    const byId = (id: string) => state.tasks.find((item) => item.id === id);

    expect(byId("task-1")).toMatchObject({
      owner: "worker",
      ownerStatus: "inactive",
      stale: true,
      claimedAt: 500,
    });
    expect(byId("task-2")).toMatchObject({
      owner: "runner",
      ownerStatus: "running",
      claimedAt: 600,
    });
    expect(byId("task-2")?.stale).toBeUndefined();
    expect(byId("task-3")?.stale).toBeUndefined();
    expect(byId("task-3")?.ownerStatus).toBeUndefined();
    expect(byId("task-4")?.stale).toBeUndefined();
  });
});
