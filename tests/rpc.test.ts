import { describe, expect, test } from "bun:test";
import {
  TeamStateOutputStandard,
  createTeamStateHandler,
} from "../src/rpc";
import { MemoryTeamStore, createTeamRecord } from "../src/store";
import type { TeamMember } from "../src/types";

function member(name: string): TeamMember {
  return {
    name,
    sessionID: `ses_${name}`,
    agent: "general",
    description: `${name} description`,
    status: "running",
    createdAt: 1_000,
    updatedAt: 1_000,
  };
}

describe("team state RPC handler", () => {
  test("returns a versioned projection for an existing team", async () => {
    const store = new MemoryTeamStore();
    const team = createTeamRecord(
      "ses_lead",
      "Alpha team",
      1_000,
      "gen1",
      "/tmp/project",
    );
    team.members = [member("worker"), member("reviewer")];
    team.tasks.push({
      id: "task-1",
      generation: "gen1",
      revision: 2,
      subject: "Build the thing",
      description: "Not exposed over RPC",
      status: "in_progress",
      owner: { sessionID: "ses_worker", name: "worker" },
      blockedBy: [],
      writeScopes: [],
      createdAt: 1_000,
      updatedAt: 1_000,
    });
    await store.put(team);

    const handler = createTeamStateHandler(store, { maxMembers: 8 });
    const result = await handler({ teamID: "ses_lead" });

    expect(result.found).toBe(true);
    expect(result.state).toBeDefined();
    expect(result.state!.schemaVersion).toBe(1);
    expect(result.state!.teamID).toBe("ses_lead");
    expect(result.state!.title).toBe("Alpha team");
    expect(result.state!.members.map((item) => item.name)).toEqual([
      "worker",
      "reviewer",
    ]);
    expect(result.state!.capacity).toEqual({ running: 2, limit: 8 });
    expect(result.state!.taskCounts).toEqual({
      total: 1,
      pending: 0,
      in_progress: 1,
      completed: 0,
    });
    expect(result.state!.tasks[0]!.owner).toBe("worker");
  });

  test("returns found:false for a session without a team", async () => {
    const store = new MemoryTeamStore();
    const handler = createTeamStateHandler(store, { maxMembers: 8 });

    const result = await handler({ teamID: "ses_missing" });

    expect(result).toEqual({ found: false });
    expect(result.state).toBeUndefined();
  });

  test("does not create or mutate a team while reading", async () => {
    const store = new MemoryTeamStore();
    const team = createTeamRecord("ses_lead", "Alpha team", 1_000, "gen1");
    team.members = [member("worker")];
    await store.put(team);
    const before = await store.get("ses_lead");

    const handler = createTeamStateHandler(store, { maxMembers: 4 });
    await handler({ teamID: "ses_lead" });
    await handler({ teamID: "ses_missing" });
    const after = await store.get("ses_lead");

    expect(after).toEqual(before);
    expect(await store.get("ses_missing")).toBeUndefined();
    expect(await store.list()).toHaveLength(1);
  });

  test("output validates against the published Standard Schema", async () => {
    const store = new MemoryTeamStore();
    const team = createTeamRecord("ses_lead", "Alpha team", 1_000, "gen1");
    team.members = [member("worker")];
    team.tasks.push({
      id: "task-1",
      generation: "gen1",
      revision: 1,
      subject: "Task",
      description: "",
      status: "pending",
      blockedBy: ["task-2"],
      writeScopes: [],
      createdAt: 1_000,
      updatedAt: 1_000,
    });
    await store.put(team);

    const handler = createTeamStateHandler(store, { maxMembers: 8 });
    const result = await handler({ teamID: "ses_lead" });

    const validation = await TeamStateOutputStandard["~standard"].validate(
      result,
    );
    if (validation.issues) {
      throw new Error(JSON.stringify(validation.issues));
    }
    expect(validation.value).toEqual(result);
  });

  test("passes the full DTO shape through the Standard Schema", async () => {
    const store = new MemoryTeamStore();
    const team = createTeamRecord("ses_lead", "Alpha team", 1_000, "gen1");
    team.members = [
      member("worker"),
      member("reviewer"),
    ];
    await store.put(team);

    const handler = createTeamStateHandler(store);
    const result = await handler({ teamID: "ses_lead" });
    const validation = await TeamStateOutputStandard["~standard"].validate(
      result,
    );

    if (validation.issues) {
      throw new Error(JSON.stringify(validation.issues));
    }
    expect(result.state!.capacity.limit).toBeNull();
  });
});
