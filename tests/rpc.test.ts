import { describe, expect, test } from "bun:test";
import { DEFAULT_CONFIG } from "../src/config";
import {
  TeamActionOutputStandard,
  TeamStateOutputStandard,
  createTeamRpcHandlers,
  createTeamStateHandler,
} from "../src/rpc";
import { TeamService } from "../src/service";
import { MemoryTeamStore, createTeamRecord } from "../src/store";
import { TeamError, type TeamMember } from "../src/types";
import { FakeRuntime } from "./helpers/fake-runtime";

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

describe("team state RPC handler", () => {
  test("threads the cost cap into live budget computation", async () => {
    const store = new MemoryTeamStore();
    const team = createTeamRecord("ses_lead", "Alpha team", 1_000, "gen1");
    team.members = [
      {
        name: "worker",
        sessionID: "ses_worker",
        agent: "general",
        description: "worker",
        status: "running",
        createdAt: 1_000,
        updatedAt: 1_000,
        cost: 0.05,
      },
    ];
    await store.put(team);

    const capped = createTeamStateHandler(store, {
      maxMembers: 8,
      maxMemberCostUsd: 0.01,
    });
    const withCap = await capped({ teamID: "ses_lead" });
    expect(withCap.state?.members[0]?.budgetExceeded).toBe(true);

    const uncapped = createTeamStateHandler(store, { maxMembers: 8 });
    const withoutCap = await uncapped({ teamID: "ses_lead" });
    expect(withoutCap.state?.members[0]?.budgetExceeded).toBeUndefined();
  });

  test("threads team and token caps into the budget projection", async () => {
    const store = new MemoryTeamStore();
    const team = createTeamRecord("ses_lead", "Alpha team", 1_000, "gen1");
    team.members = [
      {
        name: "worker",
        sessionID: "ses_worker",
        agent: "general",
        description: "worker",
        status: "running",
        createdAt: 1_000,
        updatedAt: 1_000,
        tokens: {
          input: 500,
          output: 100,
          reasoning: 0,
          cacheRead: 0,
          cacheWrite: 0,
        },
      },
    ];
    await store.put(team);

    const handler = createTeamStateHandler(store, {
      maxMembers: 8,
      maxMemberTokens: 600,
      maxTeamTokens: 1_000,
      maxTeamCostUsd: 1,
    });
    const result = await handler({ teamID: "ses_lead" });

    expect(result.state?.members[0]?.budgetExceeded).toBe(true);
    expect(result.state?.budget).toEqual({
      cost: 0,
      tokens: 600,
      maxCostUsd: 1,
      maxTokens: 1_000,
      exceeded: false,
    });
    const validation =
      await TeamStateOutputStandard["~standard"].validate(result);
    if (validation.issues) throw new Error(JSON.stringify(validation.issues));

    const teamBudgetHit = createTeamStateHandler(store, {
      maxMembers: 8,
      maxTeamTokens: 600,
    });
    const hit = await teamBudgetHit({ teamID: "ses_lead" });
    expect(hit.state?.budget?.exceeded).toBe(true);
  });

  test("returns a versioned projection for an existing team", async () => {
    const store = new MemoryTeamStore();
    const team = createTeamRecord(
      "ses_lead",
      "Alpha team",
      1_000,
      "gen1",
      "/tmp/project",
    );
    team.members = [
      member("worker", { model: { providerID: "prov", id: "model-1" } }),
      member("reviewer"),
    ];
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
    expect(result.state!.capacity).toEqual({ running: 2, occupied: 2, limit: 8 });
    expect(result.state!.members[0]?.model).toEqual({
      providerID: "prov",
      id: "model-1",
    });
    expect(result.state!.members[1]?.model).toBeUndefined();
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

describe("team control RPC handlers", () => {
  const setup = () => {
    const runtime = new FakeRuntime();
    const store = new MemoryTeamStore();
    const service = new TeamService({
      store,
      runtime,
      config: { ...DEFAULT_CONFIG, maxMembers: 4 },
      now: () => 100,
      newGeneration: () => "gen-1",
    });
    const handlers = createTeamRpcHandlers(store, service, { maxMembers: 4 });
    return { runtime, store, service, handlers };
  };

  test("interrupts a member and returns the refreshed state", async () => {
    const { runtime, service, handlers } = setup();
    await service.spawn("ses_lead", { name: "worker", task: "Work" });

    const result = await handlers.interrupt({
      teamID: "ses_lead",
      name: "worker",
      generation: "gen-1",
    });

    expect(result.interrupted).toBe(true);
    expect(result.found).toBe(true);
    expect(result.state?.members[0]?.status).toBe("inactive");
    expect(runtime.interrupts).toContain("ses_child_1");
  });

  test("destructive RPC actions assert team permissions when provided", async () => {
    const { runtime, store, service } = setup();
    await service.spawn("ses_lead", { name: "worker", task: "Work" });

    const calls: Array<{
      sessionID: string;
      action: string;
      resources: string[];
      metadata?: Record<string, unknown>;
    }> = [];
    const denying = {
      assert: async (input: (typeof calls)[number]) => {
        calls.push(input);
        throw new Error("denied by policy");
      },
    };
    const guarded = createTeamRpcHandlers(store, service, {
      maxMembers: 4,
      permission: denying as never,
    });

    await expect(
      guarded.interrupt({ teamID: "ses_lead", name: "worker", generation: "gen-1" }),
    ).rejects.toThrow("denied by policy");
    expect(runtime.interrupts).toEqual([]);
    await expect(
      guarded.remove({ teamID: "ses_lead", name: "worker", generation: "gen-1" }),
    ).rejects.toThrow("denied by policy");
    await expect(
      guarded.disband({ teamID: "ses_lead", generation: "gen-1" }),
    ).rejects.toThrow("denied by policy");
    await expect(
      guarded.send({ teamID: "ses_lead", to: "worker", message: "hi" }),
    ).rejects.toThrow("denied by policy");
    expect(calls.map((c) => c.resources[0])).toEqual([
      "interrupt",
      "remove",
      "disband",
      "send",
    ]);
    expect(calls.every((c) => c.sessionID === "ses_lead" && c.action === "team")).toBe(
      true,
    );

    // State reads stay assert-free.
    const state = await guarded.state({ teamID: "ses_lead" });
    expect(state.found).toBe(true);
    expect(calls).toHaveLength(4);

    // An allowing permission lets actions through unchanged.
    const allowed = createTeamRpcHandlers(store, service, {
      maxMembers: 4,
      permission: { assert: async () => {} } as never,
    });
    const result = await allowed.interrupt({
      teamID: "ses_lead",
      name: "worker",
      generation: "gen-1",
    });
    expect(result.interrupted).toBe(true);
  });

  test("sends a message from the panel", async () => {
    const { runtime, service, handlers } = setup();
    const worker = await service.spawn("ses_lead", {
      name: "worker",
      task: "Work",
    });

    const result = await handlers.send({
      teamID: "ses_lead",
      to: "worker",
      message: "Please continue",
    });

    expect(result.messageID).toBe("msg-1");
    expect(result.state?.messageCounts.delivered).toBe(1);
    expect(runtime.prompts.at(-1)?.text).toContain("Please continue");
    expect(runtime.prompts.at(-1)?.sessionID).toBe(worker.member.sessionID);
  });

  test("removes a member with its session and returns the tombstone", async () => {
    const { runtime, service, handlers } = setup();
    const worker = await service.spawn("ses_lead", {
      name: "worker",
      task: "Work",
    });

    const result = await handlers.remove({
      teamID: "ses_lead",
      name: "worker",
      generation: "gen-1",
      deleteSession: true,
    });

    expect(result.found).toBe(true);
    expect(result.state?.members[0]?.status).toBe("removed");
    expect(runtime.removedSessions).toContain(worker.member.sessionID);
  });

  test("disbands the team and reports deleted sessions", async () => {
    const { store, service, handlers } = setup();
    await service.spawn("ses_lead", { name: "worker", task: "Work" });

    const result = await handlers.disband({
      teamID: "ses_lead",
      generation: "gen-1",
      deleteSessions: true,
    });

    expect(result.found).toBe(false);
    expect(result.deletedSessions).toEqual(["worker"]);
    expect(result.errors).toEqual([]);
    expect(await store.get("ses_lead")).toBeUndefined();
    const validation =
      await TeamActionOutputStandard["~standard"].validate(result);
    if (validation.issues) throw new Error(JSON.stringify(validation.issues));
    expect(validation.value).toEqual(result);
  });

  test("rejects stale generations", async () => {
    const { service, handlers } = setup();
    await service.spawn("ses_lead", { name: "worker", task: "Work" });

    await expect(
      handlers.interrupt({
        teamID: "ses_lead",
        name: "worker",
        generation: "stale",
      }),
    ).rejects.toBeInstanceOf(TeamError);
  });

  test("control handlers forward the RPC abort signal to the service", async () => {
    const { runtime, store, service, handlers } = setup();
    await service.spawn("ses_lead", { name: "worker", task: "Work" });
    const controller = new AbortController();
    controller.abort();
    const context = { signal: controller.signal };

    await expect(
      handlers.interrupt(
        { teamID: "ses_lead", name: "worker", generation: "gen-1" },
        context,
      ),
    ).rejects.toMatchObject({ code: "ABORTED" });
    await expect(
      handlers.remove(
        { teamID: "ses_lead", name: "worker", generation: "gen-1" },
        context,
      ),
    ).rejects.toMatchObject({ code: "ABORTED" });
    await expect(
      handlers.disband({ teamID: "ses_lead", generation: "gen-1" }, context),
    ).rejects.toMatchObject({ code: "ABORTED" });
    await expect(
      handlers.send(
        { teamID: "ses_lead", to: "worker", message: "hi" },
        context,
      ),
    ).rejects.toMatchObject({ code: "ABORTED" });

    // Nothing was interrupted, removed, disbanded, or messaged.
    expect(runtime.interrupts).toEqual([]);
    expect(runtime.removedSessions).toEqual([]);
    const team = await store.get("ses_lead");
    expect(team).toBeDefined();
    expect(team?.members[0]?.status).toBe("running");
    expect(team?.messages).toEqual([]);
  });

  test("remove reports the removed worktree path on success", async () => {
    const { service, handlers } = setup();
    const worker = await service.spawn("ses_lead", {
      name: "worker",
      task: "Work",
      worktree: true,
    });
    const worktree = worker.member.worktree!;

    const result = await handlers.remove({
      teamID: "ses_lead",
      name: "worker",
      generation: "gen-1",
      deleteSession: true,
      removeWorktree: true,
    });

    expect(result.found).toBe(true);
    expect(result.worktreeRemoved).toBe(worktree);
    expect(result.errors).toBeUndefined();
    const validation =
      await TeamActionOutputStandard["~standard"].validate(result);
    if (validation.issues) throw new Error(JSON.stringify(validation.issues));
  });

  test("remove surfaces session and worktree cleanup errors", async () => {
    const { runtime, service, handlers } = setup();
    await service.spawn("ses_lead", {
      name: "worker",
      task: "Work",
      worktree: true,
    });
    runtime.failNextRemoveSession = true;
    runtime.failNextWorktreeRemove = true;

    const result = await handlers.remove({
      teamID: "ses_lead",
      name: "worker",
      generation: "gen-1",
      deleteSession: true,
      removeWorktree: true,
    });

    expect(result.found).toBe(true);
    expect(result.state?.members[0]?.status).toBe("removed");
    expect(result.errors).toHaveLength(2);
    const joined = (result.errors ?? []).join("\n");
    expect(joined).toContain("session delete");
    expect(joined).toContain("worktree remove");
    const validation =
      await TeamActionOutputStandard["~standard"].validate(result);
    if (validation.issues) throw new Error(JSON.stringify(validation.issues));
  });
});
