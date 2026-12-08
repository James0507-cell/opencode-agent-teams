import { describe, expect, spyOn, test } from "bun:test";
import { DEFAULT_CONFIG } from "../src/config";
import { TeamService } from "../src/service";
import { MemoryTeamStore } from "../src/store";
import { TeamError, type TeamConfig } from "../src/types";
import { FakeRuntime } from "./helpers/fake-runtime";

function setup(
  maxMembers = 3,
  overrides: Partial<TeamConfig> = {},
  store = new MemoryTeamStore(),
) {
  const runtime = new FakeRuntime();
  const service = new TeamService({
    store,
    runtime,
    config: {
      ...DEFAULT_CONFIG,
      maxMembers,
      maxTasks: 10,
      waitTimeoutMs: 1000,
      ...overrides,
    },
    now: () => 100,
  });
  return { runtime, store, service };
}

class SlowMemoryTeamStore extends MemoryTeamStore {
  private async pause(): Promise<void> {
    await new Promise((resolve) => setTimeout(resolve, 2));
  }

  async get(teamID: string) {
    await this.pause();
    return super.get(teamID);
  }

  async list() {
    await this.pause();
    return super.list();
  }

  async put(team: Parameters<MemoryTeamStore["put"]>[0]) {
    await this.pause();
    return super.put(team);
  }
}

describe("team service", () => {
  test("spawns a child session and delivers the assignment", async () => {
    const { runtime, service } = setup();
    await service.hydrate();
    const result = await service.spawn("ses_lead", {
      name: "reviewer",
      agent: "general",
      task: "Review the diff",
    });

    expect(result.member.name).toBe("reviewer");
    expect(result.member.status).toBe("running");
    expect(result.member.sessionID).toBe("ses_child_1");
    expect(runtime.sessions.get("ses_child_1")?.parentID).toBe("ses_lead");
    expect(runtime.prompts).toHaveLength(1);
    expect(runtime.prompts[0]?.sessionID).toBe("ses_child_1");
    expect(runtime.prompts[0]?.text).toContain("Review the diff");
    expect(result.summary.members).toHaveLength(1);
  });

  test("rejects primary-only agents and duplicate names", async () => {
    const { service } = setup();
    await expect(
      service.spawn("ses_lead", { agent: "build", task: "Work" }),
    ).rejects.toThrow(TeamError);

    await service.spawn("ses_lead", { name: "reviewer", task: "First" });
    await expect(
      service.spawn("ses_lead", { name: "reviewer", task: "Second" }),
    ).rejects.toThrow(TeamError);
  });

  test("only the lead may spawn", async () => {
    const { service } = setup();
    const spawned = await service.spawn("ses_lead", {
      name: "reviewer",
      task: "Review",
    });
    await expect(
      service.spawn(spawned.member.sessionID, { task: "Nested" }),
    ).rejects.toThrow(TeamError);
  });

  test("enforces the member limit", async () => {
    const { service } = setup(1);
    await service.spawn("ses_lead", { name: "one", task: "First" });
    await expect(
      service.spawn("ses_lead", { name: "two", task: "Second" }),
    ).rejects.toThrow(TeamError);
  });

  test("sends peer messages and records delivery", async () => {
    const { runtime, service } = setup();
    const spawned = await service.spawn("ses_lead", {
      name: "reviewer",
      task: "Review",
    });

    const sent = await service.send(spawned.member.sessionID, {
      to: "lead",
      message: "I found an issue.",
    });
    expect(sent.to).toBe("lead");
    expect(runtime.prompts.at(-1)?.text).toContain("I found an issue.");
    expect(runtime.prompts.at(-1)?.text).toContain("reviewer");
    expect(sent.summary.messages.delivered).toBe(1);

    await expect(
      service.send(spawned.member.sessionID, {
        to: "reviewer",
        message: "self",
      }),
    ).rejects.toThrow(TeamError);
  });

  test("runs a claim/complete task flow from a teammate", async () => {
    const { service } = setup();
    const spawned = await service.spawn("ses_lead", {
      name: "reviewer",
      task: "Review",
    });
    const created = await service.createTask("ses_lead", {
      subject: "Review auth",
      writeScopes: ["src/auth"],
    });

    const claimed = await service.updateTask(spawned.member.sessionID, {
      id: created.task.id,
      revision: created.task.revision,
      action: "claim",
    });
    expect(claimed.task.owner?.name).toBe("reviewer");

    const completed = await service.updateTask(spawned.member.sessionID, {
      id: claimed.task.id,
      revision: claimed.task.revision,
      action: "complete",
    });
    expect(completed.task.status).toBe("completed");
    expect(completed.summary.tasks.completed).toBe(1);
  });

  test("wakes a waiter on a teammate event", async () => {
    const { service } = setup();
    const spawned = await service.spawn("ses_lead", {
      name: "reviewer",
      task: "Review",
    });

    const waiting = service.wait("ses_lead", 1000);
    setTimeout(() => {
      void service.handleEvent({
        type: "session.idle",
        data: { sessionID: spawned.member.sessionID },
      });
    }, 5);

    const result = await waiting;
    expect(result.timedOut).toBe(false);
    expect(result.team.members[0]?.status).toBe("inactive");
  });

  test("interrupts a teammate as lead", async () => {
    const { runtime, service } = setup();
    const spawned = await service.spawn("ses_lead", {
      name: "reviewer",
      task: "Review",
    });
    const result = await service.interrupt("ses_lead", "reviewer");
    expect(runtime.interrupts).toEqual([spawned.member.sessionID]);
    expect(result.member.status).toBe("inactive");
  });

  test("rejects interrupt from a teammate", async () => {
    const { service } = setup();
    const spawned = await service.spawn("ses_lead", {
      name: "reviewer",
      task: "Review",
    });
    await expect(
      service.interrupt(spawned.member.sessionID, "lead"),
    ).rejects.toThrow(TeamError);
  });

  test("records a failed message when prompt delivery rejects", async () => {
    const { runtime, store, service } = setup();
    const spawned = await service.spawn("ses_lead", {
      name: "reviewer",
      task: "Review",
    });
    runtime.failNextPrompt = true;
    await expect(
      service.send(spawned.member.sessionID, {
        to: "lead",
        message: "This will fail",
      }),
    ).rejects.toThrow(TeamError);

    const team = await store.get("ses_lead");
    expect(team?.messages).toHaveLength(1);
    expect(team?.messages[0]?.status).toBe("failed");
  });

  test("marks a teammate failed when assignment delivery rejects", async () => {
    const { runtime, store, service } = setup();
    runtime.failNextPrompt = true;
    await expect(
      service.spawn("ses_lead", { name: "reviewer", task: "Review" }),
    ).rejects.toThrow(TeamError);

    const team = await store.get("ses_lead");
    expect(team?.members[0]?.status).toBe("failed");
  });

  test("does not persist a member when child session creation fails", async () => {
    const { runtime, store, service } = setup();
    runtime.failNextCreate = true;
    let error: unknown;
    try {
      await service.spawn("ses_lead", { name: "reviewer", task: "Review" });
    } catch (caught) {
      error = caught;
    }
    expect(error).toBeInstanceOf(TeamError);
    expect((error as TeamError).code).toBe("SESSION_CREATE_FAILED");
    expect((await store.get("ses_lead"))?.members).toEqual([]);
  });

  test("returns timedOut when a wait is aborted", async () => {
    const { service } = setup();
    await service.spawn("ses_lead", { name: "reviewer", task: "Review" });
    const abort = new AbortController();
    const waiting = service.wait("ses_lead", 1000, abort.signal);
    abort.abort();
    const result = await waiting;
    expect(result.timedOut).toBe(true);
  });

  test("applies session.status and ignores stale event sequences", async () => {
    const { store, service } = setup();
    const reviewer = await service.spawn("ses_lead", {
      name: "reviewer",
      task: "Review",
    });
    const child = reviewer.member.sessionID;

    await service.handleEvent({
      type: "session.status",
      data: { sessionID: child, status: { type: "idle" } },
      durable: { seq: 5 },
    });
    let team = await store.get("ses_lead");
    expect(team?.members[0]?.status).toBe("inactive");
    expect(team?.members[0]?.lastEventSeq).toBe(5);

    await service.handleEvent({
      type: "session.status",
      data: { sessionID: child, status: { type: "busy" } },
      durable: { seq: 4 },
    });
    team = await store.get("ses_lead");
    expect(team?.members[0]?.status).toBe("inactive");

    await service.handleEvent({
      type: "session.status",
      data: { sessionID: child, status: { type: "busy" } },
      durable: { seq: 6 },
    });
    team = await store.get("ses_lead");
    expect(team?.members[0]?.status).toBe("running");
    expect(team?.members[0]?.lastEventSeq).toBe(6);
  });

  test("creates one team record when two first calls race", async () => {
    const { store, service } = setup(3, {}, new SlowMemoryTeamStore());
    const [first, second] = await Promise.all([
      service.spawn("ses_lead", { name: "one", task: "First" }),
      service.spawn("ses_lead", { name: "two", task: "Second" }),
    ]);

    expect(first.member.sessionID).not.toBe(second.member.sessionID);
    const teams = await store.list();
    expect(teams).toHaveLength(1);
    expect(teams[0]?.members.map((member) => member.name).sort()).toEqual([
      "one",
      "two",
    ]);
  });

  test("allows only the owner or lead to reopen a completed task", async () => {
    const { service } = setup();
    const reviewer = await service.spawn("ses_lead", {
      name: "reviewer",
      task: "Review",
    });
    const other = await service.spawn("ses_lead", {
      name: "other",
      task: "Other",
    });
    const created = await service.createTask("ses_lead", { subject: "A" });
    await service.updateTask(reviewer.member.sessionID, {
      id: created.task.id,
      revision: 1,
      action: "claim",
    });
    const completed = await service.updateTask(reviewer.member.sessionID, {
      id: created.task.id,
      revision: 2,
      action: "complete",
    });

    let error: unknown;
    try {
      await service.updateTask(other.member.sessionID, {
        id: completed.task.id,
        revision: completed.task.revision,
        action: "reopen",
      });
    } catch (caught) {
      error = caught;
    }
    expect(error).toBeInstanceOf(TeamError);
    expect((error as TeamError).code).toBe("TASK_FORBIDDEN");

    const reopened = await service.updateTask(reviewer.member.sessionID, {
      id: completed.task.id,
      revision: completed.task.revision,
      action: "reopen",
    });
    expect(reopened.task.status).toBe("pending");
    expect(reopened.task.owner).toBeUndefined();
  });

  test("removes a member, releases its tasks, and fails queued mail", async () => {
    const { runtime, store, service } = setup();
    const reviewer = await service.spawn("ses_lead", {
      name: "reviewer",
      task: "Review",
    });
    const created = await service.createTask("ses_lead", { subject: "A" });
    await service.updateTask(reviewer.member.sessionID, {
      id: created.task.id,
      revision: 1,
      action: "claim",
    });

    const team = await store.get("ses_lead");
    team!.messages.push({
      id: "msg-queued",
      from: { sessionID: "ses_lead", name: "lead" },
      to: { sessionID: reviewer.member.sessionID, name: "reviewer" },
      text: "waiting for you",
      status: "queued",
      createdAt: 1,
    });
    await store.put(team!);

    const removed = await service.removeMember("ses_lead", "reviewer");
    expect(runtime.interrupts).toContain(reviewer.member.sessionID);
    expect(removed.releasedTasks).toEqual(["task-1"]);
    expect(removed.failedMessages).toBe(1);
    expect(removed.member.status).toBe("removed");
    expect(removed.summary.messages.failed).toBe(1);

    const after = await store.get("ses_lead");
    expect(after?.tasks[0]?.status).toBe("pending");
    expect(after?.tasks[0]?.owner).toBeUndefined();
    expect(after?.tasks[0]?.revision).toBe(3);
    expect(after?.messages[0]?.status).toBe("failed");

    await expect(service.list(reviewer.member.sessionID)).rejects.toThrow(TeamError);
    await expect(
      service.send("ses_lead", { to: "reviewer", message: "again" }),
    ).rejects.toThrow(TeamError);

    await service.handleEvent({
      type: "session.idle",
      data: { sessionID: reviewer.member.sessionID },
    });
    expect((await store.get("ses_lead"))?.members[0]?.status).toBe("removed");

    await expect(
      service.spawn("ses_lead", { name: "reviewer", task: "Again" }),
    ).rejects.toThrow(TeamError);
  });

  test("disbands a team and interrupts active members", async () => {
    const { runtime, store, service } = setup();
    const one = await service.spawn("ses_lead", { name: "one", task: "One" });
    const two = await service.spawn("ses_lead", { name: "two", task: "Two" });

    const result = await service.disband("ses_lead");
    expect(result.interrupted.sort()).toEqual(["one", "two"]);
    expect(runtime.interrupts.sort()).toEqual(
      [one.member.sessionID, two.member.sessionID].sort(),
    );
    expect(await store.get("ses_lead")).toBeUndefined();
    await expect(service.list(one.member.sessionID)).rejects.toThrow(TeamError);
    await expect(service.disband("ses_lead")).rejects.toThrow(TeamError);
  });

  test("hydrate reconciles missing sessions, releases tasks, and prunes messages", async () => {
    const { runtime, store, service } = setup(3, { maxMessages: 2 });
    const reviewer = await service.spawn("ses_lead", {
      name: "reviewer",
      task: "Review",
    });
    const created = await service.createTask("ses_lead", { subject: "A" });
    await service.updateTask(reviewer.member.sessionID, {
      id: created.task.id,
      revision: 1,
      action: "claim",
    });

    const team = await store.get("ses_lead");
    for (let index = 1; index <= 4; index += 1) {
      team!.messages.push({
        id: `msg-${index}`,
        from: { sessionID: reviewer.member.sessionID, name: "reviewer" },
        to: { sessionID: "ses_lead", name: "lead" },
        text: `message ${index}`,
        status: "delivered",
        createdAt: index,
        deliveredAt: index,
      });
    }
    await store.put(team!);
    runtime.sessions.delete(reviewer.member.sessionID);

    const restarted = new TeamService({
      store,
      runtime,
      config: { ...DEFAULT_CONFIG, maxMessages: 2 },
      now: () => 500,
    });
    await restarted.hydrate();

    const after = await store.get("ses_lead");
    expect(after?.members[0]?.status).toBe("removed");
    expect(after?.members[0]?.removedAt).toBe(500);
    expect(after?.tasks[0]?.status).toBe("pending");
    expect(after?.tasks[0]?.revision).toBe(3);
    expect(after?.messages.map((message) => message.id)).toEqual([
      "msg-3",
      "msg-4",
    ]);
  });

  test("hydrate does not remove members when session lookup fails transiently", async () => {
    const { runtime, store, service } = setup();
    await service.spawn("ses_lead", { name: "reviewer", task: "Review" });
    runtime.failSessionGet = true;

    const errorSpy = spyOn(console, "error").mockImplementation(() => {});
    try {
      const restarted = new TeamService({
        store,
        runtime,
        config: { ...DEFAULT_CONFIG },
        now: () => 500,
      });
      await restarted.hydrate();
    } finally {
      errorSpy.mockRestore();
    }

    const after = await store.get("ses_lead");
    expect(after?.members[0]?.status).toBe("inactive");
    expect(after?.members[0]?.removedAt).toBeUndefined();
  });

  test("removes team storage when the lead session is deleted", async () => {
    const { store, service } = setup();
    await service.spawn("ses_lead", { name: "reviewer", task: "Review" });
    await service.handleEvent({
      type: "session.deleted",
      data: { sessionID: "ses_lead" },
    });
    expect(await store.get("ses_lead")).toBeUndefined();
  });

  test("retains only the configured number of terminal messages", async () => {
    const { store, service } = setup(3, { maxMessages: 2 });
    const reviewer = await service.spawn("ses_lead", {
      name: "reviewer",
      task: "Review",
    });

    for (let index = 0; index < 3; index += 1) {
      await service.send(reviewer.member.sessionID, {
        to: "lead",
        message: `message ${index}`,
      });
    }

    const team = await store.get("ses_lead");
    expect(team?.messages.map((message) => message.id)).toEqual([
      "msg-2",
      "msg-3",
    ]);
    expect(team?.nextMessageNumber).toBe(4);
  });
});
