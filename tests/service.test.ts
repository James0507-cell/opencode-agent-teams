import { describe, expect, spyOn, test } from "bun:test";
import { DEFAULT_CONFIG } from "../src/config";
import { TeamService, waitSatisfied, worktreeName } from "../src/service";
import {
  MemoryTeamStore,
  PluginStorageTeamStore,
  cloneTeam,
  createTeamRecord,
  type TeamStore,
} from "../src/store";
import {
  KeyedMutex,
  TeamNotifier,
  type KeyedMutexOptions,
} from "../src/sync";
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
    newGeneration: () => "gen-1",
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

class FailingPutStore extends MemoryTeamStore {
  failNextPut = false;

  async put(team: Parameters<MemoryTeamStore["put"]>[0]) {
    if (this.failNextPut) {
      this.failNextPut = false;
      throw new Error("simulated storage failure");
    }
    return super.put(team);
  }
}

class FailingGetAfterPutStore extends MemoryTeamStore {
  failNextGetAfterPut = false;
  private armed = false;

  async put(team: Parameters<MemoryTeamStore["put"]>[0]) {
    await super.put(team);
    if (this.failNextGetAfterPut) {
      this.failNextGetAfterPut = false;
      this.armed = true;
    }
  }

  async get(teamID: string) {
    if (this.armed) {
      this.armed = false;
      throw new Error("transient get failure in notifyTaskOwners");
    }
    return super.get(teamID);
  }
}

class FailingListRetainedStore extends MemoryTeamStore {
  failListRetainedArtifacts = false;

  async listRetainedArtifacts() {
    if (this.failListRetainedArtifacts) {
      throw new Error("simulated retained-artifact registry failure");
    }
    return super.listRetainedArtifacts();
  }
}

/**
 * Seed `count` legacy removed tombstones (oldest first by removedAt)
 * whose retained session/worktree were never registered — the pre-#53
 * state a team could be in when used without a successful hydrate.
 */
function seedLegacyRemovedMembers(
  team: ReturnType<typeof createTeamRecord>,
  count: number,
): void {
  for (let index = 1; index <= count; index += 1) {
    team.members.push({
      name: `legacy-${index}`,
      sessionID: `ses_legacy_${index}`,
      agent: "general",
      description: `Legacy member ${index}`,
      status: "removed",
      createdAt: index,
      updatedAt: index,
      removedAt: index,
      worktree: `/tmp/agent-teams-worktrees/legacy-${index}`,
    });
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

  test("spawns in an isolated worktree and records its path", async () => {
    const { runtime, store, service } = setup();
    const result = await service.spawn("ses_lead", {
      name: "reviewer",
      task: "Review the diff",
      worktree: true,
    });

    expect(runtime.createdWorktrees).toHaveLength(1);
    expect(runtime.createdWorktrees[0]?.name).toMatch(/^agent-teams-/);
    expect(runtime.createdWorktrees[0]?.name).toContain("reviewer");
    const directory = runtime.createdWorktrees[0]!.directory;
    expect(runtime.createInputs[0]?.location).toEqual({ directory });
    expect(result.member.worktree).toBe(directory);
    expect(result.summary.members[0]?.worktree).toBe(directory);
    expect((await store.get("ses_lead"))?.members[0]?.worktree).toBe(directory);
    expect((await service.list("ses_lead")).members[0]?.worktree).toBe(directory);

    const prompt = runtime.prompts[0]?.text ?? "";
    expect(prompt).toContain(directory);
    expect(prompt).toContain("isolated Git worktree");
    expect(prompt).toContain("different checkout");
  });

  test("keeps the shared checkout by default", async () => {
    const { runtime, service } = setup();
    const result = await service.spawn("ses_lead", {
      name: "reviewer",
      task: "Review",
    });

    expect(result.member.worktree).toBeUndefined();
    expect(runtime.createdWorktrees).toEqual([]);
    expect(runtime.createInputs[0]?.location).toBeUndefined();
    expect(runtime.prompts[0]?.text).toContain("Shared workspace: yes");
  });

  test("seeds a teammate with parent conversation text when requested", async () => {
    const { runtime, store, service } = setup();
    const excerpt =
      "user: We are adding OAuth.\n\nassistant: Use PKCE and rotate tokens.";
    runtime.conversations.set("ses_lead", excerpt);

    const result = await service.spawn("ses_lead", {
      name: "reviewer",
      task: "Review the OAuth changes",
      seedContext: true,
    });

    const prompt = runtime.prompts[0]?.text ?? "";
    expect(prompt).toContain(
      "Parent context excerpt (not a fork; text only)",
    );
    expect(prompt).toContain(
      "Tool calls, files, and reasoning are not copied",
    );
    expect(prompt).toContain(excerpt);
    expect(prompt).toContain("Review the OAuth changes");
    const labelIndex = prompt.indexOf("Parent context excerpt");
    const taskIndex = prompt.indexOf("Review the OAuth changes");
    expect(labelIndex).toBeGreaterThan(-1);
    expect(labelIndex).toBeLessThan(taskIndex);

    expect(result.member.seededContext).toBe(true);
    expect(result.member.contextSeedChars).toBe(excerpt.length);
    expect(result.summary.members[0]?.seededContext).toBe(true);
    expect(result.summary.members[0]?.contextSeedChars).toBe(excerpt.length);
    expect(runtime.conversationRequests[0]).toMatchObject({
      sessionID: "ses_lead",
      maxChars: DEFAULT_CONFIG.maxSeedContextChars,
    });

    const stored = await store.get("ses_lead");
    expect(stored?.members[0]?.seededContext).toBe(true);
    expect(stored?.members[0]?.contextSeedChars).toBe(excerpt.length);
    // Only metadata is persisted; the excerpt stays in the child prompt.
    expect(JSON.stringify(stored)).not.toContain("We are adding OAuth");
  });

  test("does not seed parent context by default", async () => {
    const { runtime, service } = setup();
    runtime.conversation = "user: Private parent context";

    const result = await service.spawn("ses_lead", {
      name: "reviewer",
      task: "Review the diff",
    });

    expect(runtime.prompts[0]?.text).not.toContain("Parent context excerpt");
    expect(result.member.seededContext).toBeUndefined();
    expect(result.member.contextSeedChars).toBeUndefined();
    expect(runtime.conversationRequests).toHaveLength(0);
  });

  test("continues without a seed when the parent conversation is empty", async () => {
    const { runtime, service } = setup();

    const result = await service.spawn("ses_lead", {
      name: "reviewer",
      task: "Review the diff",
      seedContext: true,
    });

    expect(runtime.conversationRequests).toHaveLength(1);
    expect(runtime.prompts[0]?.text).not.toContain("Parent context excerpt");
    expect(result.member.seededContext).toBeUndefined();
    expect(result.member.contextSeedChars).toBeUndefined();
  });

  test("caps seeded context at maxSeedContextChars", async () => {
    const { runtime, service } = setup(3, { maxSeedContextChars: 1_000 });
    runtime.conversation = `user: ${"x".repeat(2_000)}`;

    const result = await service.spawn("ses_lead", {
      name: "reviewer",
      task: "Review the diff",
      seedContext: true,
    });

    const prompt = runtime.prompts[0]?.text ?? "";
    expect(runtime.conversationRequests[0]?.maxChars).toBe(1_000);
    expect(result.member.seededContext).toBe(true);
    expect(result.member.contextSeedChars).toBeLessThanOrEqual(1_000);
    expect(prompt).toContain("earlier conversation truncated");
    expect(prompt).toContain("x".repeat(100));
  });

  test("does not create a worktree when context seeding is aborted", async () => {
    const runtime = new FakeRuntime();
    const controller = new AbortController();
    runtime.onConversation = () => controller.abort();
    const service = new TeamService({
      store: new MemoryTeamStore(),
      runtime,
      config: { ...DEFAULT_CONFIG },
      now: () => 100,
      newGeneration: () => "gen-1",
    });

    await expect(
      service.spawn(
        "ses_lead",
        {
          name: "reviewer",
          task: "Review the diff",
          worktree: true,
          seedContext: true,
        },
        controller.signal,
      ),
    ).rejects.toMatchObject({ code: "ABORTED" });
    expect(runtime.createdWorktrees).toEqual([]);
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

  test("rejects an agent whose policy denies team tools", async () => {
    const { service } = setup();
    let error: unknown;
    try {
      await service.spawn("ses_lead", {
        name: "explorer",
        agent: "explore",
        task: "Explore",
      });
    } catch (caught) {
      error = caught;
    }
    expect(error).toBeInstanceOf(TeamError);
    expect((error as TeamError).code).toBe("AGENT_MISSING_TEAM_TOOLS");
    expect((error as TeamError).details?.missingTools).toContain("team_send");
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

  test("sends stable prompt ids and forwards abort signals", async () => {
    const { runtime, service } = setup();
    const reviewer = await service.spawn("ses_lead", {
      name: "reviewer",
      task: "Review",
    });
    const child = reviewer.member.sessionID;

    expect(runtime.prompts[0]?.id).toBe(
      `msg_team_ses_lead_gen-1_assignment_${child}`,
    );

    const controller = new AbortController();
    await service.send(
      child,
      { to: "lead", message: "I found an issue." },
      controller.signal,
    );
    expect(runtime.prompts.at(-1)?.id).toBe("msg_team_ses_lead_gen-1_msg-1");
    expect(runtime.prompts.at(-1)?.signal).toBe(controller.signal);
  });

  test("rejects aborted operations before side effects", async () => {
    const { runtime, service } = setup();
    const controller = new AbortController();
    controller.abort();

    await expect(
      service.spawn("ses_lead", { name: "reviewer", task: "Review" }, controller.signal),
    ).rejects.toMatchObject({ code: "ABORTED" });
    expect(runtime.prompts).toHaveLength(0);

    const reviewer = await service.spawn("ses_lead", {
      name: "reviewer",
      task: "Review",
    });
    const before = runtime.prompts.length;
    await expect(
      service.send(
        reviewer.member.sessionID,
        { to: "lead", message: "hello" },
        controller.signal,
      ),
    ).rejects.toMatchObject({ code: "ABORTED" });
    expect(runtime.prompts).toHaveLength(before);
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

  test("reassign wakes the new owner with a durable message", async () => {
    const { runtime, service } = setup();
    const spawned = await service.spawn("ses_lead", {
      name: "reviewer",
      task: "Review",
    });
    const created = await service.createTask("ses_lead", { subject: "Audit" });

    const result = await service.updateTask("ses_lead", {
      id: created.task.id,
      revision: created.task.revision,
      action: "reassign",
      owner: "reviewer",
    });

    expect(result.notified).toEqual(["reviewer"]);
    // Assignment prompt + wake-up prompt.
    expect(runtime.prompts).toHaveLength(2);
    expect(runtime.prompts[1]?.sessionID).toBe(spawned.member.sessionID);
    expect(runtime.prompts[1]?.text).toContain("was assigned to you");
    expect(runtime.prompts[1]?.text).toContain(created.task.id);
  });

  test("task listings annotate stale in-progress work when its owner is not running", async () => {
    const { service } = setup();
    const worker = await service.spawn("ses_lead", {
      name: "worker",
      task: "Work",
    });
    const created = await service.createTask("ses_lead", {
      subject: "Build it",
    });
    const claimed = await service.updateTask(worker.member.sessionID, {
      id: created.task.id,
      generation: created.task.generation,
      revision: created.task.revision,
      action: "claim",
    });
    expect(claimed.task.claimedAt).toBe(100);

    // Owner is running: the owned task carries its live status, not stale.
    let listed = await service.listTasks("ses_lead");
    expect(listed.tasks[0]).toMatchObject({ ownerStatus: "running" });
    expect(listed.tasks[0]?.stale).toBeUndefined();

    // Owner goes idle without completing the task: the task becomes stale.
    await service.handleEvent({
      type: "session.idle",
      created: 150,
      data: { sessionID: worker.member.sessionID },
    });
    listed = await service.listTasks("ses_lead");
    expect(listed.tasks[0]).toMatchObject({
      ownerStatus: "inactive",
      stale: true,
      claimedAt: 100,
    });
    const got = await service.getTask("ses_lead", created.task.id);
    expect(got.task).toMatchObject({ ownerStatus: "inactive", stale: true });

    // Reassigning to a running teammate clears stale.
    await service.spawn("ses_lead", { name: "other", task: "Other" });
    const reassigned = await service.updateTask("ses_lead", {
      id: got.task.id,
      generation: got.task.generation,
      revision: got.task.revision,
      action: "reassign",
      owner: "other",
    });
    listed = await service.listTasks("ses_lead");
    expect(listed.tasks[0]).toMatchObject({
      owner: { name: "other" },
      ownerStatus: "running",
    });
    expect(listed.tasks[0]?.stale).toBeUndefined();
    expect(reassigned.task.claimedAt).toBe(100);
  });

  test("completed tasks and lead-owned in-progress tasks are never marked stale", async () => {
    const { service } = setup();
    const worker = await service.spawn("ses_lead", {
      name: "worker",
      task: "Work",
    });
    const done = await service.createTask("ses_lead", { subject: "Done" });
    const claimedDone = await service.updateTask(worker.member.sessionID, {
      id: done.task.id,
      generation: done.task.generation,
      revision: done.task.revision,
      action: "claim",
    });
    await service.handleEvent({
      type: "session.idle",
      created: 150,
      data: { sessionID: worker.member.sessionID },
    });
    await service.updateTask("ses_lead", {
      id: done.task.id,
      generation: done.task.generation,
      revision: claimedDone.task.revision,
      action: "complete",
    });
    const leadTask = await service.createTask("ses_lead", {
      subject: "Lead work",
      owner: "lead",
    });
    const claimedLead = await service.updateTask("ses_lead", {
      id: leadTask.task.id,
      generation: leadTask.task.generation,
      revision: leadTask.task.revision,
      action: "claim",
    });
    expect(claimedLead.task.claimedAt).toBe(100);

    const listed = await service.listTasks("ses_lead");
    const doneTask = listed.tasks.find((task) => task.id === done.task.id);
    expect(doneTask?.stale).toBeUndefined();
    expect(doneTask?.ownerStatus).toBe("inactive");
    const leadOwned = listed.tasks.find(
      (task) => task.id === leadTask.task.id,
    );
    expect(leadOwned?.stale).toBeUndefined();
    expect(leadOwned?.ownerStatus).toBeUndefined();
  });

  test("does not wake owners when wakeOnTaskReady is disabled", async () => {
    const { runtime, service } = setup(3, { wakeOnTaskReady: false });
    await service.spawn("ses_lead", { name: "reviewer", task: "Review" });
    const created = await service.createTask("ses_lead", { subject: "Audit" });

    const result = await service.updateTask("ses_lead", {
      id: created.task.id,
      revision: created.task.revision,
      action: "reassign",
      owner: "reviewer",
    });

    expect(result.notified).toBeUndefined();
    expect(runtime.prompts).toHaveLength(1);
  });

  test("completing a blocker wakes the owner of a newly-ready dependent", async () => {
    const { runtime, store, service } = setup();
    const spawned = await service.spawn("ses_lead", {
      name: "reviewer",
      task: "Review",
    });
    const writer = await service.spawn("ses_lead", {
      name: "writer",
      task: "Write",
    });
    const blocker = await service.createTask("ses_lead", { subject: "Blocker" });
    // Pre-assign the blocked dependent through the public API: it stays
    // pending+owned until the blocker completes, then the owner is woken.
    const dependent = await service.createTask("ses_lead", {
      subject: "Dependent",
      blockedBy: [blocker.task.id],
      owner: "writer",
    });
    expect(dependent.task.status).toBe("pending");
    expect(dependent.task.owner?.name).toBe("writer");
    expect(dependent.notified).toBeUndefined();

    const claimed = await service.updateTask(spawned.member.sessionID, {
      id: blocker.task.id,
      revision: blocker.task.revision,
      action: "claim",
    });
    const completed = await service.updateTask(spawned.member.sessionID, {
      id: claimed.task.id,
      revision: claimed.task.revision,
      action: "complete",
    });

    expect(completed.notified).toEqual(["writer"]);
    expect(runtime.prompts.at(-1)?.sessionID).toBe(writer.member.sessionID);
    expect(runtime.prompts.at(-1)?.text).toContain("is now ready");
    expect(runtime.prompts.at(-1)?.text).toContain(dependent.task.id);
  });

  test("creating a ready owned task wakes its owner; members cannot assign others", async () => {
    const { runtime, service } = setup();
    const writer = await service.spawn("ses_lead", {
      name: "writer",
      task: "Write",
    });

    const created = await service.createTask("ses_lead", {
      subject: "Ready owned",
      owner: "writer",
    });
    expect(created.task.status).toBe("pending");
    expect(created.task.owner?.name).toBe("writer");
    expect(created.notified).toEqual(["writer"]);
    expect(runtime.prompts.at(-1)?.sessionID).toBe(writer.member.sessionID);
    expect(runtime.prompts.at(-1)?.text).toContain("was assigned to you");

    // A member may create tasks for itself, but not assign anyone else.
    const own = await service.createTask(writer.member.sessionID, {
      subject: "Mine",
      owner: "writer",
    });
    expect(own.task.owner?.name).toBe("writer");
    await expect(
      service.createTask(writer.member.sessionID, {
        subject: "Not mine",
        owner: "lead",
      }),
    ).rejects.toMatchObject({ code: "TASK_FORBIDDEN" });
  });

  test("one completion wakes an owner once for multiple ready dependents", async () => {
    const { runtime, service } = setup();
    const reviewer = await service.spawn("ses_lead", {
      name: "reviewer",
      task: "Review",
    });
    const writer = await service.spawn("ses_lead", {
      name: "writer",
      task: "Write",
    });
    const blocker = await service.createTask("ses_lead", { subject: "Blocker" });
    const depA = await service.createTask("ses_lead", {
      subject: "A",
      blockedBy: [blocker.task.id],
      owner: "writer",
    });
    const depB = await service.createTask("ses_lead", {
      subject: "B",
      blockedBy: [blocker.task.id],
      owner: "writer",
    });
    const claimed = await service.updateTask(reviewer.member.sessionID, {
      id: blocker.task.id,
      revision: blocker.task.revision,
      action: "claim",
    });

    const completed = await service.updateTask(reviewer.member.sessionID, {
      id: claimed.task.id,
      revision: claimed.task.revision,
      action: "complete",
    });
    expect(completed.notified).toEqual(["writer"]);
    const wakePrompts = runtime.prompts.filter(
      (p) =>
        p.sessionID === writer.member.sessionID &&
        p.text.includes("is now ready"),
    );
    expect(wakePrompts).toHaveLength(1);
    expect(wakePrompts[0]?.text).toContain(depA.task.id);
    expect(wakePrompts[0]?.text).toContain(depB.task.id);
  });

  test("removing a member releases its pending pre-assigned tasks too", async () => {
    const { store, service } = setup();
    const writer = await service.spawn("ses_lead", {
      name: "writer",
      task: "Write",
    });
    const blocker = await service.createTask("ses_lead", { subject: "Blocker" });
    const dependent = await service.createTask("ses_lead", {
      subject: "Dependent",
      blockedBy: [blocker.task.id],
      owner: "writer",
    });

    const removed = await service.removeMember("ses_lead", "writer");
    expect(removed.releasedTasks).toEqual([dependent.task.id]);
    const team = await store.get("ses_lead");
    const task = team?.tasks.find((t) => t.id === dependent.task.id);
    expect(task?.status).toBe("pending");
    expect(task?.owner).toBeUndefined();
  });

  test("blocked reassign does not wake; non-owner cannot claim a pre-assigned task", async () => {
    const { runtime, service } = setup();
    const reviewer = await service.spawn("ses_lead", {
      name: "reviewer",
      task: "Review",
    });
    const writer = await service.spawn("ses_lead", {
      name: "writer",
      task: "Write",
    });
    const blocker = await service.createTask("ses_lead", { subject: "Blocker" });
    const dependent = await service.createTask("ses_lead", {
      subject: "Dependent",
      blockedBy: [blocker.task.id],
    });

    const promptsBefore = runtime.prompts.length;
    const reassigned = await service.updateTask("ses_lead", {
      id: dependent.task.id,
      revision: dependent.task.revision,
      action: "reassign",
      owner: "writer",
    });
    expect(reassigned.task.status).toBe("pending");
    expect(reassigned.task.owner?.name).toBe("writer");
    expect(reassigned.notified).toBeUndefined();
    expect(runtime.prompts).toHaveLength(promptsBefore);

    // Another member cannot claim the writer's pre-assigned task once ready.
    const ready = await service.createTask("ses_lead", {
      subject: "Ready",
      owner: "writer",
    });
    await expect(
      service.updateTask(reviewer.member.sessionID, {
        id: ready.task.id,
        revision: ready.task.revision,
        action: "claim",
      }),
    ).rejects.toMatchObject({ code: "TASK_FORBIDDEN" });
    const claimed = await service.updateTask(writer.member.sessionID, {
      id: ready.task.id,
      revision: ready.task.revision,
      action: "claim",
    });
    expect(claimed.task.status).toBe("in_progress");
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

  test("predicate wait for a member loops past unrelated events", async () => {
    const { service } = setup();
    const reviewer = await service.spawn("ses_lead", {
      name: "reviewer",
      task: "Review",
    });
    const writer = await service.spawn("ses_lead", {
      name: "writer",
      task: "Write",
    });

    let resolved = false;
    const waiting = service
      .wait("ses_lead", {
        timeoutMs: 1000,
        until: "member_idle",
        member: "reviewer",
      })
      .then((result) => {
        resolved = true;
        return result;
      });

    // An unrelated member going idle wakes the notifier but must not end
    // the predicate wait.
    await service.handleEvent({
      type: "session.idle",
      data: { sessionID: writer.member.sessionID },
    });
    await new Promise((resolve) => setTimeout(resolve, 25));
    expect(resolved).toBe(false);

    await service.handleEvent({
      type: "session.idle",
      data: { sessionID: reviewer.member.sessionID },
    });
    const result = await waiting;
    expect(resolved).toBe(true);
    expect(result.satisfied).toBe(true);
    expect(result.timedOut).toBe(false);
    expect(
      result.team.members.find((m) => m.name === "reviewer")?.status,
    ).toBe("inactive");
  });

  test("predicate wait returns immediately when already satisfied", async () => {
    const { service } = setup();
    const spawned = await service.spawn("ses_lead", {
      name: "reviewer",
      task: "Review",
    });
    await service.interrupt("ses_lead", "reviewer");

    const result = await service.wait("ses_lead", {
      timeoutMs: 1000,
      until: "member_idle",
      member: "reviewer",
    });
    expect(result.satisfied).toBe(true);
    expect(result.timedOut).toBe(false);
    expect(spawned.member.name).toBe("reviewer");
  });

  test("predicate wait for all_tasks_completed resolves after the last completion", async () => {
    const { service } = setup();
    const member = await service.spawn("ses_lead", {
      name: "reviewer",
      task: "Review",
    });
    const first = await service.createTask("ses_lead", { subject: "One" });
    const second = await service.createTask("ses_lead", { subject: "Two" });
    const claimed = await service.updateTask(member.member.sessionID, {
      id: first.task.id,
      revision: first.task.revision,
      action: "claim",
    });
    await service.updateTask(member.member.sessionID, {
      id: claimed.task.id,
      revision: claimed.task.revision,
      action: "complete",
    });

    const waiting = service.wait("ses_lead", {
      timeoutMs: 1000,
      until: "all_tasks_completed",
    });
    const claimedSecond = await service.updateTask(member.member.sessionID, {
      id: second.task.id,
      revision: second.task.revision,
      action: "claim",
    });
    await service.updateTask(member.member.sessionID, {
      id: claimedSecond.task.id,
      revision: claimedSecond.task.revision,
      action: "complete",
    });

    const result = await waiting;
    expect(result.satisfied).toBe(true);
    expect(result.timedOut).toBe(false);
    expect(result.team.tasks).toMatchObject({ total: 2, completed: 2 });
  });

  test("predicate wait validates targets and times out cleanly", async () => {
    const { service } = setup();
    await service.spawn("ses_lead", { name: "reviewer", task: "Review" });

    await expect(
      service.wait("ses_lead", { until: "member_idle", member: "ghost" }),
    ).rejects.toMatchObject({ code: "MEMBER_NOT_FOUND" });
    await expect(
      service.wait("ses_lead", { until: "task_completed", taskId: "task-99" }),
    ).rejects.toMatchObject({ code: "TASK_NOT_FOUND" });

    const timedOut = await service.wait("ses_lead", {
      timeoutMs: 1000,
      until: "all_idle",
    });
    expect(timedOut.timedOut).toBe(true);
    expect(timedOut.satisfied).toBe(false);
  });

  test("wait predicates have exact, non-vacuous semantics", () => {
    const team = createTeamRecord("ses_lead", "T", 1, "gen-1");
    const member = (
      name: string,
      status: "starting" | "running" | "inactive" | "failed" | "removed",
    ) => ({
      name,
      sessionID: `ses_${name}`,
      agent: "general",
      description: name,
      status,
      createdAt: 1,
      updatedAt: 1,
    });
    const task = (
      id: string,
      status: "pending" | "in_progress" | "completed" | "deleted",
    ) => ({
      id,
      generation: "gen-1",
      revision: 1,
      subject: id,
      description: "",
      status,
      blockedBy: [] as string[],
      writeScopes: [] as string[],
      createdAt: 1,
      updatedAt: 1,
    });

    // member_idle: inactive only — failed/removed do not count.
    team.members = [member("a", "failed")];
    expect(waitSatisfied(team, "member_idle", "a", undefined)).toBe(false);
    team.members = [member("a", "removed")];
    expect(waitSatisfied(team, "member_idle", "a", undefined)).toBe(false);
    team.members = [member("a", "inactive")];
    expect(waitSatisfied(team, "member_idle", "a", undefined)).toBe(true);
    expect(waitSatisfied(team, "member_idle", "ghost", undefined)).toBe(false);

    // all_idle: empty roster never satisfies; failed blocks; removed ignored.
    team.members = [];
    expect(waitSatisfied(team, "all_idle", undefined, undefined)).toBe(false);
    team.members = [member("a", "inactive"), member("b", "removed")];
    expect(waitSatisfied(team, "all_idle", undefined, undefined)).toBe(true);
    // Tombstone-only roster: nobody is working, so all_idle holds.
    team.members = [member("a", "removed")];
    expect(waitSatisfied(team, "all_idle", undefined, undefined)).toBe(true);
    team.members = [member("a", "inactive"), member("b", "failed")];
    expect(waitSatisfied(team, "all_idle", undefined, undefined)).toBe(false);
    team.members = [member("a", "running")];
    expect(waitSatisfied(team, "all_idle", undefined, undefined)).toBe(false);

    // task_completed: completed only — deleted does not count.
    team.tasks = [task("task-1", "deleted")];
    expect(waitSatisfied(team, "task_completed", undefined, "task-1")).toBe(false);
    team.tasks = [task("task-1", "completed")];
    expect(waitSatisfied(team, "task_completed", undefined, "task-1")).toBe(true);

    // all_tasks_completed: needs at least one visible task, all completed.
    team.tasks = [];
    expect(waitSatisfied(team, "all_tasks_completed", undefined, undefined)).toBe(false);
    team.tasks = [task("task-1", "deleted")];
    expect(waitSatisfied(team, "all_tasks_completed", undefined, undefined)).toBe(false);
    team.tasks = [task("task-1", "completed"), task("task-2", "deleted")];
    expect(waitSatisfied(team, "all_tasks_completed", undefined, undefined)).toBe(true);
    team.tasks = [task("task-1", "pending")];
    expect(waitSatisfied(team, "all_tasks_completed", undefined, undefined)).toBe(false);
  });

  test("wait rejects timeouts below the unified minimum", async () => {
    const { service } = setup();
    await service.spawn("ses_lead", { name: "reviewer", task: "Review" });
    await expect(
      service.wait("ses_lead", { timeoutMs: 500, until: "all_idle" }),
    ).rejects.toMatchObject({ code: "INVALID_ARGUMENT" });
  });

  test("capacity reports occupied slots separately from running", async () => {
    const { service } = setup(2);
    const a = await service.spawn("ses_lead", { name: "a", task: "A" });
    await service.spawn("ses_lead", { name: "b", task: "B" });
    await service.handleEvent({
      type: "session.idle",
      created: 200,
      data: { sessionID: a.member.sessionID },
    });

    const listed = await service.list("ses_lead");
    expect(listed.capacity).toEqual({ running: 1, occupied: 2, limit: 2 });
    // The inactive member still pins its slot: enforcement counts occupied.
    await expect(
      service.spawn("ses_lead", { name: "c", task: "C" }),
    ).rejects.toMatchObject({
      code: "TEAM_FULL",
      details: { occupied: 2, limit: 2 },
    });
  });

  test("team_list surfaces the model a teammate was spawned with", async () => {
    const { service } = setup();
    await service.spawn("ses_lead", {
      name: "reviewer",
      task: "Review",
      model: { providerID: "prov", id: "model-1", variant: "high" },
    });
    const listed = await service.list("ses_lead");
    expect(listed.members[0]?.model).toEqual({
      providerID: "prov",
      id: "model-1",
      variant: "high",
    });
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

  test("returns a structured error when interrupt fails", async () => {
    const { runtime, service } = setup();
    await service.spawn("ses_lead", { name: "reviewer", task: "Review" });
    runtime.failNextInterrupt = true;

    try {
      await service.interrupt("ses_lead", "reviewer");
      throw new Error("expected interrupt to fail");
    } catch (error) {
      expect(error).toBeInstanceOf(TeamError);
      expect((error as TeamError).code).toBe("INTERRUPT_FAILED");
    }
  });

  test("send validates message content before budget refusal", async () => {
    const { runtime, service } = setup(3, { maxMemberCostUsd: 0.01 });
    const reviewer = await service.spawn("ses_lead", {
      name: "reviewer",
      task: "Review",
    });
    await service.handleEvent({
      type: "session.usage.updated",
      created: 200,
      data: {
        sessionID: reviewer.member.sessionID,
        cost: 0.05,
        tokens: { input: 1, output: 1, reasoning: 0, cache: { read: 0, write: 0 } },
      },
    });

    // Whitespace-only and oversize messages report the message problem,
    // not the budget — even though the target is over budget.
    await expect(
      service.send("ses_lead", { to: "reviewer", message: "   " }),
    ).rejects.toMatchObject({ code: "MESSAGE_REQUIRED" });
    await expect(
      service.send("ses_lead", {
        to: "reviewer",
        message: "x".repeat(70_000),
      }),
    ).rejects.toMatchObject({ code: "MESSAGE_TOO_LARGE" });
    await expect(
      service.send("ses_lead", { to: "reviewer", message: "fine" }),
    ).rejects.toMatchObject({ code: "MEMBER_BUDGET_EXCEEDED" });
    expect(runtime.prompts).toHaveLength(1);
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

  test("resend reuses the stable prompt id after an ambiguous failure", async () => {
    const { runtime, store, service } = setup();
    const reviewer = await service.spawn("ses_lead", {
      name: "reviewer",
      task: "Review",
    });
    runtime.prompts.length = 0;

    runtime.acceptThenThrowNextPrompt = true;
    await expect(
      service.send("ses_lead", { to: "reviewer", message: "check this" }),
    ).rejects.toMatchObject({ code: "MESSAGE_DELIVERY_FAILED" });
    // The host accepted the prompt before the failure surfaced.
    expect(runtime.prompts).toHaveLength(1);
    const firstPromptID = runtime.prompts[0]?.id;
    expect(firstPromptID).toBeTruthy();
    let team = await store.get("ses_lead");
    expect(team?.messages[0]?.status).toBe("failed");
    const messageID = team!.messages[0]!.id;

    const resent = await service.resendMessage("ses_lead", messageID);
    expect(resent.messageID).toBe(messageID);
    expect(runtime.prompts).toHaveLength(2);
    // Same stable prompt id: host dedup collapses the duplicate.
    expect(runtime.prompts[1]?.id).toBe(firstPromptID);
    team = await store.get("ses_lead");
    expect(team?.messages[0]?.status).toBe("delivered");

    // A fresh send of the same text is a different message/prompt (at-least-once).
    await service.send("ses_lead", { to: "reviewer", message: "check this" });
    expect(runtime.prompts[2]?.id).not.toBe(firstPromptID);
  });

  test("resend rejects delivered messages and non-sender actors", async () => {
    const { runtime, service } = setup();
    const reviewer = await service.spawn("ses_lead", {
      name: "reviewer",
      task: "Review",
    });
    const other = await service.spawn("ses_lead", {
      name: "other",
      task: "Other",
    });
    const sent = await service.send(reviewer.member.sessionID, {
      to: "lead",
      message: "hello",
    });
    await expect(
      service.resendMessage(reviewer.member.sessionID, sent.messageID),
    ).rejects.toMatchObject({ code: "MESSAGE_ALREADY_DELIVERED" });

    // A failed message from reviewer cannot be resent by other, but the
    // original sender and the lead may resend it.
    runtime.failNextPrompt = true;
    await expect(
      service.send(reviewer.member.sessionID, {
        to: "lead",
        message: "fragile",
      }),
    ).rejects.toMatchObject({ code: "MESSAGE_DELIVERY_FAILED" });
    const failedID = (await service.listMessages("ses_lead", { status: "failed" }))
      .messages[0]!.id;
    await expect(
      service.resendMessage(other.member.sessionID, failedID),
    ).rejects.toMatchObject({ code: "MESSAGE_FORBIDDEN" });
    const resent = await service.resendMessage("ses_lead", failedID);
    expect(resent.messageID).toBe(failedID);
  });

  test("concurrent resends of the same message prompt once (#50)", async () => {
    const { runtime, store, service } = setup();
    await service.spawn("ses_lead", { name: "reviewer", task: "Review" });
    runtime.failNextPrompt = true;
    await expect(
      service.send("ses_lead", { to: "reviewer", message: "retry me" }),
    ).rejects.toMatchObject({ code: "MESSAGE_DELIVERY_FAILED" });
    const messageID = (await store.get("ses_lead"))!.messages[0]!.id;
    expect((await store.get("ses_lead"))?.messages[0]?.status).toBe("failed");
    runtime.prompts.length = 0;
    runtime.promptStarted = 0;

    let release!: () => void;
    runtime.promptGate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const first = service.resendMessage("ses_lead", messageID);
    for (let index = 0; index < 100; index += 1) {
      if (runtime.promptStarted >= 1) break;
      await new Promise((resolve) => setTimeout(resolve, 1));
    }
    expect(runtime.promptStarted).toBe(1);

    // The second caller must queue on the per-message resend lock, not prompt.
    const second = service.resendMessage("ses_lead", messageID);
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(runtime.promptStarted).toBe(1);

    runtime.promptGate = undefined;
    release();
    const results = await Promise.allSettled([first, second]);
    expect(results[0]?.status).toBe("fulfilled");
    expect(results[1]?.status).toBe("rejected");
    if (results[1]?.status === "rejected") {
      expect(results[1].reason).toMatchObject({
        code: "MESSAGE_ALREADY_DELIVERED",
      });
    }
    expect(runtime.prompts).toHaveLength(1);
    expect(
      (await store.get("ses_lead"))?.messages.find((m) => m.id === messageID)
        ?.status,
    ).toBe("delivered");
  });

  test("concurrent resend re-prompts after an accept-then-throw first attempt (#50)", async () => {
    const { runtime, store, service } = setup();
    await service.spawn("ses_lead", { name: "reviewer", task: "Review" });
    runtime.failNextPrompt = true;
    await expect(
      service.send("ses_lead", { to: "reviewer", message: "retry me" }),
    ).rejects.toMatchObject({ code: "MESSAGE_DELIVERY_FAILED" });
    const messageID = (await store.get("ses_lead"))!.messages[0]!.id;
    runtime.prompts.length = 0;
    runtime.promptStarted = 0;
    runtime.acceptThenThrowNextPrompt = true;

    let release!: () => void;
    runtime.promptGate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const first = service.resendMessage("ses_lead", messageID);
    for (let index = 0; index < 100; index += 1) {
      if (runtime.promptStarted >= 1) break;
      await new Promise((resolve) => setTimeout(resolve, 1));
    }
    expect(runtime.promptStarted).toBe(1);
    const second = service.resendMessage("ses_lead", messageID);
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(runtime.promptStarted).toBe(1);

    runtime.promptGate = undefined;
    release();
    const results = await Promise.allSettled([first, second]);
    // First attempt was accepted then threw; the queued second caller
    // observes the failed record, re-prompts, and succeeds.
    expect(results[0]?.status).toBe("rejected");
    if (results[0]?.status === "rejected") {
      expect(results[0].reason).toMatchObject({
        code: "MESSAGE_DELIVERY_FAILED",
      });
    }
    expect(results[1]?.status).toBe("fulfilled");
    expect(runtime.prompts).toHaveLength(2);
    expect(runtime.prompts[0]?.id).toBe(runtime.prompts[1]?.id);
    expect(
      (await store.get("ses_lead"))?.messages.find((m) => m.id === messageID)
        ?.status,
    ).toBe("delivered");
  });

  test("resend racing removeMember still fails legitimately (#50)", async () => {
    const { runtime, store, service } = setup();
    await service.spawn("ses_lead", { name: "reviewer", task: "Review" });
    runtime.failNextPrompt = true;
    await expect(
      service.send("ses_lead", { to: "reviewer", message: "retry me" }),
    ).rejects.toMatchObject({ code: "MESSAGE_DELIVERY_FAILED" });
    const messageID = (await store.get("ses_lead"))!.messages[0]!.id;
    runtime.prompts.length = 0;
    runtime.promptStarted = 0;

    let release!: () => void;
    runtime.promptGate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const racing = service.resendMessage("ses_lead", messageID);
    for (let index = 0; index < 100; index += 1) {
      if (runtime.promptStarted >= 1) break;
      await new Promise((resolve) => setTimeout(resolve, 1));
    }
    expect(runtime.promptStarted).toBe(1);

    await service.removeMember("ses_lead", "reviewer");

    runtime.promptGate = undefined;
    release();
    let error: unknown;
    try {
      await racing;
    } catch (caught) {
      error = caught;
    }
    expect(error).toBeInstanceOf(TeamError);
    expect(error).toMatchObject({ code: "MESSAGE_DELIVERY_FAILED" });
    const team = await store.get("ses_lead");
    expect(team?.messages.find((m) => m.id === messageID)?.status).toBe(
      "failed",
    );
    expect(team?.members.find((m) => m.name === "reviewer")?.status).toBe(
      "removed",
    );
    expect(runtime.prompts).toHaveLength(1);
  });

  test("sends resume idle targets and the spawn assignment", async () => {
    const { runtime, service } = setup();
    const reviewer = await service.spawn("ses_lead", {
      name: "reviewer",
      task: "Review",
    });
    // Assignment prompt resumes the fresh session.
    expect(runtime.prompts.at(-1)?.resume).toBe(true);

    await service.handleEvent({
      type: "session.idle",
      created: 200,
      data: { sessionID: reviewer.member.sessionID },
    });
    await service.send("ses_lead", { to: "reviewer", message: "wake up" });
    expect(runtime.prompts.at(-1)?.resume).toBe(true);

    await service.handleEvent({
      type: "session.execution.started",
      created: 201,
      data: { sessionID: reviewer.member.sessionID },
    });
    await service.send("ses_lead", { to: "reviewer", message: "steer me" });
    expect(runtime.prompts.at(-1)?.resume).toBe(false);

    await service.send(reviewer.member.sessionID, {
      to: "lead",
      message: "to lead",
    });
    expect(runtime.prompts.at(-1)?.resume).toBe(true);
  });

  test("resend handles pruned ids, queued orphans, and budget refusal", async () => {
    const { runtime, store, service } = setup(3, { maxMemberCostUsd: 0.01 });
    const reviewer = await service.spawn("ses_lead", {
      name: "reviewer",
      task: "Review",
    });

    await expect(
      service.resendMessage("ses_lead", "msg-999"),
    ).rejects.toMatchObject({ code: "MESSAGE_NOT_FOUND" });

    // Queued orphan (crash between store and prompt): resend delivers it
    // under the same stable prompt id.
    const team = await store.get("ses_lead");
    team!.messages.push({
      id: "msg-orphan",
      from: { sessionID: "ses_lead", name: "lead" },
      to: { sessionID: reviewer.member.sessionID, name: "reviewer" },
      text: "orphaned note",
      status: "queued",
      createdAt: 1,
      delivery: "steer",
    });
    team!.nextMessageNumber = Math.max(team!.nextMessageNumber, 999);
    await store.put(team!);
    const resent = await service.resendMessage("ses_lead", "msg-orphan");
    expect(resent.messageID).toBe("msg-orphan");
    const orphanPrompt = runtime.prompts.at(-1)!;
    expect(orphanPrompt.id).toContain("msg-orphan");
    expect(orphanPrompt.delivery).toBe("steer");
    expect((await store.get("ses_lead"))?.messages.find((m) => m.id === "msg-orphan")?.status).toBe("delivered");

    // Budget refusal on resend leaves the stored status untouched.
    runtime.failNextPrompt = true;
    await expect(
      service.send("ses_lead", { to: "reviewer", message: "fragile" }),
    ).rejects.toMatchObject({ code: "MESSAGE_DELIVERY_FAILED" });
    const failedID = (await service.listMessages("ses_lead", { status: "failed" }))
      .messages[0]!.id;
    await service.handleEvent({
      type: "session.usage.updated",
      created: 300,
      data: {
        sessionID: reviewer.member.sessionID,
        cost: 0.05,
        tokens: { input: 1, output: 1, reasoning: 0, cache: { read: 0, write: 0 } },
      },
    });
    await expect(
      service.resendMessage("ses_lead", failedID),
    ).rejects.toMatchObject({ code: "MEMBER_BUDGET_EXCEEDED" });
    expect(
      (await store.get("ses_lead"))?.messages.find((m) => m.id === failedID)?.status,
    ).toBe("failed");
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

  test("a hung assignment prompt does not block other team operations", async () => {
    const { runtime, service } = setup();
    let release!: () => void;
    runtime.promptGate = new Promise<void>((resolve) => {
      release = resolve;
    });

    const spawning = service.spawn("ses_lead", {
      name: "reviewer",
      task: "Review",
    });
    for (let index = 0; index < 100; index += 1) {
      if (runtime.promptStarted >= 1) break;
      await new Promise((resolve) => setTimeout(resolve, 1));
    }
    expect(runtime.promptStarted).toBe(1);

    // createTask takes the team lock; it may not wait for the hung prompt.
    const created = await service.createTask("ses_lead", { subject: "Unrelated" });
    expect(created.task.subject).toBe("Unrelated");

    runtime.promptGate = undefined;
    release();
    await spawning;
  });

  test("concurrent spawns cannot double-book a reserved name or slot", async () => {
    const { runtime, store, service } = setup(1);
    let release!: () => void;
    runtime.createGate = new Promise<void>((resolve) => {
      release = resolve;
    });

    const spawning = service.spawn("ses_lead", {
      name: "reviewer",
      task: "Review",
    });
    for (let index = 0; index < 100; index += 1) {
      if (runtime.createStarted >= 1) break;
      await new Promise((resolve) => setTimeout(resolve, 1));
    }
    expect(runtime.createStarted).toBe(1);

    // The first spawn is still in flight (nothing persisted yet), but its
    // reservation already owns the only slot and the name.
    await expect(
      service.spawn("ses_lead", { name: "other", task: "Other" }),
    ).rejects.toMatchObject({ code: "TEAM_FULL" });
    expect(runtime.createStarted).toBe(1);

    release();
    runtime.createGate = undefined;
    const spawned = await spawning;
    expect(spawned.member.name).toBe("reviewer");
    expect((await store.get("ses_lead"))?.members).toHaveLength(1);
  });

  test("concurrent auto-named spawns get distinct names", async () => {
    const { runtime, service } = setup(3);
    let release!: () => void;
    runtime.promptGate = new Promise<void>((resolve) => {
      release = resolve;
    });

    const first = service.spawn("ses_lead", { task: "First" });
    for (let index = 0; index < 100; index += 1) {
      if (runtime.promptStarted >= 1) break;
      await new Promise((resolve) => setTimeout(resolve, 1));
    }
    const second = service.spawn("ses_lead", { task: "Second" });
    // Let the second spawn reach its own gated prompt.
    for (let index = 0; index < 100; index += 1) {
      if (runtime.promptStarted >= 2) break;
      await new Promise((resolve) => setTimeout(resolve, 1));
    }
    expect(runtime.promptStarted).toBe(2);

    runtime.promptGate = undefined;
    release();
    const [a, b] = await Promise.all([first, second]);
    expect([a.member.name, b.member.name].sort()).toEqual(["agent-1", "agent-2"]);
    expect(a.member.status).toBe("running");
    expect(b.member.status).toBe("running");
  });

  test("removing a starting member during its assignment prompt is not overwritten", async () => {
    const { runtime, store, service } = setup();
    let release!: () => void;
    runtime.promptGate = new Promise<void>((resolve) => {
      release = resolve;
    });

    const spawning = service.spawn("ses_lead", {
      name: "reviewer",
      task: "Review",
    });
    for (let index = 0; index < 100; index += 1) {
      if (runtime.promptStarted >= 1) break;
      await new Promise((resolve) => setTimeout(resolve, 1));
    }
    expect(runtime.promptStarted).toBe(1);

    await service.removeMember("ses_lead", "reviewer");

    runtime.promptGate = undefined;
    release();
    await expect(spawning).rejects.toMatchObject({
      code: "SPAWN_PROMPT_FAILED",
    });
    const member = (await store.get("ses_lead"))?.members[0];
    expect(member?.status).toBe("removed");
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

  test("removes the worktree when child session creation fails", async () => {
    const { runtime, store, service } = setup();
    runtime.failNextCreate = true;
    let error: TeamError | undefined;
    try {
      await service.spawn("ses_lead", {
        name: "reviewer",
        task: "Review",
        worktree: true,
      });
    } catch (caught) {
      error = caught as TeamError;
    }

    const directory = runtime.createdWorktrees[0]?.directory;
    expect(directory).toBeDefined();
    expect(error?.code).toBe("SESSION_CREATE_FAILED");
    expect(error?.details?.worktree).toBe(directory);
    expect(runtime.removedWorktrees).toEqual([directory!]);
    expect((await store.get("ses_lead"))?.members).toEqual([]);
  });

  test("reports a worktree creation failure without creating a child", async () => {
    const { runtime, store, service } = setup();
    runtime.failNextWorktreeCreate = true;
    let error: TeamError | undefined;
    try {
      await service.spawn("ses_lead", {
        name: "reviewer",
        task: "Review",
        worktree: true,
      });
    } catch (caught) {
      error = caught as TeamError;
    }

    expect(error?.code).toBe("WORKTREE_CREATE_FAILED");
    expect(runtime.createdWorktrees).toEqual([]);
    expect(runtime.createInputs).toEqual([]);
    expect((await store.get("ses_lead"))?.members).toEqual([]);
  });

  test("returns aborted when a wait is aborted", async () => {
    const { service } = setup();
    await service.spawn("ses_lead", { name: "reviewer", task: "Review" });
    const abort = new AbortController();
    const waiting = service.wait("ses_lead", 1000, abort.signal);
    abort.abort();
    const result = await waiting;
    expect(result.timedOut).toBe(false);
    expect(result.aborted).toBe(true);
  });

  test("orders ephemeral status events by created timestamp", async () => {
    const { store, service } = setup();
    const reviewer = await service.spawn("ses_lead", {
      name: "reviewer",
      task: "Review",
    });
    const child = reviewer.member.sessionID;

    await service.handleEvent({
      type: "session.status",
      created: 200,
      data: { sessionID: child, status: { type: "idle" } },
    });
    let team = await store.get("ses_lead");
    expect(team?.members[0]?.status).toBe("inactive");
    expect(team?.members[0]?.lastEventAt).toBe(200);

    await service.handleEvent({
      type: "session.status",
      created: 100,
      data: { sessionID: child, status: { type: "busy" } },
    });
    team = await store.get("ses_lead");
    expect(team?.members[0]?.status).toBe("inactive");

    await service.handleEvent({
      type: "session.status",
      created: 300,
      data: { sessionID: child, status: { type: "busy" } },
    });
    team = await store.get("ses_lead");
    expect(team?.members[0]?.status).toBe("running");
    expect(team?.members[0]?.lastEventAt).toBe(300);
  });

  test("orders durable events by sequence and timestamp", async () => {
    const { store, service } = setup();
    const reviewer = await service.spawn("ses_lead", {
      name: "reviewer",
      task: "Review",
    });
    const child = reviewer.member.sessionID;

    await service.handleEvent({
      type: "session.execution.failed",
      created: 100,
      data: { sessionID: child, error: { message: "first failure" } },
      durable: { seq: 10 },
    });
    let team = await store.get("ses_lead");
    expect(team?.members[0]?.status).toBe("failed");
    expect(team?.members[0]?.lastEventSeq).toBe(10);
    expect(team?.members[0]?.lastError).toBe("first failure");

    await service.handleEvent({
      type: "session.execution.succeeded",
      created: 100,
      data: { sessionID: child },
      durable: { seq: 9 },
    });
    team = await store.get("ses_lead");
    expect(team?.members[0]?.status).toBe("failed");

    await service.handleEvent({
      type: "session.execution.succeeded",
      created: 90,
      data: { sessionID: child },
      durable: { seq: 11 },
    });
    team = await store.get("ses_lead");
    expect(team?.members[0]?.status).toBe("inactive");
    expect(team?.members[0]?.lastEventSeq).toBe(11);
    expect(team?.members[0]?.lastError).toBeUndefined();

    await service.handleEvent({
      type: "session.execution.succeeded",
      created: 200,
      data: { sessionID: child },
      durable: { seq: 9 },
    });
    team = await store.get("ses_lead");
    expect(team?.members[0]?.status).toBe("inactive");

    await service.handleEvent({
      type: "session.execution.started",
      created: 200,
      data: { sessionID: child },
      durable: { seq: 12 },
    });
    team = await store.get("ses_lead");
    expect(team?.members[0]?.status).toBe("running");
    expect(team?.members[0]?.lastEventSeq).toBe(12);
  });

  test("keeps a failed status visible until a new turn starts", async () => {
    const { store, service } = setup();
    const reviewer = await service.spawn("ses_lead", {
      name: "reviewer",
      task: "Review",
    });
    const child = reviewer.member.sessionID;

    await service.handleEvent({
      type: "session.execution.failed",
      created: 100,
      data: { sessionID: child, error: { message: "provider exploded" } },
      durable: { seq: 1 },
    });
    await service.handleEvent({
      type: "session.status",
      created: 200,
      data: { sessionID: child, status: { type: "idle" } },
    });
    let team = await store.get("ses_lead");
    expect(team?.members[0]?.status).toBe("failed");
    expect(team?.members[0]?.lastError).toBe("provider exploded");

    await service.handleEvent({
      type: "session.status",
      created: 300,
      data: { sessionID: child, status: { type: "busy" } },
    });
    team = await store.get("ses_lead");
    expect(team?.members[0]?.status).toBe("running");
    expect(team?.members[0]?.lastError).toBeUndefined();
  });

  test("resync removes deleted sessions without guessing running status", async () => {
    const { runtime, store, service } = setup();
    const done = await service.spawn("ses_lead", {
      name: "done",
      task: "Finish",
    });
    const gone = await service.spawn("ses_lead", {
      name: "gone",
      task: "Disappear",
    });
    const created = await service.createTask("ses_lead", { subject: "A" });
    await service.updateTask(gone.member.sessionID, {
      id: created.task.id,
      revision: 1,
      action: "claim",
    });

    runtime.sessions.delete(gone.member.sessionID);

    await service.resync();

    const team = await store.get("ses_lead");
    expect(
      team?.members.find((member) => member.name === "done")?.status,
    ).toBe("running");
    expect(
      team?.members.find((member) => member.name === "gone")?.status,
    ).toBe("removed");
    expect(team?.tasks[0]?.status).toBe("pending");
    expect(team?.tasks[0]?.owner).toBeUndefined();
    expect(done.member.status).toBe("running");
  });

  test("resync does not trust a stale outcome without timestamps", async () => {
    const { runtime, store, service } = setup();
    const reviewer = await service.spawn("ses_lead", {
      name: "reviewer",
      task: "Review",
    });
    runtime.sessions.set(reviewer.member.sessionID, {
      ...runtime.sessions.get(reviewer.member.sessionID)!,
      outcome: "succeeded",
    });

    await service.resync();

    const team = await store.get("ses_lead");
    expect(team?.members[0]?.status).toBe("running");
  });

  test("reconnects the event stream and resyncs after a failure", async () => {
    const { runtime, store } = setup();
    const service = new TeamService({
      store,
      runtime,
      config: { ...DEFAULT_CONFIG },
      now: () => 100,
      reconnectDelayMs: 5,
    });
    const reviewer = await service.spawn("ses_lead", {
      name: "reviewer",
      task: "Review",
    });
    const child = reviewer.member.sessionID;

    let attempts = 0;
    const ctx = {
      event: {
        subscribe: async function* (options: { signal?: AbortSignal }) {
          attempts += 1;
          if (attempts === 1) {
            yield {
              type: "session.status",
              created: 1,
              data: { sessionID: child, status: { type: "busy" } },
            };
            throw new Error("simulated stream failure");
          }
          yield {
            type: "session.status",
            created: 2,
            data: { sessionID: child, status: { type: "idle" } },
          };
          await new Promise<void>((resolve) => {
            if (options.signal?.aborted) return resolve();
            options.signal?.addEventListener("abort", () => resolve(), {
              once: true,
            });
          });
        },
      },
    };

    const abort = new AbortController();
    const errorSpy = spyOn(console, "error").mockImplementation(() => {});
    const watching = service.watch(ctx as any, abort.signal);
    try {
      for (let index = 0; index < 100; index += 1) {
        const team = await store.get("ses_lead");
        if (attempts >= 2 && team?.members[0]?.status === "inactive") break;
        await new Promise((resolve) => setTimeout(resolve, 5));
      }

      const team = await store.get("ses_lead");
      expect(attempts).toBeGreaterThanOrEqual(2);
      expect(team?.members[0]?.status).toBe("inactive");
    } finally {
      abort.abort();
      await watching;
      errorSpy.mockRestore();
    }
  });

  test("reconnect resyncs state that changed while the event stream was disconnected", async () => {
    const { runtime, store } = setup();
    const service = new TeamService({
      store,
      runtime,
      config: { ...DEFAULT_CONFIG },
      now: () => 100,
      reconnectDelayMs: 40,
    });
    const worker = await service.spawn("ses_lead", {
      name: "worker",
      task: "Work",
    });
    const child = worker.member.sessionID;

    let attempts = 0;
    const ctx = {
      event: {
        subscribe: async function* (options: { signal?: AbortSignal }) {
          attempts += 1;
          if (attempts === 1) {
            yield {
              type: "session.status",
              created: 1,
              data: { sessionID: child, status: { type: "busy" } },
            };
            throw new Error("simulated stream failure");
          }
          // Re-subscribed, but no further events are emitted.
          await new Promise<void>((resolve) => {
            if (options.signal?.aborted) return resolve();
            options.signal?.addEventListener("abort", () => resolve(), {
              once: true,
            });
          });
        },
      },
    };

    const abort = new AbortController();
    const errorSpy = spyOn(console, "error").mockImplementation(() => {});
    const watching = service.watch(ctx as any, abort.signal);
    try {
      for (let index = 0; index < 100 && attempts < 1; index += 1) {
        await new Promise((resolve) => setTimeout(resolve, 1));
      }
      // The first stream has failed and the watcher is in its backoff delay
      // (40 ms): the teammate finishes while nothing is subscribed.
      await new Promise((resolve) => setTimeout(resolve, 10));
      runtime.sessions.get(child)!.time = { busy: 50, idle: 90 };
      runtime.sessions.get(child)!.outcome = "succeeded";

      for (let index = 0; index < 200; index += 1) {
        const team = await store.get("ses_lead");
        if (attempts >= 2 && team?.members[0]?.status === "inactive") break;
        await new Promise((resolve) => setTimeout(resolve, 5));
      }

      const team = await store.get("ses_lead");
      expect(attempts).toBeGreaterThanOrEqual(2);
      expect(team?.members[0]?.status).toBe("inactive");
    } finally {
      abort.abort();
      await watching;
      errorSpy.mockRestore();
    }
  });

  test("resync does not regress a just-interrupted member from a stale busy snapshot", async () => {
    const { runtime, store, service } = setup();
    const worker = await service.spawn("ses_lead", {
      name: "worker",
      task: "Work",
    });
    const child = worker.member.sessionID;
    runtime.sessions.get(child)!.time = { busy: 50, idle: undefined };

    let releaseGet!: () => void;
    const gate = new Promise<void>((resolve) => {
      releaseGet = resolve;
    });
    const originalGet = runtime.getSession.bind(runtime);
    let gated = false;
    runtime.getSession = async (id: string) => {
      if (id === child && !gated) {
        gated = true;
        const snapshot = await originalGet(id);
        await gate;
        return snapshot;
      }
      return originalGet(id);
    };

    const resyncing = service.resync();
    for (let index = 0; index < 100 && !gated; index += 1) {
      await new Promise((resolve) => setTimeout(resolve, 1));
    }
    expect(gated).toBe(true);

    const interrupted = await service.interrupt("ses_lead", "worker");
    expect(interrupted.interrupted).toBe(true);
    expect(interrupted.member.status).toBe("inactive");

    releaseGet();
    await resyncing;
    const team = await store.get("ses_lead");
    expect(team?.members[0]?.status).toBe("inactive");
  });

  test("list and task-list reads do not create a team", async () => {
    const { store, service } = setup();
    const summary = await service.list("ses_lead");
    expect(summary.members).toEqual([]);
    expect(summary.title).toBe("No team yet");
    const tasks = await service.listTasks("ses_lead");
    expect(tasks.tasks).toEqual([]);
    const messages = await service.listMessages("ses_lead");
    expect(messages.messages).toEqual([]);
    expect(await store.list()).toHaveLength(0);
  });

  test("resync restores running, failed, and inactive states from session data", async () => {
    const { runtime, store, service } = setup(4);
    const running = await service.spawn("ses_lead", {
      name: "running",
      task: "Run",
    });
    const failed = await service.spawn("ses_lead", {
      name: "failed",
      task: "Fail",
    });
    const finished = await service.spawn("ses_lead", {
      name: "finished",
      task: "Finish",
    });

    runtime.sessions.set(running.member.sessionID, {
      ...runtime.sessions.get(running.member.sessionID)!,
      time: { busy: 200, idle: 100 },
    });
    runtime.sessions.set(failed.member.sessionID, {
      ...runtime.sessions.get(failed.member.sessionID)!,
      outcome: "failed",
      time: { busy: 100, idle: 200 },
    });
    runtime.sessions.set(finished.member.sessionID, {
      ...runtime.sessions.get(finished.member.sessionID)!,
      outcome: "succeeded",
      time: { busy: 100, idle: 200 },
    });

    const team = await store.get("ses_lead");
    team!.members.find((member) => member.name === "finished")!.lastError =
      "old error";
    await store.put(team!);

    await service.resync();

    const after = await store.get("ses_lead");
    expect(
      after?.members.find((member) => member.name === "running")?.status,
    ).toBe("running");
    expect(
      after?.members.find((member) => member.name === "failed")?.status,
    ).toBe("failed");
    const finishedMember = after?.members.find(
      (member) => member.name === "finished",
    );
    expect(finishedMember?.status).toBe("inactive");
    expect(finishedMember?.lastError).toBeUndefined();
  });

  test("resync and hydrate remove a team whose lead session is gone", async () => {
    const { runtime, store, service } = setup();
    await service.spawn("ses_lead", { name: "reviewer", task: "Review" });
    runtime.sessions.delete("ses_lead");

    await service.resync();
    expect(await store.get("ses_lead")).toBeUndefined();

    runtime.sessions.set("ses_lead", { id: "ses_lead", title: "Lead session" });
    await service.spawn("ses_lead", { name: "again", task: "Again" });
    expect(await store.get("ses_lead")).toBeDefined();
    runtime.sessions.delete("ses_lead");
    const restarted = new TeamService({
      store,
      runtime,
      config: { ...DEFAULT_CONFIG },
      now: () => 500,
    });
    await restarted.hydrate();
    expect(await store.get("ses_lead")).toBeUndefined();
  });

  test("resync ignores teams from another location", async () => {
    const { runtime, store } = setup();
    const first = new TeamService({
      store,
      runtime,
      config: { ...DEFAULT_CONFIG },
      now: () => 100,
      location: "/project/a",
    });
    const second = new TeamService({
      store,
      runtime,
      config: { ...DEFAULT_CONFIG },
      now: () => 100,
      location: "/project/b",
    });
    const reviewer = await first.spawn("ses_lead", {
      name: "reviewer",
      task: "Review",
    });
    runtime.sessions.delete(reviewer.member.sessionID);

    await second.resync();
    let team = await store.get("ses_lead");
    expect(team?.members[0]?.status).toBe("running");
    await expect(
      second.send(reviewer.member.sessionID, {
        to: "lead",
        message: "cross-location",
      }),
    ).rejects.toThrow(TeamError);

    await first.resync();
    team = await store.get("ses_lead");
    expect(team?.members[0]?.status).toBe("removed");
  });

  test("a no-op interrupt leaves the member status unchanged", async () => {
    const { runtime, service } = setup();
    await service.spawn("ses_lead", { name: "reviewer", task: "Review" });
    runtime.interruptResult = false;

    const result = await service.interrupt("ses_lead", "reviewer");
    expect(result.interrupted).toBe(false);
    expect(result.member.status).toBe("running");
  });

  test("a no-op interrupt on a starting member leaves it starting and runnable", async () => {
    const { runtime, store, service } = setup();
    runtime.interruptResult = false;
    let releasePrompt!: () => void;
    runtime.promptGate = new Promise<void>((resolve) => {
      releasePrompt = resolve;
    });
    const spawning = service.spawn("ses_lead", { name: "worker", task: "Work" });
    try {
      for (let index = 0; index < 100; index += 1) {
        const team = await store.get("ses_lead");
        if (runtime.promptStarted > 0 && team?.members[0]?.status === "starting") {
          break;
        }
        await new Promise((resolve) => setTimeout(resolve, 1));
      }
      expect(runtime.promptStarted).toBeGreaterThan(0);
      const stored = await store.get("ses_lead");
      expect(stored?.members[0]?.status).toBe("starting");

      const result = await service.interrupt("ses_lead", "worker");
      expect(result.interrupted).toBe(false);
      expect(result.member.status).toBe("starting");
      expect(waitSatisfied(stored!, "member_idle", "worker", undefined)).toBe(
        false,
      );
    } finally {
      releasePrompt();
    }
    const spawned = await spawning;
    expect(spawned.member.status).toBe("running");
  });

  test("removal attempts interrupt even when the cached status is inactive", async () => {
    const { runtime, store, service } = setup();
    const reviewer = await service.spawn("ses_lead", {
      name: "reviewer",
      task: "Review",
    });
    const team = await store.get("ses_lead");
    team!.members[0]!.status = "inactive";
    await store.put(team!);

    await service.removeMember("ses_lead", "reviewer");
    expect(runtime.interrupts).toContain(reviewer.member.sessionID);
  });

  test("a removed member's in-flight wait is rejected", async () => {
    const { service } = setup();
    const reviewer = await service.spawn("ses_lead", {
      name: "reviewer",
      task: "Review",
    });
    const waiting = service.wait(reviewer.member.sessionID, 1000);
    const removal = service.removeMember("ses_lead", "reviewer");
    await expect(waiting).rejects.toThrow(TeamError);
    await removal;
  });

  test("a send that races with removal reports delivery failure", async () => {
    const { runtime, store, service } = setup();
    const reviewer = await service.spawn("ses_lead", {
      name: "reviewer",
      task: "Review",
    });
    let release!: () => void;
    runtime.promptGate = new Promise<void>((resolve) => {
      release = resolve;
    });

    const sending = service.send("ses_lead", {
      to: "reviewer",
      message: "racing message",
    });
    for (let index = 0; index < 100; index += 1) {
      if (runtime.promptStarted >= 2) break;
      await new Promise((resolve) => setTimeout(resolve, 1));
    }
    expect(runtime.promptStarted).toBeGreaterThanOrEqual(2);

    await service.removeMember("ses_lead", "reviewer");
    release();
    await expect(sending).rejects.toMatchObject({
      code: "MESSAGE_DELIVERY_FAILED",
    });
    const team = await store.get("ses_lead");
    expect(team?.messages[0]?.status).toBe("failed");
  });

  test("accepts empty optional descriptions and can clear them", async () => {
    const { service } = setup();
    const created = await service.createTask("ses_lead", {
      subject: "A",
      description: "",
    });
    expect(created.task.description).toBe("");

    const edited = await service.updateTask("ses_lead", {
      id: created.task.id,
      generation: created.task.generation,
      revision: created.task.revision,
      action: "edit",
      description: "",
    });
    expect(edited.task.description).toBe("");

    const spawned = await service.spawn("ses_lead", {
      name: "empty-description",
      task: "Do work",
      description: "",
    });
    expect(spawned.member.description).toBe("Do work");
  });

  test("rejects malformed inputs with a structured error", async () => {
    const { service } = setup();

    await expect(
      service.spawn("ses_lead", { task: null as any }),
    ).rejects.toMatchObject({ code: "INVALID_ARGUMENT" });
    await expect(
      service.createTask("ses_lead", {
        subject: "A",
        writeScopes: "src" as any,
      }),
    ).rejects.toMatchObject({ code: "INVALID_ARGUMENT" });
    await expect(
      service.send("ses_lead", { to: 42 as any, message: "hello" }),
    ).rejects.toMatchObject({ code: "INVALID_ARGUMENT" });
  });

  test("rejects a stale task generation after the team is re-created", async () => {
    const runtime = new FakeRuntime();
    const store = new MemoryTeamStore();
    let generation = 0;
    const service = new TeamService({
      store,
      runtime,
      config: { ...DEFAULT_CONFIG },
      now: () => 100,
      newGeneration: () => `gen-${++generation}`,
    });

    await service.spawn("ses_lead", { name: "reviewer", task: "First" });
    const firstTask = await service.createTask("ses_lead", { subject: "A" });
    expect(firstTask.task.generation).toBe("gen-1");

    await service.disband("ses_lead");
    await service.spawn("ses_lead", { name: "reviewer", task: "Second" });
    const secondTask = await service.createTask("ses_lead", { subject: "A" });
    expect(secondTask.task.generation).toBe("gen-2");
    expect(firstTask.task.id).toBe(secondTask.task.id);

    try {
      await service.updateTask("ses_lead", {
        id: firstTask.task.id,
        generation: firstTask.task.generation,
        revision: firstTask.task.revision,
        action: "claim",
      });
      throw new Error("expected stale generation to be rejected");
    } catch (error) {
      expect(error).toBeInstanceOf(TeamError);
      expect((error as TeamError).code).toBe("TASK_GENERATION_MISMATCH");
    }

    const team = await store.get("ses_lead");
    expect(team?.tasks[0]?.status).toBe("pending");
  });

  test("removes the child session when persistence fails after creation", async () => {
    const runtime = new FakeRuntime();
    const store = new FailingPutStore();
    const service = new TeamService({
      store,
      runtime,
      config: { ...DEFAULT_CONFIG },
      now: () => 100,
      newGeneration: () => "gen-1",
    });
    await service.spawn("ses_lead", { name: "one", task: "One" });
    store.failNextPut = true;

    let error: unknown;
    try {
      await service.spawn("ses_lead", { name: "two", task: "Two" });
    } catch (caught) {
      error = caught;
    }
    expect(error).toBeInstanceOf(TeamError);
    expect((error as TeamError).code).toBe("SPAWN_STORE_FAILED");
    expect(runtime.removedSessions).toEqual(["ses_child_2"]);
    expect((await store.get("ses_lead"))?.members).toHaveLength(1);
  });

  test("removes the session and worktree when persistence fails", async () => {
    const runtime = new FakeRuntime();
    const store = new FailingPutStore();
    const service = new TeamService({
      store,
      runtime,
      config: { ...DEFAULT_CONFIG },
      now: () => 100,
      newGeneration: () => "gen-1",
    });
    await service.spawn("ses_lead", { name: "one", task: "One" });
    store.failNextPut = true;

    let error: TeamError | undefined;
    try {
      await service.spawn("ses_lead", {
        name: "two",
        task: "Two",
        worktree: true,
      });
    } catch (caught) {
      error = caught as TeamError;
    }

    const directory = runtime.createdWorktrees[0]?.directory;
    expect(directory).toBeDefined();
    expect(error?.code).toBe("SPAWN_STORE_FAILED");
    expect(error?.details?.worktree).toBe(directory);
    expect(runtime.removedSessions).toEqual(["ses_child_2"]);
    expect(runtime.removedWorktrees).toEqual([directory!]);
    expect((await store.get("ses_lead"))?.members).toHaveLength(1);
  });

  test("does not overwrite a future-schema team record", async () => {
    const raw = {
      schemaVersion: 2,
      id: "ses_lead",
      leadSessionID: "ses_lead",
      futureField: "preserve me",
    };
    const values = new Map<string, unknown>([["team/ses_lead", raw]]);
    const storage = {
      get: async (key: string) => values.get(key),
      set: async (key: string, value: unknown) => {
        values.set(key, value);
      },
      remove: async (key: string) => {
        values.delete(key);
      },
      scan: async () => ({
        entries: [...values.entries()].map(([key, value]) => ({ key, value })),
      }),
    };
    const runtime = new FakeRuntime();
    const service = new TeamService({
      store: new PluginStorageTeamStore(storage as any),
      runtime,
      config: { ...DEFAULT_CONFIG },
      now: () => 100,
      newGeneration: () => "gen-1",
    });

    const errorSpy = spyOn(console, "error").mockImplementation(() => {});
    try {
      await expect(
        service.spawn("ses_lead", { name: "reviewer", task: "Review" }),
      ).rejects.toMatchObject({ code: "TEAM_SCHEMA_UNSUPPORTED" });
    } finally {
      errorSpy.mockRestore();
    }
    expect(values.get("team/ses_lead")).toEqual(raw);
  });

  test("adopts a legacy no-location team and backfills its location", async () => {
    const { runtime, store } = setup();
    await store.put(createTeamRecord("ses_lead", "Legacy", 1, "legacy-gen"));
    const service = new TeamService({
      store,
      runtime,
      config: { ...DEFAULT_CONFIG },
      now: () => 100,
      location: "/project/a",
    });

    await service.hydrate();

    expect((await store.get("ses_lead"))?.location).toBe("/project/a");
  });

  test("lets an isolated worktree member use team tools from its location", async () => {
    const runtime = new FakeRuntime();
    const store = new MemoryTeamStore();
    const leadService = new TeamService({
      store,
      runtime,
      config: { ...DEFAULT_CONFIG },
      now: () => 100,
      newGeneration: () => "gen-1",
      location: "/project/lead",
    });
    const reviewer = await leadService.spawn("ses_lead", {
      name: "reviewer",
      task: "Review",
      worktree: true,
    });
    const worktree = reviewer.member.worktree!;
    const memberService = new TeamService({
      store,
      runtime,
      config: { ...DEFAULT_CONFIG },
      now: () => 100,
      newGeneration: () => "gen-2",
      location: worktree,
    });

    const summary = await memberService.list(reviewer.member.sessionID);
    expect(summary.members[0]?.worktree).toBe(worktree);

    // A non-owning location must not write background status events for the
    // lead's team; a stale write could resurrect removed state.
    await memberService.handleEvent({
      type: "session.execution.interrupted",
      created: 200,
      data: { sessionID: reviewer.member.sessionID },
    });
    expect((await store.get("ses_lead"))?.members[0]?.status).toBe("running");

    const waiting = memberService.wait(reviewer.member.sessionID, 1_000);
    await leadService.handleEvent({
      type: "session.execution.succeeded",
      created: 201,
      data: { sessionID: reviewer.member.sessionID },
    });
    expect(await waiting).toMatchObject({ timedOut: false, aborted: false });

    const created = await memberService.createTask(reviewer.member.sessionID, {
      subject: "Worktree task",
    });
    expect(created.task.status).toBe("pending");
  });

  test("does not delete a legacy no-location team from a location that cannot see its lead", async () => {
    const { runtime, store } = setup();
    await store.put(createTeamRecord("ses_lead", "Legacy", 1, "legacy-gen"));
    runtime.sessions.delete("ses_lead");
    const service = new TeamService({
      store,
      runtime,
      config: { ...DEFAULT_CONFIG },
      now: () => 100,
      location: "/project/b",
    });

    const errorSpy = spyOn(console, "error").mockImplementation(() => {});
    try {
      await service.hydrate();
      await service.resync();
    } finally {
      errorSpy.mockRestore();
    }

    expect(await store.get("ses_lead")).toBeDefined();
  });

  test("does not let a non-owning location mutate an unlocated legacy team", async () => {
    const { runtime, store } = setup();
    const legacy = createTeamRecord("ses_lead", "Legacy", 1, "legacy-gen");
    legacy.members.push({
      name: "reviewer",
      sessionID: "ses_legacy_member",
      agent: "general",
      description: "Legacy member",
      status: "running",
      createdAt: 1,
      updatedAt: 1,
    });
    await store.put(legacy);
    runtime.sessions.set("ses_legacy_member", {
      id: "ses_legacy_member",
      parentID: "ses_lead",
      title: "Legacy member",
    });

    const service = new TeamService({
      store,
      runtime,
      config: { ...DEFAULT_CONFIG },
      now: () => 100,
      location: "/project/b",
    });

    await expect(
      service.createTask("ses_legacy_member", { subject: "Cross-location" }),
    ).rejects.toThrow(TeamError);
    expect((await store.get("ses_lead"))?.tasks).toHaveLength(0);
    expect((await store.get("ses_lead"))?.location).toBeUndefined();
  });

  test("tracks usage and enforces the per-member cost cap", async () => {
    const { runtime, store, service } = setup(3, { maxMemberCostUsd: 0.01 });
    const reviewer = await service.spawn("ses_lead", {
      name: "reviewer",
      task: "Review",
    });

    await service.handleEvent({
      type: "session.usage.updated",
      created: 200,
      data: {
        sessionID: reviewer.member.sessionID,
        cost: 0.02,
        tokens: {
          input: 100,
          output: 50,
          reasoning: 10,
          cache: { read: 5, write: 2 },
        },
      },
    });

    const team = await store.get("ses_lead");
    const member = team?.members[0];
    expect(member?.cost).toBe(0.02);
    expect(member?.tokens).toEqual({
      input: 100,
      output: 50,
      reasoning: 10,
      cacheRead: 5,
      cacheWrite: 2,
    });
    expect(member?.budgetExceeded).toBe(true);
    expect(member?.status).toBe("failed");
    expect(runtime.interrupts).toContain(reviewer.member.sessionID);

    await expect(
      service.send("ses_lead", { to: "reviewer", message: "more work" }),
    ).rejects.toMatchObject({ code: "MEMBER_BUDGET_EXCEEDED" });
  });

  test("reconciles the budget flag with the current cost cap after restart", async () => {
    const { runtime, store } = setup(3, { maxMemberCostUsd: 0.01 });
    const first = new TeamService({
      store,
      runtime,
      config: { ...DEFAULT_CONFIG, maxMemberCostUsd: 0.01 },
      now: () => 100,
    });
    const reviewer = await first.spawn("ses_lead", {
      name: "reviewer",
      task: "Review",
    });
    const stored = await store.get("ses_lead");
    stored!.members[0]!.cost = 0.02;
    stored!.members[0]!.budgetExceeded = true;
    stored!.members[0]!.status = "failed";
    stored!.members[0]!.lastError =
      "Cost cap exceeded: $0.0200 >= $0.0100.";
    await store.put(stored!);
    runtime.sessions.get(reviewer.member.sessionID)!.cost = 0.02;

    const relaxed = new TeamService({
      store,
      runtime,
      config: { ...DEFAULT_CONFIG, maxMemberCostUsd: 10 },
      now: () => 200,
    });
    await relaxed.hydrate();
    const after = await store.get("ses_lead");
    expect(after?.members[0]?.budgetExceeded).toBeUndefined();
    expect(after?.members[0]?.lastError).toBeUndefined();
    expect(after?.members[0]?.status).toBe("inactive");
    await expect(
      relaxed.send("ses_lead", { to: "reviewer", message: "more work" }),
    ).resolves.toMatchObject({ to: "reviewer" });
  });

  test("a per-member token cap fails, interrupts, and refuses further work (cost-less provider)", async () => {
    const { runtime, store, service } = setup(3, { maxMemberTokens: 1_000 });
    const reviewer = await service.spawn("ses_lead", {
      name: "reviewer",
      task: "Review",
    });

    await service.handleEvent({
      type: "session.usage.updated",
      data: {
        sessionID: reviewer.member.sessionID,
        cost: 0,
        tokens: {
          input: 100,
          output: 300,
          reasoning: 100,
          cacheRead: 400,
          cacheWrite: 100,
        },
      },
    });

    const member = (await store.get("ses_lead"))?.members[0];
    expect(member?.budgetExceeded).toBe(true);
    expect(member?.status).toBe("failed");
    expect(member?.lastError).toBe("Token cap exceeded: 1000 >= 1000 tokens.");
    expect(runtime.interrupts).toContain(reviewer.member.sessionID);
    await expect(
      service.send("ses_lead", { to: "reviewer", message: "more work" }),
    ).rejects.toMatchObject({ code: "MEMBER_BUDGET_EXCEEDED" });

    const summary = await service.list("ses_lead");
    expect(summary.budget).toEqual({
      cost: 0,
      tokens: 1000,
      maxCostUsd: 0,
      maxTokens: 0,
      exceeded: false,
    });
    expect(summary.members[0]?.budgetExceeded).toBe(true);

    // Raising the token cap clears the flag and cap error via the same
    // reconciliation the cost cap uses.
    const relaxed = new TeamService({
      store,
      runtime,
      config: { ...DEFAULT_CONFIG, maxMemberTokens: 5_000 },
      now: () => 200,
    });
    await relaxed.hydrate();
    const after = await store.get("ses_lead");
    expect(after?.members[0]?.budgetExceeded).toBeUndefined();
    expect(after?.members[0]?.lastError).toBeUndefined();
    expect(after?.members[0]?.status).toBe("inactive");
    await expect(
      relaxed.send("ses_lead", { to: "reviewer", message: "more work" }),
    ).resolves.toMatchObject({ to: "reviewer" });
  });

  test("an exhausted team token budget refuses new teammate work and keeps lead coordination", async () => {
    const { runtime, service } = setup(3, { maxTeamTokens: 1_000 });
    const alpha = await service.spawn("ses_lead", { name: "alpha", task: "A" });
    const beta = await service.spawn("ses_lead", { name: "beta", task: "B" });
    const tokens = (input: number) => ({
      input,
      output: 0,
      reasoning: 0,
      cacheRead: 0,
      cacheWrite: 0,
    });

    await service.handleEvent({
      type: "session.usage.updated",
      data: { sessionID: alpha.member.sessionID, cost: 0, tokens: tokens(600) },
    });
    let summary = await service.list("ses_lead");
    expect(summary.budget).toEqual({
      cost: 0,
      tokens: 600,
      maxCostUsd: 0,
      maxTokens: 1_000,
      exceeded: false,
    });

    await service.handleEvent({
      type: "session.usage.updated",
      data: { sessionID: beta.member.sessionID, cost: 0, tokens: tokens(500) },
    });
    summary = await service.list("ses_lead");
    expect(summary.budget).toMatchObject({ tokens: 1_100, exceeded: true });

    // Spawn, teammate-directed sends, teammate-owned task creation, claims
    // and reassignment to teammates are refused.
    await expect(
      service.spawn("ses_lead", { name: "gamma", task: "C" }),
    ).rejects.toMatchObject({ code: "TEAM_BUDGET_EXCEEDED" });
    await expect(
      service.send("ses_lead", { to: "alpha", message: "more" }),
    ).rejects.toMatchObject({ code: "TEAM_BUDGET_EXCEEDED" });
    await expect(
      service.createTask("ses_lead", { subject: "more", owner: "alpha" }),
    ).rejects.toMatchObject({ code: "TEAM_BUDGET_EXCEEDED" });

    // Lead coordination stays available: teammate → lead reports, lead-owned
    // tasks, and lead claims.
    const report = await service.send(alpha.member.sessionID, {
      to: "lead",
      message: "done",
    });
    expect(report.messageID).toBe("msg-1");
    const leadOwned = await service.createTask("ses_lead", {
      subject: "wrap up",
      owner: "lead",
    });
    expect(leadOwned.task.owner?.name).toBe("lead");
    const unowned = await service.createTask("ses_lead", {
      subject: "claimable",
    });
    await expect(
      service.updateTask(beta.member.sessionID, {
        id: unowned.task.id,
        generation: unowned.task.generation,
        revision: unowned.task.revision,
        action: "claim",
      }),
    ).rejects.toMatchObject({ code: "TEAM_BUDGET_EXCEEDED" });
    await expect(
      service.updateTask("ses_lead", {
        id: unowned.task.id,
        generation: unowned.task.generation,
        revision: unowned.task.revision,
        action: "reassign",
        owner: "beta",
      }),
    ).rejects.toMatchObject({ code: "TEAM_BUDGET_EXCEEDED" });
    const leadClaimed = await service.updateTask("ses_lead", {
      id: unowned.task.id,
      generation: unowned.task.generation,
      revision: unowned.task.revision,
      action: "claim",
    });
    expect(leadClaimed.task.status).toBe("in_progress");

    // Removing a member does not reset team spend: the tombstone's usage
    // still counts, so the cap stays exhausted (and sends to the removed
    // member fail as MEMBER_NOT_FOUND before budget checks).
    await service.removeMember("ses_lead", "alpha", { deleteSession: true });
    summary = await service.list("ses_lead");
    expect(summary.budget.tokens).toBe(1_100);
    expect(summary.budget.exceeded).toBe(true);
    await expect(
      service.send("ses_lead", { to: "beta", message: "more" }),
    ).rejects.toMatchObject({ code: "TEAM_BUDGET_EXCEEDED" });
  });

  test("a team cost cap refuses new work once aggregate member cost reaches it", async () => {
    const { service } = setup(3, { maxTeamCostUsd: 1.0 });
    const alpha = await service.spawn("ses_lead", { name: "alpha", task: "A" });
    await service.handleEvent({
      type: "session.usage.updated",
      data: {
        sessionID: alpha.member.sessionID,
        cost: 1.25,
        tokens: {
          input: 1,
          output: 1,
          reasoning: 0,
          cacheRead: 0,
          cacheWrite: 0,
        },
      },
    });

    const summary = await service.list("ses_lead");
    expect(summary.budget).toMatchObject({
      cost: 1.25,
      maxCostUsd: 1,
      exceeded: true,
    });
    // The team cap is admission control; the member is not failed by it.
    expect(summary.members[0]?.budgetExceeded).toBeUndefined();
    expect(summary.members[0]?.status).toBe("running");
    await expect(
      service.spawn("ses_lead", { name: "beta", task: "B" }),
    ).rejects.toMatchObject({ code: "TEAM_BUDGET_EXCEEDED" });
  });

  test("team budget totals survive removed-member tombstone eviction (#73)", async () => {
    // Run without a cap while generating history so spawns stay admissible;
    // the cap is applied on a restarted service below.
    const { runtime, store, service } = setup(3);
    const tokens = {
      input: 20,
      output: 0,
      reasoning: 0,
      cacheRead: 0,
      cacheWrite: 0,
    };
    for (let index = 0; index < 60; index += 1) {
      const member = await service.spawn("ses_lead", {
        name: `worker-${index}`,
        task: "Work",
      });
      await service.handleEvent({
        type: "session.usage.updated",
        data: { sessionID: member.member.sessionID, cost: 0.01, tokens },
      });
      await service.removeMember("ses_lead", `worker-${index}`, {
        deleteSession: true,
      });
    }

    // 60 removals: tombstones are capped at 50, so 10 rows were evicted and
    // their usage moved into the team's retired total.
    const summary = await service.list("ses_lead");
    expect(summary.members.length).toBe(50);
    expect(summary.budget.tokens).toBe(1_200);
    expect(summary.budget.cost).toBeCloseTo(0.6, 6);
    expect(summary.budget.maxTokens).toBe(0);
    expect(summary.budget.exceeded).toBe(false);
    const stored = await store.get("ses_lead");
    expect(stored?.retiredUsage?.tokens).toBe(200);
    expect(stored?.retiredUsage?.cost).toBeCloseTo(0.1, 6);

    // Totals survive a restart/hydrate (no recomputation from tombstones),
    // and the restored totals count against a cap configured afterwards.
    const restarted = new TeamService({
      store,
      runtime,
      config: { ...DEFAULT_CONFIG, maxTeamTokens: 1_000 },
      now: () => 100,
    });
    await restarted.hydrate();
    const after = await restarted.list("ses_lead");
    expect(after.budget.tokens).toBe(1_200);
    expect(after.budget.cost).toBeCloseTo(0.6, 6);
    expect(after.budget.exceeded).toBe(true);
    await expect(
      restarted.spawn("ses_lead", { name: "late", task: "Late" }),
    ).rejects.toMatchObject({ code: "TEAM_BUDGET_EXCEEDED" });
  });

  test("team budget admission takes precedence when both team and member caps are exhausted (#73)", async () => {
    const { service } = setup(3, { maxMemberTokens: 100, maxTeamTokens: 100 });
    const worker = await service.spawn("ses_lead", {
      name: "worker",
      task: "Work",
    });
    await service.handleEvent({
      type: "session.usage.updated",
      data: {
        sessionID: worker.member.sessionID,
        cost: 0,
        tokens: {
          input: 150,
          output: 0,
          reasoning: 0,
          cacheRead: 0,
          cacheWrite: 0,
        },
      },
    });

    await expect(
      service.send("ses_lead", { to: "worker", message: "more" }),
    ).rejects.toMatchObject({ code: "TEAM_BUDGET_EXCEEDED" });
    const created = await service.createTask("ses_lead", { subject: "A" });
    await expect(
      service.updateTask("ses_lead", {
        id: created.task.id,
        generation: created.task.generation,
        revision: created.task.revision,
        action: "reassign",
        owner: "worker",
      }),
    ).rejects.toMatchObject({ code: "TEAM_BUDGET_EXCEEDED" });
    await expect(
      service.updateTask(worker.member.sessionID, {
        id: created.task.id,
        generation: created.task.generation,
        revision: created.task.revision,
        action: "claim",
      }),
    ).rejects.toMatchObject({ code: "TEAM_BUDGET_EXCEEDED" });
  });

  test("re-arms the budget flag from persisted cost when the cap is lowered", async () => {
    const { runtime, store } = setup();
    const first = new TeamService({
      store,
      runtime,
      config: { ...DEFAULT_CONFIG, maxMemberCostUsd: 0 },
      now: () => 100,
    });
    const reviewer = await first.spawn("ses_lead", {
      name: "reviewer",
      task: "Review",
    });
    const stored = await store.get("ses_lead");
    stored!.members[0]!.cost = 0.02;
    await store.put(stored!);
    runtime.sessions.get(reviewer.member.sessionID)!.cost = 0.02;

    const strict = new TeamService({
      store,
      runtime,
      config: { ...DEFAULT_CONFIG, maxMemberCostUsd: 0.01 },
      now: () => 200,
    });
    await strict.hydrate();
    const member = (await store.get("ses_lead"))?.members[0];
    expect(member?.budgetExceeded).toBe(true);
    // The running member is failed and interrupted, exactly like the live
    // usage-event path — not merely flagged.
    expect(member?.status).toBe("failed");
    expect(member?.lastError).toContain("Cost cap exceeded");
    expect(runtime.interrupts).toContain(reviewer.member.sessionID);
    await expect(
      strict.send("ses_lead", { to: "reviewer", message: "more work" }),
    ).rejects.toMatchObject({ code: "MEMBER_BUDGET_EXCEEDED" });
  });

  test("resync fails and interrupts an over-budget running member", async () => {
    const { runtime, store, service } = setup(3, { maxMemberCostUsd: 0.01 });
    const reviewer = await service.spawn("ses_lead", {
      name: "reviewer",
      task: "Review",
    });
    runtime.sessions.get(reviewer.member.sessionID)!.cost = 0.05;
    runtime.sessions.get(reviewer.member.sessionID)!.time = {
      busy: 200,
      idle: 100,
    };

    await service.resync();

    const member = (await store.get("ses_lead"))?.members[0];
    expect(member?.budgetExceeded).toBe(true);
    expect(member?.status).toBe("failed");
    expect(runtime.interrupts).toContain(reviewer.member.sessionID);
  });

  test("hydrate flags an inactive over-budget member without interrupting", async () => {
    const { runtime, store, service } = setup(3, { maxMemberCostUsd: 0.01 });
    const reviewer = await service.spawn("ses_lead", {
      name: "reviewer",
      task: "Review",
    });
    await service.handleEvent({
      type: "session.idle",
      created: 200,
      data: { sessionID: reviewer.member.sessionID },
    });
    expect((await store.get("ses_lead"))?.members[0]?.status).toBe("inactive");
    runtime.sessions.get(reviewer.member.sessionID)!.cost = 0.05;
    const interruptsBefore = runtime.interrupts.length;

    const restarted = new TeamService({
      store,
      runtime,
      config: { ...DEFAULT_CONFIG, maxMemberCostUsd: 0.01 },
      now: () => 500,
    });
    await restarted.hydrate();

    const member = (await store.get("ses_lead"))?.members[0];
    expect(member?.budgetExceeded).toBe(true);
    expect(member?.status).toBe("inactive");
    expect(runtime.interrupts).toHaveLength(interruptsBefore);
  });

  test("stale usage events cannot un-trip the budget guard", async () => {
    const { runtime, store, service } = setup(3, { maxMemberCostUsd: 0.01 });
    const reviewer = await service.spawn("ses_lead", {
      name: "reviewer",
      task: "Review",
    });
    const usage = (cost: number, output: number) =>
      service.handleEvent({
        type: "session.usage.updated",
        created: 200,
        data: {
          sessionID: reviewer.member.sessionID,
          cost,
          tokens: { input: 1, output, reasoning: 0, cache: { read: 0, write: 0 } },
        },
      });
    await usage(0.05, 50);
    let member = (await store.get("ses_lead"))?.members[0];
    expect(member?.status).toBe("failed");
    expect(member?.cost).toBe(0.05);

    await usage(0.001, 1);
    member = (await store.get("ses_lead"))?.members[0];
    expect(member?.cost).toBe(0.05);
    expect(member?.tokens?.output).toBe(50);
    expect(member?.budgetExceeded).toBe(true);
    expect(member?.status).toBe("failed");
  });

  test("a failed budget interrupt is recorded on the member", async () => {
    const { runtime, store, service } = setup(3, { maxMemberCostUsd: 0.01 });
    const reviewer = await service.spawn("ses_lead", {
      name: "reviewer",
      task: "Review",
    });
    runtime.failNextInterrupt = true;
    const errorSpy = spyOn(console, "error").mockImplementation(() => {});
    try {
      await service.handleEvent({
        type: "session.usage.updated",
        created: 200,
        data: {
          sessionID: reviewer.member.sessionID,
          cost: 0.05,
          tokens: { input: 1, output: 1, reasoning: 0, cache: { read: 0, write: 0 } },
        },
      });
    } finally {
      errorSpy.mockRestore();
    }
    const member = (await store.get("ses_lead"))?.members[0];
    expect(member?.status).toBe("failed");
    expect(member?.lastError).toContain("Cost cap exceeded");
    expect(member?.lastError).toContain("Interrupt failed:");

    // A later higher-cost refresh updates the cap message but keeps the
    // interrupt-failure record.
    await service.handleEvent({
      type: "session.usage.updated",
      created: 201,
      data: {
        sessionID: reviewer.member.sessionID,
        cost: 0.09,
        tokens: { input: 1, output: 2, reasoning: 0, cache: { read: 0, write: 0 } },
      },
    });
    const refreshed = (await store.get("ses_lead"))?.members[0];
    expect(refreshed?.lastError).toContain("$0.0900");
    expect(refreshed?.lastError).toContain("Interrupt failed:");
  });

  test("keeps a budget-failed member failed through its interrupt event", async () => {
    const { runtime, store, service } = setup(3, { maxMemberCostUsd: 0.01 });
    const reviewer = await service.spawn("ses_lead", {
      name: "reviewer",
      task: "Review",
    });

    await service.handleEvent({
      type: "session.usage.updated",
      created: 200,
      data: {
        sessionID: reviewer.member.sessionID,
        cost: 0.02,
        tokens: { input: 1, output: 1, reasoning: 0, cache: { read: 0, write: 0 } },
      },
    });
    await service.handleEvent({
      type: "session.execution.interrupted",
      created: 201,
      data: { sessionID: reviewer.member.sessionID },
    });

    const member = (await store.get("ses_lead"))?.members[0];
    expect(member?.status).toBe("failed");
    expect(member?.budgetExceeded).toBe(true);
    expect(member?.lastError).toContain("Cost cap exceeded");

    runtime.sessions.get(reviewer.member.sessionID)!.time = {
      busy: 20,
      idle: 10,
    };
    await service.resync();
    const afterResync = (await store.get("ses_lead"))?.members[0];
    expect(afterResync?.status).toBe("failed");
    expect(afterResync?.lastError).toContain("Cost cap exceeded");
    expect(runtime.interrupts).toContain(reviewer.member.sessionID);
  });

  test("hydrate refreshes usage from session info", async () => {
    const { runtime, store, service } = setup();
    const reviewer = await service.spawn("ses_lead", {
      name: "reviewer",
      task: "Review",
    });
    runtime.sessions.set(reviewer.member.sessionID, {
      ...runtime.sessions.get(reviewer.member.sessionID)!,
      cost: 0.42,
      tokens: {
        input: 10,
        output: 20,
        reasoning: 5,
        cacheRead: 3,
        cacheWrite: 1,
      },
    });

    const restarted = new TeamService({
      store,
      runtime,
      config: { ...DEFAULT_CONFIG },
      now: () => 500,
    });
    await restarted.hydrate();

    const member = (await store.get("ses_lead"))?.members[0];
    expect(member?.cost).toBe(0.42);
    expect(member?.tokens?.output).toBe(20);
  });

  test("captures and validates a structured teammate result", async () => {
    const { runtime, service } = setup();
    const reviewer = await service.spawn("ses_lead", {
      name: "reviewer",
      task: "Return a summary",
      resultSchema: {
        type: "object",
        required: ["summary"],
        properties: { summary: { type: "string" } },
        additionalProperties: false,
      },
    });

    expect(runtime.prompts[0]?.text).toContain("Final result schema");
    expect(
      (await service.list("ses_lead")).members[0]?.hasResultSchema,
    ).toBe(true);

    runtime.lastReplies.set(
      reviewer.member.sessionID,
      JSON.stringify({ summary: "ok" }),
    );
    const valid = await service.getResult("ses_lead", "reviewer");
    expect(valid.valid).toBe(true);
    expect(valid.json).toEqual({ summary: "ok" });

    runtime.lastReplies.set(
      reviewer.member.sessionID,
      "```json\n{\"summary\":42}\n```",
    );
    const invalid = await service.getResult("ses_lead", "reviewer");
    expect(invalid.valid).toBe(false);
    expect(invalid.errors?.[0]?.path).toBe("/summary");

    runtime.lastReplies.set(reviewer.member.sessionID, "not json");
    const unparseable = await service.getResult("ses_lead", "reviewer");
    expect(unparseable.valid).toBe(false);
    expect(unparseable.errors?.[0]?.message).toContain("not valid JSON");
  });

  test("structured result parsing accepts a JSON fence after another code block", async () => {
    const { runtime, service } = setup();
    const reviewer = await service.spawn("ses_lead", {
      name: "reviewer",
      task: "Return a summary",
      resultSchema: {
        type: "object",
        required: ["summary"],
        properties: { summary: { type: "string" } },
        additionalProperties: false,
      },
    });
    runtime.lastReplies.set(
      reviewer.member.sessionID,
      "```ts\nconst x = 1;\n```\nFinal result:\n```json\n{\"summary\":\"done\"}\n```",
    );
    const result = await service.getResult("ses_lead", "reviewer");
    expect(result.valid).toBe(true);
    expect(result.json).toEqual({ summary: "done" });
    expect(result.source).toBe("last_reply");
  });

  test("structured result parsing accepts inline unlabeled JSON fences", async () => {
    const { runtime, service } = setup();
    const flagger = await service.spawn("ses_lead", {
      name: "flagger",
      task: "Return a boolean",
      resultSchema: { type: "boolean" },
    });
    runtime.lastReplies.set(flagger.member.sessionID, "```true```");
    const truthy = await service.getResult("ses_lead", "flagger");
    expect(truthy.valid).toBe(true);
    expect(truthy.json).toBe(true);

    const counter = await service.spawn("ses_lead", {
      name: "counter",
      task: "Return a number",
      resultSchema: { type: "number" },
    });
    runtime.lastReplies.set(counter.member.sessionID, "```42```");
    expect((await service.getResult("ses_lead", "counter")).json).toBe(42);

    const objector = await service.spawn("ses_lead", {
      name: "objector",
      task: "Return an object",
      resultSchema: {
        type: "object",
        required: ["summary"],
        properties: { summary: { type: "string" } },
      },
    });
    runtime.lastReplies.set(
      objector.member.sessionID,
      "Result: ```{\"summary\":\"done\"}```",
    );
    const object = await service.getResult("ses_lead", "objector");
    expect(object.valid).toBe(true);
    expect(object.json).toEqual({ summary: "done" });
  });

  test("a post-commit notification lookup failure does not fail the committed task mutation", async () => {
    const store = new FailingGetAfterPutStore();
    const runtime = new FakeRuntime();
    const service = new TeamService({
      store,
      runtime,
      config: { ...DEFAULT_CONFIG, maxMembers: 3, maxTasks: 10 },
      now: () => 100,
      newGeneration: () => "gen-1",
    });
    await service.spawn("ses_lead", { name: "reviewer", task: "Review" });
    const created = await service.createTask("ses_lead", {
      subject: "Task A",
    });
    const errorSpy = spyOn(console, "error").mockImplementation(() => {});
    let result: Awaited<ReturnType<TeamService["updateTask"]>>;
    try {
      store.failNextGetAfterPut = true;
      result = await service.updateTask("ses_lead", {
        id: created.task.id,
        generation: created.task.generation,
        revision: created.task.revision,
        action: "reassign",
        owner: "reviewer",
      });
    } finally {
      errorSpy.mockRestore();
    }
    // The committed mutation is returned as success with no notified owners.
    expect(result.task.status).toBe("in_progress");
    expect(result.task.owner?.name).toBe("reviewer");
    expect(result.notified).toBeUndefined();
    const stored = await store.get("ses_lead");
    expect(stored?.tasks[0]?.status).toBe("in_progress");
    expect(stored?.tasks[0]?.revision).toBe(2);
    // No wake-up prompt was delivered because the lookup failed before send.
    expect(
      runtime.prompts.filter((prompt) => prompt.metadata?.teamMessageID),
    ).toHaveLength(0);
  });

  test("schema member completion requires a valid result payload", async () => {
    const { runtime, store, service } = setup();
    const reviewer = await service.spawn("ses_lead", {
      name: "reviewer",
      task: "Return a summary",
      resultSchema: {
        type: "object",
        required: ["summary"],
        properties: { summary: { type: "string" } },
        additionalProperties: false,
      },
    });
    const created = await service.createTask("ses_lead", { subject: "Summarize" });
    const claimed = await service.updateTask(reviewer.member.sessionID, {
      id: created.task.id,
      revision: created.task.revision,
      action: "claim",
    });

    // No payload (and no reply yet): gated, with guidance to retry with result.
    await expect(
      service.updateTask(reviewer.member.sessionID, {
        id: claimed.task.id,
        revision: claimed.task.revision,
        action: "complete",
      }),
    ).rejects.toMatchObject({
      code: "RESULT_INVALID",
      details: {
        errors: [
          {
            path: "",
            message:
              "Missing result payload for schema-gated completion; supply result in the complete call.",
          },
        ],
      },
    });

    // A valid pre-existing reply no longer substitutes for the payload.
    runtime.lastReplies.set(
      reviewer.member.sessionID,
      JSON.stringify({ summary: "done" }),
    );
    await expect(
      service.updateTask(reviewer.member.sessionID, {
        id: claimed.task.id,
        revision: claimed.task.revision,
        action: "complete",
      }),
    ).rejects.toMatchObject({ code: "RESULT_INVALID" });

    // Invalid payload: gated, task stays in progress at the same revision,
    // and nothing is stored.
    await expect(
      service.updateTask(reviewer.member.sessionID, {
        id: claimed.task.id,
        revision: claimed.task.revision,
        action: "complete",
        result: { summary: 42 },
      }),
    ).rejects.toMatchObject({
      code: "RESULT_INVALID",
      details: { errors: [{ path: "/summary" }] },
    });
    const afterGate = await service.getTask("ses_lead", created.task.id);
    expect(afterGate.task.status).toBe("in_progress");
    expect(afterGate.task.revision).toBe(claimed.task.revision);
    expect((await store.get("ses_lead"))?.members[0]?.storedResult).toBeUndefined();

    // Corrected payload at the same revision completes and is stored.
    const completed = await service.updateTask(reviewer.member.sessionID, {
      id: claimed.task.id,
      revision: claimed.task.revision,
      action: "complete",
      result: { summary: "done" },
    });
    expect(completed.task.status).toBe("completed");
    expect((await store.get("ses_lead"))?.members[0]?.storedResult).toEqual({
      value: { summary: "done" },
      taskID: created.task.id,
      completedAt: 100,
    });

    // The lead may still complete on the member's behalf (explicit override,
    // no payload required, nothing stored).
    const second = await service.createTask("ses_lead", { subject: "Second" });
    const claimedSecond = await service.updateTask(reviewer.member.sessionID, {
      id: second.task.id,
      revision: second.task.revision,
      action: "claim",
    });
    const leadCompleted = await service.updateTask("ses_lead", {
      id: claimedSecond.task.id,
      revision: claimedSecond.task.revision,
      action: "complete",
    });
    expect(leadCompleted.task.status).toBe("completed");
    expect((await store.get("ses_lead"))?.members[0]?.storedResult?.taskID).toBe(
      created.task.id,
    );
  });

  test("schema member completes with a payload in the natural ordering", async () => {
    const { runtime, service } = setup();
    const reviewer = await service.spawn("ses_lead", {
      name: "reviewer",
      task: "Return a summary",
      resultSchema: {
        type: "object",
        required: ["summary"],
        properties: { summary: { type: "string" } },
        additionalProperties: false,
      },
    });
    const created = await service.createTask("ses_lead", { subject: "Summarize" });
    const claimed = await service.updateTask(reviewer.member.sessionID, {
      id: created.task.id,
      revision: created.task.revision,
      action: "claim",
    });
    // What a real teammate's latest text looks like at completion time:
    // prose accompanying the tool call (or nothing at all).
    runtime.lastReplies.set(
      reviewer.member.sessionID,
      "Work is finished; completing the task now.",
    );

    const completed = await service.updateTask(reviewer.member.sessionID, {
      id: claimed.task.id,
      revision: claimed.task.revision,
      action: "complete",
      result: { summary: "done" },
    });
    expect(completed.task.status).toBe("completed");

    const summary = await service.list("ses_lead");
    expect(summary.members[0]?.hasStoredResult).toBe(true);

    // The final reply produced afterwards does not replace the stored payload.
    runtime.lastReplies.set(
      reviewer.member.sessionID,
      "All done — summary is in the completion result.",
    );
    const result = await service.getResult("ses_lead", "reviewer");
    expect(result.valid).toBe(true);
    expect(result.json).toEqual({ summary: "done" });
    expect(result.source).toBe("completion_payload");
    expect(result.taskID).toBe(created.task.id);
  });

  test("completion gate defers to authoritative task errors", async () => {
    const { store, service } = setup();
    const schema = {
      type: "object",
      required: ["summary"],
      properties: { summary: { type: "string" } },
    };
    const reviewer = await service.spawn("ses_lead", {
      name: "reviewer",
      task: "Return a summary",
      resultSchema: schema,
    });
    const other = await service.spawn("ses_lead", {
      name: "other",
      task: "Other work",
    });
    const created = await service.createTask("ses_lead", { subject: "Summarize" });
    const claimed = await service.updateTask(reviewer.member.sessionID, {
      id: created.task.id,
      revision: created.task.revision,
      action: "claim",
    });
    const pending = await service.createTask("ses_lead", { subject: "Later" });
    // A schema-invalid payload below must not mask the real task errors:
    // ineligible completions validate nothing and store nothing.
    const invalid = { summary: 42 };

    await expect(
      service.updateTask(reviewer.member.sessionID, {
        id: "task-999",
        revision: 1,
        action: "complete",
        result: invalid,
      }),
    ).rejects.toMatchObject({ code: "TASK_NOT_FOUND" });
    // Another member completing the reviewer's task is forbidden (the other
    // member has no schema, so this also proves the gate did not run).
    await expect(
      service.updateTask(other.member.sessionID, {
        id: claimed.task.id,
        revision: claimed.task.revision,
        action: "complete",
        result: invalid,
      }),
    ).rejects.toMatchObject({ code: "TASK_FORBIDDEN" });
    await expect(
      service.updateTask(reviewer.member.sessionID, {
        id: pending.task.id,
        revision: pending.task.revision,
        action: "complete",
        result: invalid,
      }),
    ).rejects.toMatchObject({ code: "TASK_NOT_IN_PROGRESS" });
    await expect(
      service.updateTask(reviewer.member.sessionID, {
        id: claimed.task.id,
        revision: claimed.task.revision - 1,
        action: "complete",
        result: invalid,
      }),
    ).rejects.toMatchObject({ code: "TASK_STALE_REVISION" });

    // The eligible completion is gated by the invalid payload.
    await expect(
      service.updateTask(reviewer.member.sessionID, {
        id: claimed.task.id,
        revision: claimed.task.revision,
        action: "complete",
        result: invalid,
      }),
    ).rejects.toMatchObject({ code: "RESULT_INVALID" });
    expect((await store.get("ses_lead"))?.members[0]?.storedResult).toBeUndefined();
  });

  test("a stale-revision payload completion stores nothing", async () => {
    const { store, service } = setup();
    const schema = {
      type: "object",
      required: ["summary"],
      properties: { summary: { type: "string" } },
    };
    const reviewer = await service.spawn("ses_lead", {
      name: "reviewer",
      task: "Return a summary",
      resultSchema: schema,
    });
    await service.spawn("ses_lead", { name: "other", task: "Other work" });
    const created = await service.createTask("ses_lead", { subject: "Summarize" });
    const claimed = await service.updateTask(reviewer.member.sessionID, {
      id: created.task.id,
      revision: created.task.revision,
      action: "claim",
    });

    // The lead reassigns the task (revision advances); the reviewer's
    // in-flight completion at the old revision must not land or store.
    await service.updateTask("ses_lead", {
      id: claimed.task.id,
      revision: claimed.task.revision,
      action: "reassign",
      owner: "other",
    });
    await expect(
      service.updateTask(reviewer.member.sessionID, {
        id: claimed.task.id,
        revision: claimed.task.revision,
        action: "complete",
        result: { summary: "done" },
      }),
    ).rejects.toMatchObject({ code: "TASK_STALE_REVISION" });

    const after = await service.getTask("ses_lead", claimed.task.id);
    expect(after.task.status).toBe("in_progress");
    expect(after.task.owner?.name).toBe("other");
    expect((await store.get("ses_lead"))?.members[0]?.storedResult).toBeUndefined();
  });

  test("a stored payload is bound to its task and cannot complete the next task", async () => {
    const { runtime, store, service } = setup();
    const reviewer = await service.spawn("ses_lead", {
      name: "reviewer",
      task: "Return a summary",
      resultSchema: {
        type: "object",
        required: ["summary"],
        properties: { summary: { type: "string" } },
      },
    });
    const first = await service.createTask("ses_lead", { subject: "One" });
    const claimedFirst = await service.updateTask(reviewer.member.sessionID, {
      id: first.task.id,
      revision: first.task.revision,
      action: "claim",
    });
    const doneFirst = await service.updateTask(reviewer.member.sessionID, {
      id: claimedFirst.task.id,
      revision: claimedFirst.task.revision,
      action: "complete",
      result: { summary: "one" },
    });
    expect(doneFirst.task.status).toBe("completed");

    // Duplicate completion of the finished task is rejected and the stored
    // payload is not overwritten.
    await expect(
      service.updateTask(reviewer.member.sessionID, {
        id: doneFirst.task.id,
        revision: doneFirst.task.revision,
        action: "complete",
        result: { summary: "overwrite" },
      }),
    ).rejects.toMatchObject({ code: "TASK_NOT_IN_PROGRESS" });
    expect(
      (await store.get("ses_lead"))?.members[0]?.storedResult?.value,
    ).toEqual({ summary: "one" });

    // Neither the stored payload nor a stale valid reply completes task 2.
    const second = await service.createTask("ses_lead", { subject: "Two" });
    const claimedSecond = await service.updateTask(reviewer.member.sessionID, {
      id: second.task.id,
      revision: second.task.revision,
      action: "claim",
    });
    runtime.lastReplies.set(
      reviewer.member.sessionID,
      JSON.stringify({ summary: "one" }),
    );
    await expect(
      service.updateTask(reviewer.member.sessionID, {
        id: claimedSecond.task.id,
        revision: claimedSecond.task.revision,
        action: "complete",
      }),
    ).rejects.toMatchObject({ code: "RESULT_INVALID" });

    const doneSecond = await service.updateTask(reviewer.member.sessionID, {
      id: claimedSecond.task.id,
      revision: claimedSecond.task.revision,
      action: "complete",
      result: { summary: "two" },
    });
    expect(doneSecond.task.status).toBe("completed");
    const stored = (await store.get("ses_lead"))?.members[0]?.storedResult;
    expect(stored?.value).toEqual({ summary: "two" });
    expect(stored?.taskID).toBe(second.task.id);
    const result = await service.getResult("ses_lead", "reviewer");
    expect(result.json).toEqual({ summary: "two" });
    expect(result.taskID).toBe(second.task.id);
  });

  test("non-object and null payloads validate against matching schemas", async () => {
    const { service } = setup(3);
    const lister = await service.spawn("ses_lead", {
      name: "lister",
      task: "List things",
      resultSchema: {
        type: "array",
        items: { type: "string" },
      },
    });
    const listTask = await service.createTask("ses_lead", { subject: "List" });
    const claimedList = await service.updateTask(lister.member.sessionID, {
      id: listTask.task.id,
      revision: listTask.task.revision,
      action: "claim",
    });
    const doneList = await service.updateTask(lister.member.sessionID, {
      id: claimedList.task.id,
      revision: claimedList.task.revision,
      action: "complete",
      result: ["a", "b"],
    });
    expect(doneList.task.status).toBe("completed");
    const listResult = await service.getResult("ses_lead", "lister");
    expect(listResult.valid).toBe(true);
    expect(listResult.json).toEqual(["a", "b"]);

    const nuller = await service.spawn("ses_lead", {
      name: "nuller",
      task: "Return null",
      resultSchema: { type: "null" },
    });
    const nullTask = await service.createTask("ses_lead", { subject: "Null" });
    const claimedNull = await service.updateTask(nuller.member.sessionID, {
      id: nullTask.task.id,
      revision: nullTask.task.revision,
      action: "claim",
    });
    const doneNull = await service.updateTask(nuller.member.sessionID, {
      id: claimedNull.task.id,
      revision: claimedNull.task.revision,
      action: "complete",
      result: null,
    });
    expect(doneNull.task.status).toBe("completed");
    const nullResult = await service.getResult("ses_lead", "nuller");
    expect(nullResult.valid).toBe(true);
    expect(nullResult.json).toBeNull();
    expect(nullResult.source).toBe("completion_payload");
  });

  test("lead completion payload is validated and stored on the owner", async () => {
    const { store, service } = setup();
    const reviewer = await service.spawn("ses_lead", {
      name: "reviewer",
      task: "Return a summary",
      resultSchema: {
        type: "object",
        required: ["summary"],
        properties: { summary: { type: "string" } },
      },
    });
    const created = await service.createTask("ses_lead", { subject: "Summarize" });
    const claimed = await service.updateTask(reviewer.member.sessionID, {
      id: created.task.id,
      revision: created.task.revision,
      action: "claim",
    });

    // Invalid lead payload fails loudly; omitting the payload is the override.
    await expect(
      service.updateTask("ses_lead", {
        id: claimed.task.id,
        revision: claimed.task.revision,
        action: "complete",
        result: { summary: 42 },
      }),
    ).rejects.toMatchObject({ code: "RESULT_INVALID" });
    expect((await store.get("ses_lead"))?.members[0]?.storedResult).toBeUndefined();

    const completed = await service.updateTask("ses_lead", {
      id: claimed.task.id,
      revision: claimed.task.revision,
      action: "complete",
      result: { summary: "from lead" },
    });
    expect(completed.task.status).toBe("completed");
    expect((await store.get("ses_lead"))?.members[0]?.storedResult?.value).toEqual({
      summary: "from lead",
    });

    // A payload with nowhere to store it (lead-owned task) is rejected.
    const leadOwned = await service.createTask("ses_lead", { subject: "Lead task" });
    const assigned = await service.updateTask("ses_lead", {
      id: leadOwned.task.id,
      revision: leadOwned.task.revision,
      action: "reassign",
      owner: "lead",
    });
    await expect(
      service.updateTask("ses_lead", {
        id: assigned.task.id,
        revision: assigned.task.revision,
        action: "complete",
        result: { summary: "nowhere" },
      }),
    ).rejects.toMatchObject({ code: "INVALID_ARGUMENT" });
    expect((await service.getTask("ses_lead", assigned.task.id)).task.status).toBe(
      "in_progress",
    );
  });

  test("result payloads on non-complete actions and malformed payloads are rejected", async () => {
    const { service } = setup();
    const reviewer = await service.spawn("ses_lead", {
      name: "reviewer",
      task: "Return a summary",
      resultSchema: {
        type: "object",
        required: ["summary"],
        properties: { summary: { type: "string" } },
      },
    });
    const created = await service.createTask("ses_lead", { subject: "Summarize" });

    await expect(
      service.updateTask(reviewer.member.sessionID, {
        id: created.task.id,
        revision: created.task.revision,
        action: "claim",
        result: { summary: "early" },
      }),
    ).rejects.toMatchObject({ code: "INVALID_ARGUMENT" });

    const claimed = await service.updateTask(reviewer.member.sessionID, {
      id: created.task.id,
      revision: created.task.revision,
      action: "claim",
    });

    const cyclic: Record<string, unknown> = {};
    cyclic.self = cyclic;
    await expect(
      service.updateTask(reviewer.member.sessionID, {
        id: claimed.task.id,
        revision: claimed.task.revision,
        action: "complete",
        result: cyclic,
      }),
    ).rejects.toMatchObject({ code: "INVALID_ARGUMENT" });

    await expect(
      service.updateTask(reviewer.member.sessionID, {
        id: claimed.task.id,
        revision: claimed.task.revision,
        action: "complete",
        result: { summary: "x".repeat(70_000) },
      }),
    ).rejects.toMatchObject({ code: "INVALID_ARGUMENT" });

    const after = await service.getTask("ses_lead", created.task.id);
    expect(after.task.status).toBe("in_progress");
    expect(after.task.revision).toBe(claimed.task.revision);
  });

  test("completion payload size boundary is exact", async () => {
    const { service } = setup();
    const plain = await service.spawn("ses_lead", {
      name: "plain",
      task: "Plain work",
    });
    const created = await service.createTask("ses_lead", { subject: "Plain" });
    const claimed = await service.updateTask(plain.member.sessionID, {
      id: created.task.id,
      revision: created.task.revision,
      action: "claim",
    });

    // Serialized (with JSON quotes) one byte over 64 KiB: rejected pre-lock.
    const over = "x".repeat(64 * 1024 - 1);
    expect(JSON.stringify(over).length).toBe(64 * 1024 + 1);
    await expect(
      service.updateTask(plain.member.sessionID, {
        id: claimed.task.id,
        revision: claimed.task.revision,
        action: "complete",
        result: over,
      }),
    ).rejects.toMatchObject({ code: "INVALID_ARGUMENT" });

    // Exactly 64 KiB serialized: allowed.
    const exact = "x".repeat(64 * 1024 - 2);
    expect(JSON.stringify(exact).length).toBe(64 * 1024);
    const completed = await service.updateTask(plain.member.sessionID, {
      id: claimed.task.id,
      revision: claimed.task.revision,
      action: "complete",
      result: exact,
    });
    expect(completed.task.status).toBe("completed");
  });

  test("payload completion against a legacy async schema fails INVALID_RESULT_SCHEMA", async () => {
    const { store, service } = setup();
    const plain = await service.spawn("ses_lead", {
      name: "plain",
      task: "Plain work",
    });
    const created = await service.createTask("ses_lead", { subject: "Plain" });
    const claimed = await service.updateTask(plain.member.sessionID, {
      id: created.task.id,
      revision: created.task.revision,
      action: "claim",
    });
    const team = await store.get("ses_lead");
    team!.members[0]!.resultSchema = { $async: true, type: "object" };
    await store.put(team!);

    await expect(
      service.updateTask(plain.member.sessionID, {
        id: claimed.task.id,
        revision: claimed.task.revision,
        action: "complete",
        result: { summary: "done" },
      }),
    ).rejects.toMatchObject({ code: "INVALID_RESULT_SCHEMA" });
    const after = await service.getTask("ses_lead", created.task.id);
    expect(after.task.status).toBe("in_progress");
    expect((await store.get("ses_lead"))?.members[0]?.storedResult).toBeUndefined();
  });

  test("payload completion wakes dependents; a failed payload wakes nobody", async () => {
    const { runtime, store, service } = setup();
    const reviewer = await service.spawn("ses_lead", {
      name: "reviewer",
      task: "Return a summary",
      resultSchema: {
        type: "object",
        required: ["summary"],
        properties: { summary: { type: "string" } },
      },
    });
    const writer = await service.spawn("ses_lead", {
      name: "writer",
      task: "Write",
    });
    const blocker = await service.createTask("ses_lead", { subject: "Blocker" });
    const dependent = await service.createTask("ses_lead", {
      subject: "Dependent",
      blockedBy: [blocker.task.id],
    });
    const team = await store.get("ses_lead");
    const seeded = team!.tasks.find((t) => t.id === dependent.task.id)!;
    seeded.owner = { sessionID: writer.member.sessionID, name: "writer" };
    await store.put(team!);

    const claimed = await service.updateTask(reviewer.member.sessionID, {
      id: blocker.task.id,
      revision: blocker.task.revision,
      action: "claim",
    });
    const promptsBefore = runtime.prompts.length;
    await expect(
      service.updateTask(reviewer.member.sessionID, {
        id: claimed.task.id,
        revision: claimed.task.revision,
        action: "complete",
        result: { summary: 42 },
      }),
    ).rejects.toMatchObject({ code: "RESULT_INVALID" });
    expect(runtime.prompts).toHaveLength(promptsBefore);

    const completed = await service.updateTask(reviewer.member.sessionID, {
      id: claimed.task.id,
      revision: claimed.task.revision,
      action: "complete",
      result: { summary: "done" },
    });
    expect(completed.notified).toEqual(["writer"]);
  });

  test("reopening a task clears only its own stored result", async () => {
    const { runtime, store, service } = setup();
    const reviewer = await service.spawn("ses_lead", {
      name: "reviewer",
      task: "Return a summary",
      resultSchema: {
        type: "object",
        required: ["summary"],
        properties: { summary: { type: "string" } },
      },
    });
    async function completeOne(subject: string, summary: string) {
      const created = await service.createTask("ses_lead", { subject });
      const claimed = await service.updateTask(reviewer.member.sessionID, {
        id: created.task.id,
        revision: created.task.revision,
        action: "claim",
      });
      return service.updateTask(reviewer.member.sessionID, {
        id: claimed.task.id,
        revision: claimed.task.revision,
        action: "complete",
        result: { summary },
      });
    }
    const first = await completeOne("One", "one");
    const second = await completeOne("Two", "two");
    expect((await store.get("ses_lead"))?.members[0]?.storedResult?.taskID).toBe(
      second.task.id,
    );

    // Reopening the earlier task must not clear the later task's result.
    await service.updateTask("ses_lead", {
      id: first.task.id,
      revision: first.task.revision,
      action: "reopen",
    });
    expect((await store.get("ses_lead"))?.members[0]?.storedResult?.taskID).toBe(
      second.task.id,
    );

    await service.updateTask("ses_lead", {
      id: second.task.id,
      revision: second.task.revision,
      action: "reopen",
    });
    expect((await store.get("ses_lead"))?.members[0]?.storedResult).toBeUndefined();

    // With no stored payload, team_result falls back to the last reply.
    runtime.lastReplies.set(
      reviewer.member.sessionID,
      JSON.stringify({ summary: "from reply" }),
    );
    const result = await service.getResult("ses_lead", "reviewer");
    expect(result.source).toBe("last_reply");
    expect(result.json).toEqual({ summary: "from reply" });
  });

  test("a no-schema member payload is stored; absent payload keeps the reply path", async () => {
    const { runtime, service } = setup();
    const plain = await service.spawn("ses_lead", {
      name: "plain",
      task: "Plain work",
    });
    const created = await service.createTask("ses_lead", { subject: "Plain" });
    const claimed = await service.updateTask(plain.member.sessionID, {
      id: created.task.id,
      revision: created.task.revision,
      action: "claim",
    });
    const completed = await service.updateTask(plain.member.sessionID, {
      id: claimed.task.id,
      revision: claimed.task.revision,
      action: "complete",
      result: { note: "free-form" },
    });
    expect(completed.task.status).toBe("completed");
    runtime.lastReplies.set(plain.member.sessionID, "final prose");
    const stored = await service.getResult("ses_lead", "plain");
    expect(stored.source).toBe("completion_payload");
    expect(stored.json).toEqual({ note: "free-form" });
    expect(stored.valid).toBe(true);
  });

  test("validates schemas with $id and rejects async schemas", async () => {
    const { runtime, store, service } = setup();
    const reviewer = await service.spawn("ses_lead", {
      name: "reviewer",
      task: "Return a summary",
      resultSchema: {
        $id: "https://example.com/review",
        type: "object",
        required: ["summary"],
        properties: { summary: { type: "string" } },
      },
    });
    runtime.lastReplies.set(
      reviewer.member.sessionID,
      JSON.stringify({ summary: "ok" }),
    );
    const result = await service.getResult("ses_lead", "reviewer");
    expect(result.valid).toBe(true);
    expect(result.json).toEqual({ summary: "ok" });

    // A second schema with the same $id must not collide in Ajv.
    await service.spawn("ses_lead", {
      name: "second",
      task: "Return a summary",
      resultSchema: {
        $id: "https://example.com/review",
        type: "object",
        required: ["summary"],
        properties: { summary: { type: "string" } },
      },
    });

    await expect(
      service.spawn("ses_lead", {
        name: "async",
        task: "Return a summary",
        resultSchema: { $async: true, type: "object" },
      }),
    ).rejects.toMatchObject({ code: "INVALID_RESULT_SCHEMA" });

    // A legacy stored async schema is rejected at read time too.
    const legacy = await service.spawn("ses_lead", {
      name: "legacy",
      task: "Return a summary",
    });
    const storeTeam = await store.get("ses_lead");
    const member = storeTeam?.members.find(
      (item) => item.sessionID === legacy.member.sessionID,
    );
    member!.resultSchema = { $async: true, type: "object" };
    runtime.lastReplies.set(legacy.member.sessionID, '{"summary":"ok"}');
    await store.put(storeTeam!);
    await expect(service.getResult("ses_lead", "legacy")).rejects.toMatchObject(
      { code: "INVALID_RESULT_SCHEMA" },
    );
  });

  test("reads an unstructured result and exposes parsed JSON when present", async () => {
    const { runtime, service } = setup();
    const reviewer = await service.spawn("ses_lead", {
      name: "reviewer",
      task: "Return a result",
    });
    runtime.lastReplies.set(
      reviewer.member.sessionID,
      'Final: {"answer":42}',
    );
    const result = await service.getResult("ses_lead", "reviewer");
    expect(result.valid).toBe(true);
    expect(result.text).toContain('"answer":42');
    expect(result.json).toBeUndefined();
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
    expect(runtime.removedSessions).toEqual([]);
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

  test("deletes the child session only when remove requests it", async () => {
    const { runtime, service } = setup();
    const reviewer = await service.spawn("ses_lead", {
      name: "reviewer",
      task: "Review",
    });

    const removed = await service.removeMember("ses_lead", "reviewer", {
      deleteSession: true,
    });
    expect(removed.sessionDeleteError).toBeUndefined();
    expect(runtime.removedSessions).toEqual([reviewer.member.sessionID]);
    expect(runtime.sessions.has(reviewer.member.sessionID)).toBe(false);
  });

  test("keeps a member's worktree unless removal is requested", async () => {
    const { runtime, store, service } = setup();
    const reviewer = await service.spawn("ses_lead", {
      name: "reviewer",
      task: "Review",
      worktree: true,
    });
    const directory = reviewer.member.worktree!;

    const removed = await service.removeMember("ses_lead", "reviewer");
    expect(removed.worktreeRemoved).toBeUndefined();
    expect(removed.worktreeRemoveError).toBeUndefined();
    expect(runtime.removedWorktrees).toEqual([]);
    expect((await store.get("ses_lead"))?.members[0]?.worktree).toBe(directory);
  });

  test("removes a member's worktree when requested", async () => {
    const { runtime, service } = setup();
    const reviewer = await service.spawn("ses_lead", {
      name: "reviewer",
      task: "Review",
      worktree: true,
    });
    const directory = reviewer.member.worktree!;

    const removed = await service.removeMember("ses_lead", "reviewer", {
      removeWorktree: true,
    });
    expect(removed.worktreeRemoved).toBe(directory);
    expect(removed.worktreeRemoveError).toBeUndefined();
    expect(runtime.removedWorktrees).toEqual([directory]);
  });

  test("reports a worktree removal failure without failing member removal", async () => {
    const { runtime, service } = setup();
    const reviewer = await service.spawn("ses_lead", {
      name: "reviewer",
      task: "Review",
      worktree: true,
    });
    runtime.failNextWorktreeRemove = true;

    const removed = await service.removeMember("ses_lead", "reviewer", {
      removeWorktree: true,
    });
    expect(removed.member.status).toBe("removed");
    expect(removed.worktreeRemoved).toBeUndefined();
    expect(removed.worktreeRemoveError).toContain(
      "simulated worktree remove failure",
    );
    expect(runtime.removedWorktrees).toEqual([]);
  });

  test("disbands a team and interrupts active members", async () => {
    const { runtime, store, service } = setup();
    const one = await service.spawn("ses_lead", { name: "one", task: "One" });
    const two = await service.spawn("ses_lead", { name: "two", task: "Two" });

    const result = await service.disband("ses_lead");
    expect(result.interrupted.sort()).toEqual(["one", "two"]);
    expect(result.deletedSessions).toEqual([]);
    expect(result.removedWorktrees).toEqual([]);
    expect(runtime.removedSessions).toEqual([]);
    expect(runtime.removedWorktrees).toEqual([]);
    expect(runtime.interrupts.sort()).toEqual(
      [one.member.sessionID, two.member.sessionID].sort(),
    );
    expect(await store.get("ses_lead")).toBeUndefined();
    await expect(service.list(one.member.sessionID)).rejects.toThrow(TeamError);
    await expect(service.disband("ses_lead")).rejects.toThrow(TeamError);
  });

  test("removes recorded worktrees on disband only when requested", async () => {
    const { runtime, service } = setup();
    const one = await service.spawn("ses_lead", {
      name: "one",
      task: "One",
      worktree: true,
    });
    const two = await service.spawn("ses_lead", {
      name: "two",
      task: "Two",
      worktree: true,
    });
    const directories = [one.member.worktree!, two.member.worktree!];

    const result = await service.disband("ses_lead", {
      removeWorktrees: true,
    });
    expect(result.removedWorktrees.sort()).toEqual([...directories].sort());
    expect(runtime.removedWorktrees.sort()).toEqual([...directories].sort());
    expect(result.errors).toEqual([]);
  });

  test("keeps recorded worktrees by default on disband", async () => {
    const { runtime, service } = setup();
    const one = await service.spawn("ses_lead", {
      name: "one",
      task: "One",
      worktree: true,
    });

    const result = await service.disband("ses_lead");
    expect(one.member.worktree).toBeDefined();
    expect(result.removedWorktrees).toEqual([]);
    expect(runtime.removedWorktrees).toEqual([]);
  });

  test("reports worktree removal failures during disband", async () => {
    const { runtime, store, service } = setup();
    const one = await service.spawn("ses_lead", {
      name: "one",
      task: "One",
      worktree: true,
    });
    const two = await service.spawn("ses_lead", {
      name: "two",
      task: "Two",
      worktree: true,
    });
    runtime.failNextWorktreeRemove = true;

    const result = await service.disband("ses_lead", {
      removeWorktrees: true,
    });
    expect(result.removedWorktrees).toHaveLength(1);
    expect(result.removedWorktrees[0]).toBe(two.member.worktree!);
    expect(runtime.removedWorktrees).toEqual([two.member.worktree!]);
    expect(result.errors).toHaveLength(1);
    expect(result.errors[0]).toContain(one.member.name);
    expect(result.errors[0]).toContain("simulated worktree remove failure");
    // Cleanup failed, so the record survives for a retry.
    expect(await store.get("ses_lead")).toBeDefined();
    const retry = await service.disband("ses_lead", { removeWorktrees: true });
    expect(retry.errors).toEqual([]);
    expect(await store.get("ses_lead")).toBeUndefined();
  });

  test("deletes child sessions only when disband requests it", async () => {
    const { runtime, service } = setup();
    const one = await service.spawn("ses_lead", { name: "one", task: "One" });
    const two = await service.spawn("ses_lead", { name: "two", task: "Two" });

    const result = await service.disband("ses_lead", { deleteSessions: true });
    expect(result.deletedSessions.sort()).toEqual(["one", "two"]);
    expect(runtime.removedSessions.sort()).toEqual(
      [one.member.sessionID, two.member.sessionID].sort(),
    );
  });

  test("does not re-delete removed members' sessions on disband", async () => {
    const { runtime, service } = setup();
    const one = await service.spawn("ses_lead", {
      name: "one",
      task: "One",
    });
    const two = await service.spawn("ses_lead", {
      name: "two",
      task: "Two",
    });
    const team = await service.list("ses_lead");
    await service.removeMember("ses_lead", "one", {
      deleteSession: true,
    });
    const result = await service.disband("ses_lead", {
      deleteSessions: true,
      generation: team.generation,
    });

    expect(result.deletedSessions).toEqual(["two"]);
    expect(result.errors).toEqual([]);
    expect(runtime.removedSessions.filter((id) => id === one.member.sessionID)).toHaveLength(1);
    expect(runtime.removedSessions).toContain(two.member.sessionID);
  });

  test("disband cleans up before deleting the record and stays retryable", async () => {
    const { runtime, store, service } = setup();
    await service.spawn("ses_lead", { name: "one", task: "One" });
    await service.spawn("ses_lead", { name: "two", task: "Two" });
    runtime.failNextRemoveSession = true;

    const first = await service.disband("ses_lead", { deleteSessions: true });
    expect(first.errors).toHaveLength(1);
    expect(first.deletedSessions.sort()).toEqual(["two"]);
    // Record (the cleanup inventory) survives the failed cleanup.
    expect(await store.get("ses_lead")).toBeDefined();

    const retry = await service.disband("ses_lead", { deleteSessions: true });
    expect(retry.errors).toEqual([]);
    expect(retry.deletedSessions.sort()).toEqual(["one", "two"]);
    expect(await store.get("ses_lead")).toBeUndefined();
  });

  test("disband deletes removed members' kept sessions too", async () => {
    const { runtime, service } = setup();
    const one = await service.spawn("ses_lead", { name: "one", task: "One" });
    await service.spawn("ses_lead", { name: "two", task: "Two" });
    await service.removeMember("ses_lead", "one");

    const result = await service.disband("ses_lead", { deleteSessions: true });
    expect(result.deletedSessions.sort()).toEqual(["one", "two"]);
    expect(runtime.removedSessions).toContain(one.member.sessionID);
    expect(result.errors).toEqual([]);
  });

  test("a failed session deletion on remove can be retried", async () => {
    const { runtime, store, service } = setup();
    const reviewer = await service.spawn("ses_lead", {
      name: "reviewer",
      task: "Review",
    });
    runtime.failNextRemoveSession = true;

    const removed = await service.removeMember("ses_lead", "reviewer", {
      deleteSession: true,
    });
    expect(removed.sessionDeleteError).toBeDefined();
    const pending = (await store.get("ses_lead"))?.members[0];
    expect(pending?.status).toBe("removed");
    expect(pending?.sessionDeletePending).toBe(true);
    expect(pending?.sessionDeleted).toBeUndefined();
    expect(runtime.sessions.has(reviewer.member.sessionID)).toBe(true);

    // A bare retry (no flags) honors the recorded pending deletion.
    const retried = await service.removeMember("ses_lead", "reviewer");
    expect(retried.sessionDeleteError).toBeUndefined();
    expect(retried.member.sessionDeleted).toBe(true);
    const after = (await store.get("ses_lead"))?.members[0];
    expect(after?.sessionDeleted).toBe(true);
    expect(after?.sessionDeletePending).toBeUndefined();
    expect(runtime.removedSessions).toEqual([reviewer.member.sessionID]);
    expect(runtime.sessions.has(reviewer.member.sessionID)).toBe(false);

    // Nothing left to clean up: a further re-remove is not found.
    await expect(
      service.removeMember("ses_lead", "reviewer", { deleteSession: true }),
    ).rejects.toMatchObject({ code: "MEMBER_NOT_FOUND" });
  });

  test("worktree spawns record and surface the branch", async () => {
    const { runtime, service } = setup();
    const spawned = await service.spawn("ses_lead", {
      name: "reviewer",
      task: "Review",
      worktree: true,
    });
    const directory = runtime.createdWorktrees[0]!.directory;
    expect(spawned.member.worktree).toBe(directory);
    expect(spawned.member.worktreeBranch).toBe(
      `wt/${runtime.createdWorktrees[0]!.name}`,
    );
    const listed = await service.list("ses_lead");
    expect(listed.members[0]?.worktreeBranch).toBe(spawned.member.worktreeBranch);
    expect(runtime.prompts[0]?.text).toContain(
      `Your branch: ${spawned.member.worktreeBranch}`,
    );
  });

  test("worktree names are injective for sanitisation-colliding names", () => {
    const team = createTeamRecord("ses_lead", "T", 1, "gen-1");
    expect(worktreeName(team, "a-b")).not.toBe(worktreeName(team, "a--b"));
    expect(worktreeName(team, "a-b")).toBe(worktreeName(team, "a-b"));
    expect(worktreeName(team, "reviewer")).toMatch(/^agent-teams-.*-h[0-9a-f]{8}$/);
  });

  test("equivalent location spellings match (trailing slash)", async () => {
    const runtime = new FakeRuntime();
    const store = new MemoryTeamStore();
    const leadService = new TeamService({
      store,
      runtime,
      config: { ...DEFAULT_CONFIG },
      now: () => 100,
      newGeneration: () => "gen-1",
      location: "/project/lead/",
    });
    const reviewer = await leadService.spawn("ses_lead", {
      name: "reviewer",
      task: "Review",
      worktree: true,
    });
    const worktree = reviewer.member.worktree!;
    const memberService = new TeamService({
      store,
      runtime,
      config: { ...DEFAULT_CONFIG },
      now: () => 100,
      newGeneration: () => "gen-2",
      location: `${worktree}/`,
    });
    const summary = await memberService.list(reviewer.member.sessionID);
    expect(summary.members[0]?.worktree).toBe(worktree);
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
    // Unknown is not idle: with no session evidence the stored status is
    // preserved instead of guessing the member finished.
    expect(after?.members[0]?.status).toBe("running");
    expect(after?.members[0]?.removedAt).toBeUndefined();
  });

  test("hydrate keeps a busy member running so all_idle does not falsely satisfy", async () => {
    const { runtime, store, service } = setup();
    const reviewer = await service.spawn("ses_lead", {
      name: "reviewer",
      task: "Review",
    });
    runtime.sessions.set(reviewer.member.sessionID, {
      ...runtime.sessions.get(reviewer.member.sessionID)!,
      time: { busy: 2000, idle: 1000 },
    });

    const restarted = new TeamService({
      store,
      runtime,
      config: { ...DEFAULT_CONFIG },
      now: () => 500,
    });
    await restarted.hydrate();

    expect((await store.get("ses_lead"))?.members[0]?.status).toBe("running");
    const waiting = await restarted.wait("ses_lead", {
      timeoutMs: 1_000,
      until: "all_idle",
    });
    expect(waiting.satisfied).toBe(false);
    expect(waiting.timedOut).toBe(true);
  });

  test("hydrate restores failed and inactive states from session data", async () => {
    const { runtime, store, service } = setup(4);
    const failed = await service.spawn("ses_lead", {
      name: "failed",
      task: "Fail",
    });
    const finished = await service.spawn("ses_lead", {
      name: "finished",
      task: "Finish",
    });
    const stale = await service.spawn("ses_lead", {
      name: "stale",
      task: "Stale outcome",
    });

    runtime.sessions.set(failed.member.sessionID, {
      ...runtime.sessions.get(failed.member.sessionID)!,
      outcome: "failed",
      time: { busy: 100, idle: 200 },
    });
    runtime.sessions.set(finished.member.sessionID, {
      ...runtime.sessions.get(finished.member.sessionID)!,
      outcome: "succeeded",
      time: { busy: 100, idle: 200 },
    });
    // No timestamps: a possibly stale outcome must not demote a running member.
    runtime.sessions.set(stale.member.sessionID, {
      ...runtime.sessions.get(stale.member.sessionID)!,
      outcome: "succeeded",
    });

    const team = await store.get("ses_lead");
    team!.members.find((member) => member.name === "finished")!.lastError =
      "old error";
    await store.put(team!);

    const restarted = new TeamService({
      store,
      runtime,
      config: { ...DEFAULT_CONFIG },
      now: () => 500,
    });
    await restarted.hydrate();

    const after = await store.get("ses_lead");
    expect(
      after?.members.find((member) => member.name === "failed")?.status,
    ).toBe("failed");
    const finishedMember = after?.members.find(
      (member) => member.name === "finished",
    );
    expect(finishedMember?.status).toBe("inactive");
    expect(finishedMember?.lastError).toBeUndefined();
    expect(
      after?.members.find((member) => member.name === "stale")?.status,
    ).toBe("running");
  });

  test("hydrate keeps a budget-failed member failed even when its session is busy", async () => {
    const { runtime, store, service } = setup(3, { maxMemberCostUsd: 0.01 });
    const reviewer = await service.spawn("ses_lead", {
      name: "reviewer",
      task: "Review",
    });
    await service.handleEvent({
      type: "session.usage.updated",
      created: 200,
      data: {
        sessionID: reviewer.member.sessionID,
        cost: 0.02,
        tokens: { input: 1, output: 1, reasoning: 0, cache: { read: 0, write: 0 } },
      },
    });
    runtime.sessions.get(reviewer.member.sessionID)!.cost = 0.02;
    runtime.sessions.get(reviewer.member.sessionID)!.time = {
      busy: 20,
      idle: 10,
    };

    const restarted = new TeamService({
      store,
      runtime,
      config: { ...DEFAULT_CONFIG, maxMemberCostUsd: 0.01 },
      now: () => 500,
    });
    await restarted.hydrate();

    const member = (await store.get("ses_lead"))?.members[0];
    expect(member?.status).toBe("failed");
    expect(member?.budgetExceeded).toBe(true);
    expect(member?.lastError).toContain("Cost cap exceeded");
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

  test("hydrate interrupts and cleans members before deleting a lead-missing team (#34)", async () => {
    const { runtime, store, service } = setup();
    const spawned = await service.spawn("ses_lead", {
      name: "worker",
      task: "Work",
      worktree: true,
    });
    const worktree = spawned.member.worktree!;
    runtime.sessions.delete("ses_lead");

    const restarted = new TeamService({
      store,
      runtime,
      config: { ...DEFAULT_CONFIG },
      now: () => 500,
    });
    await restarted.hydrate();

    expect(await store.get("ses_lead")).toBeUndefined();
    expect(runtime.interrupts).toContain(spawned.member.sessionID);
    expect(runtime.sessions.has(spawned.member.sessionID)).toBe(false);
    expect(runtime.removedWorktrees).toContain(worktree);
  });

  test("hydrate keeps a lead-missing team record when member cleanup fails, then retries (#34)", async () => {
    const { runtime, store, service } = setup();
    const spawned = await service.spawn("ses_lead", {
      name: "worker",
      task: "Work",
    });
    runtime.sessions.delete("ses_lead");
    runtime.failNextRemoveSession = true;

    const restarted = new TeamService({
      store,
      runtime,
      config: { ...DEFAULT_CONFIG },
      now: () => 500,
    });
    await restarted.hydrate();
    // Session deletion failed: the record (cleanup inventory) is retained.
    expect(await store.get("ses_lead")).toBeDefined();
    expect(runtime.interrupts).toContain(spawned.member.sessionID);

    await restarted.hydrate();
    expect(await store.get("ses_lead")).toBeUndefined();
    expect(runtime.sessions.has(spawned.member.sessionID)).toBe(false);
  });

  test("lead-missing cleanup keeps a worktree when its session deletion fails, then retries (#49 C6)", async () => {
    const { runtime, store, service } = setup();
    const spawned = await service.spawn("ses_lead", {
      name: "worker",
      task: "Work",
      worktree: true,
    });
    const child = spawned.member.sessionID;
    const worktree = spawned.member.worktree!;
    runtime.sessions.delete("ses_lead");
    runtime.failNextRemoveSession = true;

    const restarted = new TeamService({
      store,
      runtime,
      config: { ...DEFAULT_CONFIG },
      now: () => 500,
    });
    const errorSpy = spyOn(console, "error").mockImplementation(() => {});
    try {
      await restarted.hydrate();
    } finally {
      errorSpy.mockRestore();
    }

    // Session deletion failed: the record is kept AND the worktree survives
    // so it is not dismantled underneath the possibly-live session.
    expect(await store.get("ses_lead")).toBeDefined();
    expect(runtime.sessions.has(child)).toBe(true);
    expect(runtime.removedWorktrees).not.toContain(worktree);
    expect(runtime.worktreeCreatedAt.has(worktree)).toBe(true);

    await restarted.hydrate();
    expect(await store.get("ses_lead")).toBeUndefined();
    expect(runtime.sessions.has(child)).toBe(false);
    expect(runtime.removedWorktrees).toEqual([worktree]);
  });

  test("hydrate cleans members that appear during lead-missing cleanup before deleting the record (#39/#42)", async () => {
    const { runtime, store, service } = setup();
    const spawned = await service.spawn("ses_lead", {
      name: "worker",
      task: "Work",
      worktree: true,
    });
    // A spawn committing mid-cleanup: artifacts exist, and the first
    // session deletion inside cleanup commits its member record.
    const lateSession = await runtime.createChild({
      parentID: "ses_lead",
      agent: "general",
      title: "Team late: raced task",
    });
    const lateWorktree = await runtime.createWorktree(
      "agent-teams-late-gen-1-xyz",
    );
    let inserted = false;
    const originalRemoveSession = runtime.removeSession.bind(runtime);
    runtime.removeSession = async (sessionID: string) => {
      if (!inserted) {
        inserted = true;
        const team = (await store.get("ses_lead"))!;
        team.members.push({
          name: "late",
          sessionID: lateSession.sessionID,
          agent: "general",
          description: "",
          status: "running",
          createdAt: 100,
          updatedAt: 100,
          worktree: lateWorktree.directory,
        });
        await store.put(team);
      }
      return originalRemoveSession(sessionID);
    };
    runtime.sessions.delete("ses_lead");

    const restarted = new TeamService({
      store,
      runtime,
      config: { ...DEFAULT_CONFIG },
      now: () => 500,
    });
    await restarted.hydrate();

    expect(inserted).toBe(true);
    expect(await store.get("ses_lead")).toBeUndefined();
    expect(runtime.interrupts).toContain(spawned.member.sessionID);
    expect(runtime.interrupts).toContain(lateSession.sessionID);
    expect(runtime.sessions.has(lateSession.sessionID)).toBe(false);
    expect(runtime.removedSessions).toContain(lateSession.sessionID);
    expect(runtime.removedWorktrees).toContain(lateWorktree.directory);
  });

  test("hydrate cleans members that land inside the final locked delete of a lead-missing team (#39/#42)", async () => {
    const { runtime, store, service } = setup();
    await service.spawn("ses_lead", {
      name: "worker",
      task: "Work",
      worktree: true,
    });
    const lateSession = await runtime.createChild({
      parentID: "ses_lead",
      agent: "general",
      title: "Team late: final-lock task",
    });
    const lateWorktree = await runtime.createWorktree(
      "agent-teams-late-final-gen-1-xyz",
    );
    runtime.sessions.delete("ses_lead");

    // Arm the insertion point at the last runtime call of the first
    // cleanup batch, then count store.get calls from there: #1 is the
    // post-batch re-snapshot, #2 is the final locked delete. Inserting
    // the late member on #2 lands its commit inside the final lock,
    // after the last re-snapshot — the delete must loop back instead of
    // deleting it uncleaned.
    const originalRemoveWorktree = runtime.removeWorktree.bind(runtime);
    let armed = false;
    runtime.removeWorktree = async (directory: string) => {
      const result = await originalRemoveWorktree(directory);
      armed = true;
      return result;
    };
    const originalGet = store.get.bind(store);
    const originalPut = store.put.bind(store);
    let getCalls = 0;
    let inserted = false;
    store.get = async (teamID: string) => {
      if (armed) getCalls += 1;
      const team = await originalGet(teamID);
      if (armed && getCalls === 2 && team) {
        inserted = true;
        team.members.push({
          name: "late",
          sessionID: lateSession.sessionID,
          agent: "general",
          description: "",
          status: "running",
          createdAt: 100,
          updatedAt: 100,
          worktree: lateWorktree.directory,
        });
        await originalPut(team);
      }
      return team;
    };

    const restarted = new TeamService({
      store,
      runtime,
      config: { ...DEFAULT_CONFIG },
      now: () => 500,
    });
    await restarted.hydrate();

    expect(inserted).toBe(true);
    expect(await originalGet("ses_lead")).toBeUndefined();
    expect(runtime.interrupts).toContain(lateSession.sessionID);
    expect(runtime.sessions.has(lateSession.sessionID)).toBe(false);
    expect(runtime.removedWorktrees).toContain(lateWorktree.directory);
  });

  test("lead-missing cleanup still deletes the record when an interrupt fails (#39/#42)", async () => {
    const { runtime, store, service } = setup();
    const spawned = await service.spawn("ses_lead", {
      name: "worker",
      task: "Work",
      worktree: true,
    });
    runtime.sessions.delete("ses_lead");
    runtime.failNextInterrupt = true;

    const restarted = new TeamService({
      store,
      runtime,
      config: { ...DEFAULT_CONFIG },
      now: () => 500,
    });
    await restarted.hydrate();

    // Interrupt failure alone does not block deletion (mirrors disband):
    // the session and worktree are still removed before the record goes.
    expect(await store.get("ses_lead")).toBeUndefined();
    expect(runtime.sessions.has(spawned.member.sessionID)).toBe(false);
    expect(runtime.removedWorktrees).toContain(spawned.member.worktree!);
  });

  test("hydrate keeps a lead-missing team when a worktree removal fails, then retries (#39/#42)", async () => {
    const { runtime, store, service } = setup();
    const spawned = await service.spawn("ses_lead", {
      name: "worker",
      task: "Work",
      worktree: true,
    });
    runtime.sessions.delete("ses_lead");
    runtime.failNextWorktreeRemove = true;

    const restarted = new TeamService({
      store,
      runtime,
      config: { ...DEFAULT_CONFIG },
      now: () => 500,
    });
    await restarted.hydrate();
    expect(await store.get("ses_lead")).toBeDefined();

    await restarted.hydrate();
    expect(await store.get("ses_lead")).toBeUndefined();
    expect(runtime.sessions.has(spawned.member.sessionID)).toBe(false);
    expect(runtime.removedWorktrees).toContain(spawned.member.worktree!);
  });

  test("lead-missing cleanup logs retained removed members before deleting the record (#39/#42)", async () => {
    const { runtime, store, service } = setup();
    const retired = await service.spawn("ses_lead", {
      name: "retired",
      task: "Old",
      worktree: true,
    });
    const retiredWorktree = retired.member.worktree!;
    // Retains the session and worktree by default.
    await service.removeMember("ses_lead", "retired");
    const active = await service.spawn("ses_lead", {
      name: "worker",
      task: "Work",
    });
    runtime.sessions.delete("ses_lead");

    const errors: string[] = [];
    const errorSpy = spyOn(console, "error").mockImplementation(
      (...args: unknown[]) => {
        errors.push(
          args
            .map((arg) =>
              typeof arg === "string" ? arg : (JSON.stringify(arg) ?? String(arg)),
            )
            .join(" "),
        );
      },
    );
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

    expect(await store.get("ses_lead")).toBeUndefined();
    expect(runtime.sessions.has(active.member.sessionID)).toBe(false);
    // Deliberately retained artifacts are not deleted, but must not be
    // silently orphaned: the deletion log names them.
    expect(runtime.sessions.has(retired.member.sessionID)).toBe(true);
    expect(runtime.removedWorktrees).not.toContain(retiredWorktree);
    expect(
      errors.some(
        (line) =>
          line.includes("retired") &&
          line.includes(retired.member.sessionID) &&
          line.includes("sessionRetained=true") &&
          line.includes(retiredWorktree),
      ),
    ).toBe(true);
  });

  test("resync and lead session.deleted event clean members of a lead-missing team (#34)", async () => {
    const { runtime, store, service } = setup();
    const first = await service.spawn("ses_lead", {
      name: "worker",
      task: "Work",
    });
    runtime.sessions.delete("ses_lead");
    await service.resync();
    expect(await store.get("ses_lead")).toBeUndefined();
    expect(runtime.interrupts).toContain(first.member.sessionID);
    expect(runtime.sessions.has(first.member.sessionID)).toBe(false);

    runtime.sessions.set("ses_lead", { id: "ses_lead", title: "Lead session" });
    const second = await service.spawn("ses_lead", {
      name: "again",
      task: "Again",
    });
    await service.handleEvent({
      type: "session.deleted",
      data: { sessionID: "ses_lead" },
    });
    expect(await store.get("ses_lead")).toBeUndefined();
    expect(runtime.interrupts).toContain(second.member.sessionID);
    expect(runtime.sessions.has(second.member.sessionID)).toBe(false);
  });

  test("resync does not regress a seq-only failure to running on a stale busy snapshot (#35A)", async () => {
    let now = 100_000;
    const runtime = new FakeRuntime();
    const store = new MemoryTeamStore();
    const service = new TeamService({
      store,
      runtime,
      config: { ...DEFAULT_CONFIG, maxMembers: 3 },
      now: () => now,
      newGeneration: () => "gen-1",
    });
    const spawned = await service.spawn("ses_lead", {
      name: "worker",
      task: "Work",
    });
    await service.handleEvent({
      type: "session.execution.failed",
      durable: { seq: 5 },
      data: {
        sessionID: spawned.member.sessionID,
        error: { message: "boom" },
      },
    });
    let member = (await store.get("ses_lead"))!.members[0]!;
    expect(member.status).toBe("failed");
    expect(member.lastEventSeq).toBe(5);

    // Stale busy snapshot predating the failure must not resurrect running.
    runtime.sessions.get(spawned.member.sessionID)!.time = { busy: 99_999 };
    await service.resync();
    member = (await store.get("ses_lead"))!.members[0]!;
    expect(member.status).toBe("failed");
    expect(member.lastEventSeq).toBe(5);
  });

  test("dropped events while the stream stays connected trigger a resync after drain (#35B)", async () => {
    let releaseGate!: () => void;
    const gate = new Promise<void>((resolve) => {
      releaseGate = resolve;
    });
    class GatedStore extends MemoryTeamStore {
      gated = false;
      async get(teamID: string) {
        if (this.gated) await gate;
        return super.get(teamID);
      }
    }
    const store = new GatedStore();
    const runtime = new FakeRuntime();
    const service = new TeamService({
      store,
      runtime,
      config: { ...DEFAULT_CONFIG, maxMembers: 3 },
      now: () => 100,
      newGeneration: () => "gen-1",
    });
    const spawned = await service.spawn("ses_lead", {
      name: "worker",
      task: "Work",
    });
    let listCalls = 0;
    const originalList = store.list.bind(store);
    store.list = async (...args: Parameters<MemoryTeamStore["list"]>) => {
      listCalls += 1;
      return originalList(...args);
    };
    const baselineLists = listCalls;

    const errors: string[] = [];
    const errorSpy = spyOn(console, "error").mockImplementation((...args: unknown[]) => {
      errors.push(args.map(String).join(" "));
    });
    const controller = new AbortController();
    store.gated = true;
    const watching = service.watch(
      {
        event: {
          subscribe: async function* (options?: { signal?: AbortSignal }) {
            for (let index = 0; index < 1500; index += 1) {
              yield {
                type: "session.execution.started",
                data: { sessionID: spawned.member.sessionID },
              };
            }
            await new Promise<void>((resolve) => {
              options?.signal?.addEventListener("abort", () => resolve(), {
                once: true,
              });
            });
          },
        },
      } as any,
      controller.signal,
    );

    try {
      for (let index = 0; index < 200; index += 1) {
        if (errors.some((line) => line.includes("backlog overflow"))) break;
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      expect(errors.some((line) => line.includes("backlog overflow"))).toBe(true);
      store.gated = false;
      releaseGate();
      // Resync must run while the subscription is still connected (no abort).
      for (let index = 0; index < 200; index += 1) {
        if (listCalls > baselineLists) break;
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      expect(listCalls).toBeGreaterThan(baselineLists);
    } finally {
      controller.abort();
      await watching;
      errorSpy.mockRestore();
    }
  }, 20_000);

  test("stale starting members with no session activity reconcile to failed (#35C)", async () => {
    let now = 100;
    const runtime = new FakeRuntime();
    const store = new MemoryTeamStore();
    const make = () =>
      new TeamService({
        store,
        runtime,
        config: { ...DEFAULT_CONFIG, maxMembers: 3 },
        now: () => now,
        newGeneration: () => "gen-1",
      });
    const service = make();
    await service.spawn("ses_lead", { name: "worker", task: "Work" });
    const team = (await store.get("ses_lead"))!;
    team.members[0]!.status = "starting";
    team.members[0]!.updatedAt = 100;
    await store.put(team);

    now = 100 + 5 * 60_000; // fresh starting member: untouched
    await make().hydrate();
    expect((await store.get("ses_lead"))!.members[0]!.status).toBe("starting");

    now = 100 + 24 * 3600 * 1000; // stale: never started
    await make().hydrate();
    const member = (await store.get("ses_lead"))!.members[0]!;
    expect(member.status).toBe("failed");
    expect(member.lastError).toContain("never started");
  });

  test("stale busy running members reconcile to failed unless usage is recent (#35C)", async () => {
    let now = 100;
    const runtime = new FakeRuntime();
    const store = new MemoryTeamStore();
    const make = () =>
      new TeamService({
        store,
        runtime,
        config: { ...DEFAULT_CONFIG, maxMembers: 3 },
        now: () => now,
        newGeneration: () => "gen-1",
      });
    const service = make();
    const spawned = await service.spawn("ses_lead", {
      name: "worker",
      task: "Work",
    });
    runtime.sessions.get(spawned.member.sessionID)!.time = { busy: 100 };

    now = 100 + 31 * 60_000;
    // Recent usage refresh is liveness evidence: keep running.
    let team = (await store.get("ses_lead"))!;
    team.members[0]!.usageUpdatedAt = now - 60_000;
    await store.put(team);
    await make().resync();
    expect((await store.get("ses_lead"))!.members[0]!.status).toBe("running");

    // No recent usage either: busy-but-dead after the bound.
    team = (await store.get("ses_lead"))!;
    team.members[0]!.usageUpdatedAt = 100;
    await store.put(team);
    await make().resync();
    const member = (await store.get("ses_lead"))!.members[0]!;
    expect(member.status).toBe("failed");
    expect(member.lastError).toContain("stale");
  });

  test("removal re-interrupts after the tombstone commit, and the in-flight send rejects undelivered (#36/#42)", async () => {
    const { runtime, store, service } = setup();
    const reviewer = await service.spawn("ses_lead", {
      name: "reviewer",
      task: "Review",
    });
    let release!: () => void;
    runtime.promptGate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const sending = service.send("ses_lead", {
      to: "reviewer",
      message: "racing message",
    });
    for (let index = 0; index < 100; index += 1) {
      if (runtime.promptStarted >= 2) break;
      await new Promise((resolve) => setTimeout(resolve, 1));
    }
    expect(runtime.promptStarted).toBeGreaterThanOrEqual(2);

    await service.removeMember("ses_lead", "reviewer");
    // Pre-persist interrupt + post-commit re-interrupt both landed before any
    // worktree/session cleanup.
    expect(
      runtime.interrupts.filter((id) => id === reviewer.member.sessionID),
    ).toHaveLength(2);
    release();
    // The fake's interrupt does not cancel a gated prompt: prompt()
    // proceeds once released (FakeRuntime pushes to `prompts` after the
    // gate). The guarantee under test is narrower and honest: tombstoning
    // marks the queued message "failed", so the post-prompt
    // markMessage("delivered") cannot succeed and send rejects instead of
    // reporting the message delivered.
    await expect(sending).rejects.toMatchObject({
      code: "MESSAGE_DELIVERY_FAILED",
    });
    const message = (await store.get("ses_lead"))?.messages.find(
      (item) => item.text === "racing message",
    );
    expect(message?.status).toBe("failed");
    expect(message?.deliveredAt).toBeUndefined();
    expect(
      runtime.prompts.some(
        (prompt) =>
          prompt.sessionID === reviewer.member.sessionID &&
          prompt.text.includes("racing message"),
      ),
    ).toBe(true);
  });

  test("over-budget members cannot be assigned tasks or claim them (#37)", async () => {
    const { store, service } = setup(3, { maxMemberCostUsd: 0.01 });
    const spawned = await service.spawn("ses_lead", {
      name: "reviewer",
      task: "Review",
    });
    await service.spawn("ses_lead", { name: "writer", task: "Write" });
    const team = (await store.get("ses_lead"))!;
    const reviewer = team.members.find((m) => m.name === "reviewer")!;
    reviewer.cost = 0.02;
    reviewer.status = "inactive";
    reviewer.budgetExceeded = true;
    await store.put(team);

    await expect(
      service.createTask("ses_lead", { subject: "Owned", owner: "reviewer" }),
    ).rejects.toMatchObject({ code: "MEMBER_BUDGET_EXCEEDED" });

    const unowned = await service.createTask("ses_lead", { subject: "Free" });
    await expect(
      service.updateTask(spawned.member.sessionID, {
        id: unowned.task.id,
        revision: unowned.task.revision,
        action: "claim",
      }),
    ).rejects.toMatchObject({ code: "MEMBER_BUDGET_EXCEEDED" });

    await expect(
      service.updateTask("ses_lead", {
        id: unowned.task.id,
        revision: unowned.task.revision,
        action: "reassign",
        owner: "reviewer",
      }),
    ).rejects.toMatchObject({ code: "MEMBER_BUDGET_EXCEEDED" });

    // An under-budget member can still be assigned and claim.
    const assigned = await service.updateTask("ses_lead", {
      id: unowned.task.id,
      revision: unowned.task.revision,
      action: "reassign",
      owner: "writer",
    });
    expect(assigned.task.owner?.name).toBe("writer");
  });

  test("disband retry does not re-remove worktrees already cleared (#37)", async () => {
    const { runtime, store, service } = setup();
    await service.spawn("ses_lead", {
      name: "alpha",
      task: "A",
      worktree: true,
    });
    await service.spawn("ses_lead", {
      name: "beta",
      task: "B",
      worktree: true,
    });
    const alphaDir = runtime.createdWorktrees[0]!.directory;
    const betaDir = runtime.createdWorktrees[1]!.directory;
    const calls: string[] = [];
    let failBeta = true;
    const original = runtime.removeWorktree.bind(runtime);
    runtime.removeWorktree = async (directory: string, signal?: AbortSignal) => {
      calls.push(directory);
      if (failBeta && directory === betaDir) {
        failBeta = false;
        throw new Error("simulated dirty worktree");
      }
      return original(directory, signal);
    };

    const first = await service.disband("ses_lead", { removeWorktrees: true });
    expect(first.removedWorktrees).toEqual([alphaDir]);
    expect(await store.get("ses_lead")).toBeDefined();
    const alpha = (await store.get("ses_lead"))!.members.find(
      (m) => m.name === "alpha",
    )!;
    expect(alpha.worktree).toBeUndefined();

    const second = await service.disband("ses_lead", { removeWorktrees: true });
    expect(second.errors).toEqual([]);
    expect(await store.get("ses_lead")).toBeUndefined();
    expect(calls.filter((dir) => dir === alphaDir)).toHaveLength(1);
    expect(calls.filter((dir) => dir === betaDir)).toHaveLength(2);
  });

  test("startup sweep removes unrecorded plugin sessions and worktrees from a crashed spawn (#29)", async () => {
    const runtime = new FakeRuntime();
    const store = new MemoryTeamStore();
    const service = new TeamService({
      store,
      runtime,
      config: { ...DEFAULT_CONFIG, maxMembers: 3 },
      newGeneration: () => "gen-1",
    });
    const recorded = await service.spawn("ses_lead", {
      name: "worker",
      task: "Work",
    });

    // Simulated crash window: artifacts exist, no record points at them.
    const orphan = await runtime.createChild({
      parentID: "ses_lead",
      agent: "general",
      title: "Team ghost: crashed task",
    });
    runtime.sessionCreatedAt.set(orphan.sessionID, Date.now() - 3600_000);
    const orphanWorktree = await runtime.createWorktree(
      "agent-teams-ghost-gen-1-ses-lead-abc123",
    );
    runtime.worktreeCreatedAt.set(
      orphanWorktree.directory,
      Date.now() - 3600_000,
    );

    const restarted = new TeamService({
      store,
      runtime,
      config: { ...DEFAULT_CONFIG, maxMembers: 3 },
      newGeneration: () => "gen-1",
    });
    await restarted.hydrate();

    expect(runtime.sessions.has(orphan.sessionID)).toBe(false);
    expect(runtime.interrupts).toContain(orphan.sessionID);
    expect(runtime.removedWorktrees).toContain(orphanWorktree.directory);
    // Recorded members, the lead, and unrelated sessions are untouched.
    expect(runtime.sessions.has(recorded.member.sessionID)).toBe(true);
    expect(runtime.sessions.has("ses_lead")).toBe(true);
    expect(runtime.sessions.has("ses_other_child")).toBe(true);
  });

  test("startup sweep keeps an orphan session it could not interrupt (#40/#42)", async () => {
    const runtime = new FakeRuntime();
    const store = new MemoryTeamStore();
    const service = new TeamService({
      store,
      runtime,
      config: { ...DEFAULT_CONFIG, maxMembers: 3 },
      newGeneration: () => "gen-1",
    });
    const recorded = await service.spawn("ses_lead", {
      name: "worker",
      task: "Work",
    });
    const orphan = await runtime.createChild({
      parentID: "ses_lead",
      agent: "general",
      title: "Team ghost: crashed task",
    });
    runtime.sessionCreatedAt.set(orphan.sessionID, Date.now() - 3600_000);
    const originalInterrupt = runtime.interrupt.bind(runtime);
    runtime.interrupt = async (sessionID: string) => {
      if (sessionID === orphan.sessionID) {
        throw new Error("simulated interrupt failure");
      }
      return originalInterrupt(sessionID);
    };

    await service.hydrate();

    // A session that could not be stopped may still be live: never delete
    // it, and do not report it as removed.
    expect(runtime.sessions.has(orphan.sessionID)).toBe(true);
    expect(runtime.removedSessions).not.toContain(orphan.sessionID);
    expect(runtime.sessions.has(recorded.member.sessionID)).toBe(true);
  });

  test("startup sweep leaves fresh spawns and non-plugin sessions alone (#29)", async () => {
    const runtime = new FakeRuntime();
    const store = new MemoryTeamStore();
    const service = new TeamService({
      store,
      runtime,
      config: { ...DEFAULT_CONFIG, maxMembers: 3 },
      newGeneration: () => "gen-1",
    });
    await service.spawn("ses_lead", { name: "worker", task: "Work" });

    // A just-created (possibly in-flight) plugin-shaped session: too fresh.
    const fresh = await runtime.createChild({
      parentID: "ses_lead",
      agent: "general",
      title: "Team fresh: just spawned",
    });
    // An old session that is not provably plugin-created: wrong title.
    const userChat = await runtime.createChild({
      parentID: "ses_lead",
      agent: "general",
      title: "User chat session",
    });
    runtime.sessionCreatedAt.set(userChat.sessionID, Date.now() - 3600_000);
    // Plugin-shaped title but parented to a non-lead root: not ours to touch.
    const foreign = await runtime.createChild({
      parentID: "ses_other_root",
      agent: "general",
      title: "Team fake: not a team lead parent",
    });
    runtime.sessionCreatedAt.set(foreign.sessionID, Date.now() - 3600_000);

    await service.hydrate();

    expect(runtime.sessions.has(fresh.sessionID)).toBe(true);
    expect(runtime.sessions.has(userChat.sessionID)).toBe(true);
    expect(runtime.sessions.has(foreign.sessionID)).toBe(true);
    expect(runtime.removedWorktrees).toEqual([]);
  });

  test("startup sweep never removes a recorded worktree from another location (#29)", async () => {
    // Regression: the worktree inventory is project-scoped while referenced
    // sets were built from same-location teams only, so a second instance
    // at another location could delete a live member's worktree.
    const runtime = new FakeRuntime();
    const store = new MemoryTeamStore();
    const serviceA = new TeamService({
      store,
      runtime,
      config: { ...DEFAULT_CONFIG, maxMembers: 3 },
      location: "/project/a",
      newGeneration: () => "gen-1",
    });
    const recorded = await serviceA.spawn("ses_lead", {
      name: "worker",
      task: "Work",
      worktree: true,
    });
    const recordedDir = recorded.member.worktree!;
    // Long-lived active worktree: older than the sweep grace bound.
    runtime.worktreeCreatedAt.set(recordedDir, Date.now() - 3600_000);

    const serviceB = new TeamService({
      store,
      runtime,
      config: { ...DEFAULT_CONFIG, maxMembers: 3 },
      location: "/project/b",
      newGeneration: () => "gen-1",
    });
    await serviceB.hydrate();

    expect(runtime.removedWorktrees).not.toContain(recordedDir);
    expect(runtime.sessions.has(recorded.member.sessionID)).toBe(true);
    expect((await store.get("ses_lead"))?.members[0]?.worktree).toBe(
      recordedDir,
    );
  });

  test("startup sweep requires age proof for sessions and worktrees (#29)", async () => {
    const runtime = new FakeRuntime();
    const store = new MemoryTeamStore();
    const service = new TeamService({
      store,
      runtime,
      config: { ...DEFAULT_CONFIG, maxMembers: 3 },
      newGeneration: () => "gen-1",
    });
    await service.spawn("ses_lead", { name: "worker", task: "Work" });

    // Unrecorded but undated (host reported no creation time): never touched.
    const undatedWorktree = await runtime.createWorktree(
      "agent-teams-undated-gen-1-x",
    );
    runtime.worktreeCreatedAt.delete(undatedWorktree.directory);
    const undatedSession = await runtime.createChild({
      parentID: "ses_lead",
      agent: "general",
      title: "Team undated: no timestamp",
    });
    runtime.sessionCreatedAt.delete(undatedSession.sessionID);
    // Unrecorded and fresh: inside the grace bound, never touched.
    const freshWorktree = await runtime.createWorktree(
      "agent-teams-fresh-gen-1-x",
    );

    await service.hydrate();

    expect(runtime.removedWorktrees).toEqual([]);
    expect(runtime.sessions.has(undatedSession.sessionID)).toBe(true);
    expect(runtime.removedSessions).toEqual([]);
  });

  test("send refuses to exceed the per-target queued-message cap (#30)", async () => {
    const { runtime, store, service } = setup(3, { maxMessages: 3 });
    await service.spawn("ses_lead", { name: "reviewer", task: "Review" });
    let release!: () => void;
    runtime.promptGate = new Promise<void>((resolve) => {
      release = resolve;
    });

    const pending = [
      service.send("ses_lead", { to: "reviewer", message: "one" }),
      service.send("ses_lead", { to: "reviewer", message: "two" }),
      service.send("ses_lead", { to: "reviewer", message: "three" }),
    ];
    for (let index = 0; index < 200; index += 1) {
      const team = await store.get("ses_lead");
      if (team?.messages.filter((m) => m.status === "queued").length === 3) break;
      await new Promise((resolve) => setTimeout(resolve, 1));
    }
    await expect(
      service.send("ses_lead", { to: "reviewer", message: "four" }),
    ).rejects.toMatchObject({ code: "MESSAGE_QUEUE_FULL" });

    release();
    await Promise.all(pending);
    const team = await store.get("ses_lead");
    expect(team?.messages.filter((m) => m.status === "queued")).toHaveLength(0);
  });

  test("deleted task tombstones are evicted past the retention bound, IDs never reused (#30)", async () => {
    const { store, service } = setup();
    await service.spawn("ses_lead", { name: "worker", task: "Work" });
    for (let index = 0; index < 105; index += 1) {
      const created = await service.createTask("ses_lead", {
        subject: `cycle ${index}`,
      });
      await service.updateTask("ses_lead", {
        id: created.task.id,
        revision: created.task.revision,
        action: "delete",
      });
    }
    const team = (await store.get("ses_lead"))!;
    expect(team.tasks).toHaveLength(100);
    expect(team.tasks.every((task) => task.status === "deleted")).toBe(true);
    expect(team.tasks[0]?.id).toBe("task-6");
    expect(team.nextTaskNumber).toBe(106);

    const next = await service.createTask("ses_lead", { subject: "after" });
    expect(next.task.id).toBe("task-106");
  });

  test("removed member tombstones are evicted past the bound but names stay reserved (#30)", async () => {
    const { store, service } = setup();
    for (let index = 1; index <= 55; index += 1) {
      const name = `worker-${index}`;
      await service.spawn("ses_lead", { name, task: "Work" });
      await service.removeMember("ses_lead", name, { deleteSession: true });
    }
    // #46: the session-deleted completion commit prunes too, so the bound
    // holds immediately when the last removeMember returns — no hydrate.
    // (Registry entries for these confirmed deletions are unregistered in
    // the same commits.)
    const team = (await store.get("ses_lead"))!;
    expect(team.members).toHaveLength(50);
    expect(team.members.every((member) => member.status === "removed")).toBe(true);
    expect(team.reservedNames).toEqual([
      "worker-1",
      "worker-2",
      "worker-3",
      "worker-4",
      "worker-5",
    ]);
    // Evicted names still cannot be reused.
    await expect(
      service.spawn("ses_lead", { name: "worker-1", task: "Again" }),
    ).rejects.toMatchObject({ code: "MEMBER_NAME_TAKEN" });
  });

  test("retained-session tombstones are evicted past the bound but the registry keeps their sessions from the sweep (#43/#48)", async () => {
    const { runtime, store, service } = setup();
    for (let index = 1; index <= 55; index += 1) {
      const name = `worker-${index}`;
      await service.spawn("ses_lead", { name, task: "Work" });
      // Default removal keeps the child session deliberately.
      await service.removeMember("ses_lead", name);
    }
    const before = (await store.get("ses_lead"))!;
    // The tombstone bound now applies to retained tombstones too (#48);
    // sweep protection moved to the retained-artifact registry, which
    // holds every deliberately kept session even after its row is evicted.
    expect(before.members).toHaveLength(50);
    expect(
      before.members.every(
        (member) =>
          member.status === "removed" && member.sessionDeleted !== true,
      ),
    ).toBe(true);
    expect(before.reservedNames ?? []).toEqual([
      "worker-1",
      "worker-2",
      "worker-3",
      "worker-4",
      "worker-5",
    ]);
    const registry = await store.listRetainedArtifacts();
    expect(registry.filter((a) => a.kind === "session")).toHaveLength(55);
    expect(runtime.sessions.has("ses_child_1")).toBe(true);
    expect(runtime.removedSessions).toEqual([]);

    // Age every child session past the orphan-sweep grace, then restart
    // through a fresh service on the same store/runtime. setup() pins
    // now=100 while FakeRuntime stamps Date.now(), so the restarted
    // service gets a realistic clock.
    const agedAt = Date.now() - 200_000;
    for (const sessionID of [...runtime.sessionCreatedAt.keys()]) {
      runtime.sessionCreatedAt.set(sessionID, agedAt);
    }
    const restarted = new TeamService({
      store,
      runtime,
      config: {
        ...DEFAULT_CONFIG,
        maxMembers: 3,
        maxTasks: 10,
        waitTimeoutMs: 1000,
      },
      now: () => Date.now(),
      newGeneration: () => "gen-1",
    });
    await restarted.hydrate();

    // The sweep must not treat the retained sessions as orphans — including
    // ses_child_1, whose tombstone row was evicted into reservedNames.
    expect(runtime.sessions.has("ses_child_1")).toBe(true);
    expect(runtime.removedSessions).not.toContain("ses_child_1");
    expect(runtime.removedSessions).toEqual([]);
    const after = (await store.get("ses_lead"))!;
    expect(after.members).toHaveLength(50);
  });

  test("legacy tombstone eviction registers retained artifacts on the spawn prune without hydrate (#53)", async () => {
    const { store, service } = setup();
    // Legacy team: 51 retained, non-pending tombstones, empty registry,
    // used directly without hydrate() (regression: only hydrate used to
    // backfill the registry before pruning).
    const legacy = createTeamRecord("ses_lead", "Legacy", 1, "legacy-gen");
    seedLegacyRemovedMembers(legacy, 51);
    await store.put(legacy);
    expect(await store.listRetainedArtifacts()).toEqual([]);

    await service.spawn("ses_lead", { name: "fresh", task: "Work" });

    const team = (await store.get("ses_lead"))!;
    // Oldest tombstone evicted past the bound; its name stays reserved.
    expect(team.members.some((m) => m.name === "legacy-1")).toBe(false);
    expect(team.reservedNames).toContain("legacy-1");
    expect(team.members).toHaveLength(51);
    expect(team.members.some((m) => m.name === "fresh")).toBe(true);
    // The evicted tombstone's session and worktree are registry-protected
    // before its row disappeared — exactly the evicted artifacts.
    const keys = (await store.listRetainedArtifacts()).map(
      (a) => `${a.kind}:${a.key}`,
    );
    expect(keys.sort()).toEqual([
      "session:ses_legacy_1",
      "worktree:/tmp/agent-teams-worktrees/legacy-1",
    ]);
  });

  test("legacy tombstone eviction registers retained artifacts on the removeMember prune without hydrate (#53)", async () => {
    const { store, service } = setup();
    const legacy = createTeamRecord("ses_lead", "Legacy", 1, "legacy-gen");
    seedLegacyRemovedMembers(legacy, 50);
    legacy.members.push({
      name: "active",
      sessionID: "ses_active",
      agent: "general",
      description: "Active member",
      status: "running",
      createdAt: 1,
      updatedAt: 1,
    });
    await store.put(legacy);
    expect(await store.listRetainedArtifacts()).toEqual([]);

    await service.removeMember("ses_lead", "active");

    const team = (await store.get("ses_lead"))!;
    // Removing "active" made 51 tombstones; the oldest legacy row evicted.
    expect(team.members.some((m) => m.name === "legacy-1")).toBe(false);
    expect(team.reservedNames).toContain("legacy-1");
    expect(team.members).toHaveLength(50);
    expect(team.members.some((m) => m.name === "active")).toBe(true);
    // Both the just-removed member (existing registry-first put) and the
    // evicted legacy tombstone (prune helper) are protected.
    const keys = (await store.listRetainedArtifacts()).map(
      (a) => `${a.kind}:${a.key}`,
    );
    expect(keys.sort()).toEqual([
      "session:ses_active",
      "session:ses_legacy_1",
      "worktree:/tmp/agent-teams-worktrees/legacy-1",
    ]);
  });

  test("startup sweep aborts without removing orphans when the retained registry cannot be read (#53)", async () => {
    const runtime = new FakeRuntime();
    const store = new FailingListRetainedStore();
    const service = new TeamService({
      store,
      runtime,
      config: { ...DEFAULT_CONFIG, maxMembers: 3 },
      newGeneration: () => "gen-1",
    });
    const recorded = await service.spawn("ses_lead", {
      name: "worker",
      task: "Work",
    });
    // An otherwise-orphan plugin session: aged past the sweep grace,
    // parented to the lead, plugin-shaped title, unrecorded.
    const orphan = await runtime.createChild({
      parentID: "ses_lead",
      agent: "general",
      title: "Team ghost: crashed task",
    });
    runtime.sessionCreatedAt.set(orphan.sessionID, Date.now() - 3600_000);

    store.failListRetainedArtifacts = true;
    const errors: string[] = [];
    const errorSpy = spyOn(console, "error").mockImplementation(
      (...args: unknown[]) => {
        errors.push(args.map(String).join(" "));
      },
    );
    try {
      const restarted = new TeamService({
        store,
        runtime,
        config: { ...DEFAULT_CONFIG, maxMembers: 3 },
        newGeneration: () => "gen-1",
      });
      await restarted.hydrate();
    } finally {
      errorSpy.mockRestore();
    }

    // Registry read failure aborts removals rather than sweeping blind:
    // the orphan survives untouched (and the sweep said why).
    expect(
      errors.some((l) =>
        l.includes("orphan sweep skipped; could not list retained artifacts"),
      ),
    ).toBe(true);
    expect(runtime.sessions.has(orphan.sessionID)).toBe(true);
    expect(runtime.removedSessions).not.toContain(orphan.sessionID);
    expect(runtime.interrupts).not.toContain(orphan.sessionID);
    expect(runtime.sessions.has(recorded.member.sessionID)).toBe(true);
  });

  test("lead-missing cleanup attempts pending tombstones, persists cleared state, and logs distinctly (#46)", async () => {
    const { runtime, store, service } = setup(3);
    const retired = await service.spawn("ses_lead", {
      name: "retired",
      task: "Old",
      worktree: true,
    });
    await service.removeMember("ses_lead", "retired");
    const pending = await service.spawn("ses_lead", {
      name: "pending",
      task: "Work",
      worktree: true,
    });
    runtime.failNextRemoveSession = true;
    const removed = await service.removeMember("ses_lead", "pending", {
      deleteSession: true,
    });
    expect(removed.sessionDeleteError).toBeDefined();
    const tomb = (await store.get("ses_lead"))!.members.find(
      (m) => m.name === "pending",
    )!;
    expect(tomb.sessionDeletePending).toBe(true);
    expect(runtime.sessions.has(pending.member.sessionID)).toBe(true);

    runtime.sessions.delete("ses_lead");
    const errors: string[] = [];
    const errorSpy = spyOn(console, "error").mockImplementation(
      (...args: unknown[]) => {
        errors.push(
          args
            .map((arg) =>
              typeof arg === "string" ? arg : (JSON.stringify(arg) ?? String(arg)),
            )
            .join(" "),
        );
      },
    );
    try {
      const restarted = new TeamService({
        store,
        runtime,
        config: { ...DEFAULT_CONFIG, maxMembers: 3 },
        now: () => 500,
        newGeneration: () => "gen-1",
      });
      await restarted.hydrate();
    } finally {
      errorSpy.mockRestore();
    }

    // Pending deletion was attempted during lead-missing cleanup and the
    // cleared state persisted before the record was deleted.
    expect(await store.get("ses_lead")).toBeUndefined();
    expect(runtime.removedSessions).toContain(pending.member.sessionID);
    expect(runtime.sessions.has(pending.member.sessionID)).toBe(false);
    // Deliberately retained member is untouched; pending worktree retained.
    expect(runtime.sessions.has(retired.member.sessionID)).toBe(true);
    expect(runtime.removedWorktrees).not.toContain(pending.member.worktree!);
    const deletingLine = errors.find((line) =>
      line.includes("lead-missing cleanup deleting"),
    )!;
    expect(deletingLine).toContain(
      `retired (session ${retired.member.sessionID}, sessionRetained=true, sessionDeletePending=false`,
    );
    expect(deletingLine).toContain(
      `pending (session ${pending.member.sessionID}, sessionRetained=false, sessionDeletePending=false`,
    );
    // Registry: retired session + both worktrees survive; pending session gone.
    const registry = await store.listRetainedArtifacts();
    const keys = registry.map((a) => `${a.kind}:${a.key}`);
    expect(keys).toContain(`session:${retired.member.sessionID}`);
    expect(keys).not.toContain(`session:${pending.member.sessionID}`);
    expect(keys).toContain(`worktree:${pending.member.worktree!}`);
    expect(keys).toContain(`worktree:${retired.member.worktree!}`);
  });

  test("lead-missing cleanup keeps the record when a pending deletion fails, then retries (#46)", async () => {
    const { runtime, store, service } = setup(3);
    const pending = await service.spawn("ses_lead", {
      name: "pending",
      task: "Work",
      worktree: true,
    });
    runtime.failNextRemoveSession = true;
    await service.removeMember("ses_lead", "pending", {
      deleteSession: true,
    });
    runtime.sessions.delete("ses_lead");
    runtime.failNextRemoveSession = true;

    const errors: string[] = [];
    const errorSpy = spyOn(console, "error").mockImplementation(
      (...args: unknown[]) => {
        errors.push(
          args
            .map((arg) =>
              typeof arg === "string" ? arg : (JSON.stringify(arg) ?? String(arg)),
            )
            .join(" "),
        );
      },
    );
    const restarted = new TeamService({
      store,
      runtime,
      config: { ...DEFAULT_CONFIG, maxMembers: 3 },
      now: () => 500,
      newGeneration: () => "gen-1",
    });
    try {
      await restarted.hydrate();
    } finally {
      errorSpy.mockRestore();
    }

    const kept = (await store.get("ses_lead"))!;
    expect(kept).toBeDefined();
    const tomb = kept.members.find((m) => m.name === "pending")!;
    expect(tomb.sessionDeletePending).toBe(true);
    expect(tomb.sessionDeleted).not.toBe(true);
    expect(runtime.sessions.has(pending.member.sessionID)).toBe(true);
    expect(errors.some((l) => l.includes("cleanup incomplete"))).toBe(true);
    expect(errors.some((l) => l.includes("lead-missing cleanup deleting"))).toBe(
      false,
    );
    expect(
      errors.filter((l) => l.includes("member cleanup reported errors")),
    ).toHaveLength(1);

    await restarted.hydrate();
    expect(await store.get("ses_lead")).toBeUndefined();
    expect(runtime.sessions.has(pending.member.sessionID)).toBe(false);
  });

  test("disband-retained session and clean worktree survive a restart sweep, even with a new team (#47)", async () => {
    const runtime = new FakeRuntime();
    const store = new MemoryTeamStore();
    const config = { ...DEFAULT_CONFIG, maxMembers: 3 };
    const service = new TeamService({
      store,
      runtime,
      config,
      newGeneration: () => "gen-1",
    });
    const retained = await service.spawn("ses_lead", {
      name: "worker",
      task: "Old work",
      worktree: true,
    });
    const sid = retained.member.sessionID;
    const wt = retained.member.worktree!;
    await service.disband("ses_lead");

    expect(await store.get("ses_lead")).toBeUndefined();
    expect(runtime.sessions.has(sid)).toBe(true);
    expect(runtime.worktreeCreatedAt.has(wt)).toBe(true);
    const registry = await store.listRetainedArtifacts();
    expect(registry.map((a) => `${a.kind}:${a.key}`).sort()).toEqual([
      `session:${sid}`,
      `worktree:${wt}`,
    ]);

    const fresh = await service.spawn("ses_lead", {
      name: "fresh",
      task: "New work",
    });
    const agedAt = Date.now() - 300_000;
    runtime.sessionCreatedAt.set(sid, agedAt);
    runtime.worktreeCreatedAt.set(wt, agedAt);

    const restarted = new TeamService({
      store,
      runtime,
      config,
      newGeneration: () => "gen-2",
    });
    await restarted.hydrate();

    expect(runtime.sessions.has(sid)).toBe(true);
    expect(runtime.removedSessions).not.toContain(sid);
    expect(runtime.removedWorktrees).not.toContain(wt);
    expect(runtime.sessions.has(fresh.member.sessionID)).toBe(true);
  });

  test("sweep garbage-collects registry entries absent from a fetched inventory (#47)", async () => {
    const runtime = new FakeRuntime();
    const store = new MemoryTeamStore();
    const config = { ...DEFAULT_CONFIG, maxMembers: 3 };
    const service = new TeamService({
      store,
      runtime,
      config,
      newGeneration: () => "gen-1",
    });
    const spawned = await service.spawn("ses_lead", {
      name: "worker",
      task: "Work",
      worktree: true,
    });
    const sid = spawned.member.sessionID;
    const wt = spawned.member.worktree!;
    await service.disband("ses_lead");
    expect(await store.listRetainedArtifacts()).toHaveLength(2);

    // Manual deletion outside the plugin: both artifacts leave inventory.
    runtime.sessions.delete(sid);
    const wtIndex = runtime.createdWorktrees.findIndex(
      (entry) => entry.directory === wt,
    );
    if (wtIndex >= 0) runtime.createdWorktrees.splice(wtIndex, 1);
    runtime.worktreeCreatedAt.delete(wt);

    const restarted = new TeamService({
      store,
      runtime,
      config,
      newGeneration: () => "gen-2",
    });
    await restarted.hydrate();

    expect(await store.listRetainedArtifacts()).toEqual([]);
    expect(runtime.removedSessions).not.toContain(sid);
  });

  test("sweep GC defers entries registered mid-sweep to the next sweep (#46 review)", async () => {
    const runtime = new FakeRuntime();
    const store = new MemoryTeamStore();
    const config = { ...DEFAULT_CONFIG, maxMembers: 3 };
    const service = new TeamService({
      store,
      runtime,
      config,
      newGeneration: () => "gen-1",
    });
    const recorded = await service.spawn("ses_lead", {
      name: "worker",
      task: "Work",
    });
    // An aged orphan worktree forces a refreshGuards re-read during the
    // worktree loop — after the mid-sweep registration below.
    const orphanWt = await runtime.createWorktree(
      "agent-teams-orphan-gen-1-xyz",
    );
    runtime.worktreeCreatedAt.set(
      orphanWt.directory,
      Date.now() - 3_600_000,
    );

    // Register a retained entry for a session created AFTER the sweep's
    // session inventory was fetched (inside listWorktrees, which runs
    // after it). The pre-fix GC judged the refreshed snapshot against
    // that stale inventory and dropped the entry.
    let injected = false;
    let lateSessionID = "";
    const originalListWorktrees = runtime.listWorktrees.bind(runtime);
    runtime.listWorktrees = async () => {
      const entries = await originalListWorktrees();
      if (!injected) {
        injected = true;
        const late = await runtime.createChild({
          parentID: "ses_lead",
          agent: "general",
          title: "Team late: registered mid-sweep",
        });
        lateSessionID = late.sessionID;
        await store.putRetainedArtifacts([
          {
            kind: "session",
            key: late.sessionID,
            leadSessionID: "ses_lead",
            name: "late",
            retainedAt: Date.now(),
          },
        ]);
      }
      return entries;
    };

    const restarted = new TeamService({
      store,
      runtime,
      config,
      newGeneration: () => "gen-1",
    });
    await restarted.hydrate();

    expect(injected).toBe(true);
    expect(lateSessionID).not.toBe("");
    // The sweep still did its job, and the mid-sweep entry survived GC.
    expect(runtime.removedWorktrees).toContain(orphanWt.directory);
    expect(runtime.sessions.has(recorded.member.sessionID)).toBe(true);
    const keysAfterFirst = (await store.listRetainedArtifacts()).map(
      (a) => `${a.kind}:${a.key}`,
    );
    expect(keysAfterFirst).toContain(`session:${lateSessionID}`);

    // Deferred, not immortal: once the session is actually gone, the next
    // sweep's initial snapshot includes the entry and GCs it.
    runtime.sessions.delete(lateSessionID);
    const restarted2 = new TeamService({
      store,
      runtime,
      config,
      newGeneration: () => "gen-1",
    });
    await restarted2.hydrate();
    const keysAfterSecond = (await store.listRetainedArtifacts()).map(
      (a) => `${a.kind}:${a.key}`,
    );
    expect(keysAfterSecond).not.toContain(`session:${lateSessionID}`);
  });

  test("session.deleted events prune tombstones to the bound immediately (#46 review)", async () => {
    const { store, service } = setup(100);
    const sessionIDs: string[] = [];
    for (let index = 1; index <= 55; index += 1) {
      const spawned = await service.spawn("ses_lead", {
        name: `worker-${index}`,
        task: "Work",
      });
      sessionIDs.push(spawned.member.sessionID);
    }
    for (const sessionID of sessionIDs) {
      await service.handleEvent({
        type: "session.deleted",
        data: { sessionID },
      });
    }

    const team = (await store.get("ses_lead"))!;
    expect(team.members).toHaveLength(50);
    expect(team.members.every((m) => m.status === "removed")).toBe(true);
    expect(team.reservedNames).toEqual([
      "worker-1",
      "worker-2",
      "worker-3",
      "worker-4",
      "worker-5",
    ]);
    // Evicted tombstones' sessions stay registry-protected.
    expect(
      (await store.listRetainedArtifacts()).filter(
        (a) => a.kind === "session",
      ),
    ).toHaveLength(55);
  });

  test("verified-missing tombstones are marked deleted and evictable (#48)", async () => {
    const { runtime, store, service } = setup(100);
    const spawnedIDs: string[] = [];
    for (let index = 1; index <= 55; index += 1) {
      const spawned = await service.spawn("ses_lead", {
        name: `worker-${index}`,
        task: "Work",
      });
      spawnedIDs.push(spawned.member.sessionID);
    }
    for (const sessionID of spawnedIDs) runtime.sessions.delete(sessionID);

    const restarted = new TeamService({
      store,
      runtime,
      config: {
        ...DEFAULT_CONFIG,
        maxMembers: 100,
        maxTasks: 10,
        waitTimeoutMs: 1000,
      },
      now: () => 100,
      newGeneration: () => "gen-1",
    });
    await restarted.hydrate();

    const team = (await store.get("ses_lead"))!;
    expect(team.members).toHaveLength(50);
    expect(
      team.members.every(
        (m) => m.status === "removed" && m.sessionDeleted === true,
      ),
    ).toBe(true);
    expect(team.reservedNames).toEqual([
      "worker-1",
      "worker-2",
      "worker-3",
      "worker-4",
      "worker-5",
    ]);
    // Proven-missing sessions owe nothing: no registry protection retained.
    expect(
      (await store.listRetainedArtifacts()).filter(
        (a) => a.kind === "session",
      ),
    ).toEqual([]);
  });

  test("verified-missing cross-check: a session still in inventory is registered, not marked deleted (#48/#43)", async () => {
    const { runtime, store, service } = setup(3);
    const spawned = await service.spawn("ses_lead", {
      name: "worker",
      task: "Work",
      worktree: true,
    });
    const sid = spawned.member.sessionID;
    const wt = spawned.member.worktree!;
    const originalGet = runtime.getSession.bind(runtime);
    runtime.getSession = async (sessionID: string) =>
      sessionID === sid ? undefined : originalGet(sessionID);

    const restarted = new TeamService({
      store,
      runtime,
      config: { ...DEFAULT_CONFIG, maxMembers: 3 },
      now: () => 100,
      newGeneration: () => "gen-1",
    });
    await restarted.hydrate();

    const member = (await store.get("ses_lead"))!.members[0]!;
    expect(member.status).toBe("removed");
    expect(member.sessionDeleted).not.toBe(true);
    const keys = (await store.listRetainedArtifacts()).map(
      (a) => `${a.kind}:${a.key}`,
    );
    expect(keys).toContain(`session:${sid}`);
    expect(keys).toContain(`worktree:${wt}`);
    expect(runtime.sessions.has(sid)).toBe(true);
  });

  test("orphan sweep keeps worktrees of sessions whose interrupt or removal failed (#49 C6)", async () => {
    const runtime = new FakeRuntime();
    const store = new MemoryTeamStore();
    const config = { ...DEFAULT_CONFIG, maxMembers: 3 };
    const service = new TeamService({
      store,
      runtime,
      config,
      newGeneration: () => "gen-1",
    });
    await service.spawn("ses_lead", { name: "worker", task: "Work" });
    const ghost = await runtime.createChild({
      parentID: "ses_lead",
      agent: "general",
      title: "Team ghost: crashed task",
    });
    const phantom = await runtime.createChild({
      parentID: "ses_lead",
      agent: "general",
      title: "Team phantom: crashed task",
    });
    const ghostWt = await runtime.createWorktree("agent-teams-ghost-gen-1-abc");
    const phantomWt = await runtime.createWorktree(
      "agent-teams-phantom-gen-1-def",
    );
    const agedAt = Date.now() - 3_600_000;
    for (const sessionID of [ghost.sessionID, phantom.sessionID]) {
      runtime.sessionCreatedAt.set(sessionID, agedAt);
    }
    for (const dir of [ghostWt.directory, phantomWt.directory]) {
      runtime.worktreeCreatedAt.set(dir, agedAt);
    }
    const originalInterrupt = runtime.interrupt.bind(runtime);
    runtime.interrupt = async (sessionID: string) => {
      if (sessionID === ghost.sessionID) {
        throw new Error("simulated interrupt failure");
      }
      return originalInterrupt(sessionID);
    };
    const originalRemove = runtime.removeSession.bind(runtime);
    runtime.removeSession = async (sessionID: string) => {
      if (sessionID === phantom.sessionID) {
        throw new Error("simulated session removal failure");
      }
      return originalRemove(sessionID);
    };

    const errors: string[] = [];
    const errorSpy = spyOn(console, "error").mockImplementation(
      (...args: unknown[]) => {
        errors.push(
          args
            .map((arg) =>
              typeof arg === "string" ? arg : (JSON.stringify(arg) ?? String(arg)),
            )
            .join(" "),
        );
      },
    );
    try {
      const restarted = new TeamService({
        store,
        runtime,
        config,
        newGeneration: () => "gen-1",
      });
      await restarted.hydrate();
    } finally {
      errorSpy.mockRestore();
    }

    expect(runtime.sessions.has(ghost.sessionID)).toBe(true);
    expect(runtime.sessions.has(phantom.sessionID)).toBe(true);
    expect(runtime.removedWorktrees).not.toContain(ghostWt.directory);
    expect(runtime.removedWorktrees).not.toContain(phantomWt.directory);
    expect(runtime.worktreeCreatedAt.has(ghostWt.directory)).toBe(true);
    expect(runtime.worktreeCreatedAt.has(phantomWt.directory)).toBe(true);
    expect(
      errors.some(
        (l) =>
          l.includes("skipping worktree") &&
          l.includes(ghostWt.directory),
      ),
    ).toBe(true);
    expect(
      errors.some(
        (l) =>
          l.includes("skipping worktree") &&
          l.includes(phantomWt.directory),
      ),
    ).toBe(true);
  });

  test("orphan sweep keeps a worktree when the failed session name has a sanitized slug (#49 C6)", async () => {
    const runtime = new FakeRuntime();
    const store = new MemoryTeamStore();
    const config = { ...DEFAULT_CONFIG, maxMembers: 3 };
    const service = new TeamService({
      store,
      runtime,
      config,
      newGeneration: () => "gen-1",
    });
    // A live team record makes its lead known to the orphan sweep.
    await service.spawn("ses_lead", { name: "worker", task: "Work" });
    const orphan = await runtime.createChild({
      parentID: "ses_lead",
      agent: "general",
      title: "Team a--b: crashed task",
    });
    // worktreeName("a--b") sanitizes the directory base to "agent-teams-a-b-…".
    const orphanWt = await runtime.createWorktree(
      "agent-teams-a-b-gen-1-abc",
    );
    const agedAt = Date.now() - 3_600_000;
    runtime.sessionCreatedAt.set(orphan.sessionID, agedAt);
    runtime.worktreeCreatedAt.set(orphanWt.directory, agedAt);
    const originalInterrupt = runtime.interrupt.bind(runtime);
    runtime.interrupt = async (sessionID: string) => {
      if (sessionID === orphan.sessionID) {
        throw new Error("simulated interrupt failure");
      }
      return originalInterrupt(sessionID);
    };

    const errors: string[] = [];
    const errorSpy = spyOn(console, "error").mockImplementation(
      (...args: unknown[]) => {
        errors.push(args.map((arg) => String(arg)).join(" "));
      },
    );
    try {
      const restarted = new TeamService({
        store,
        runtime,
        config,
        newGeneration: () => "gen-1",
      });
      await restarted.hydrate();
    } finally {
      errorSpy.mockRestore();
    }

    expect(runtime.sessions.has(orphan.sessionID)).toBe(true);
    expect(runtime.removedWorktrees).not.toContain(orphanWt.directory);
    expect(runtime.worktreeCreatedAt.has(orphanWt.directory)).toBe(true);
    expect(
      errors.some(
        (line) =>
          line.includes("skipping worktree") &&
          line.includes(orphanWt.directory),
      ),
    ).toBe(true);
  });

  test("disband keeps a worktree when its session deletion fails, then retry removes both (#49 C6)", async () => {
    const { runtime, store, service } = setup();
    const spawned = await service.spawn("ses_lead", {
      name: "worker",
      task: "Work",
      worktree: true,
    });
    const child = spawned.member.sessionID;
    const worktree = spawned.member.worktree!;
    const team = (await store.get("ses_lead"))!;
    runtime.failNextRemoveSession = true;

    const first = await service.disband("ses_lead", {
      generation: team.generation,
      deleteSessions: true,
      removeWorktrees: true,
    });
    expect(first.errors.length).toBeGreaterThan(0);
    expect(await store.get("ses_lead")).toBeDefined();
    expect(runtime.sessions.has(child)).toBe(true);
    expect(runtime.removedWorktrees).toEqual([]);

    const second = await service.disband("ses_lead", {
      generation: team.generation,
      deleteSessions: true,
      removeWorktrees: true,
    });
    expect(second.errors).toEqual([]);
    expect(await store.get("ses_lead")).toBeUndefined();
    expect(runtime.sessions.has(child)).toBe(false);
    expect(runtime.removedWorktrees).toEqual([worktree]);
  });

  test("lead-missing cleanup reports errors when the record vanishes mid-cleanup, snapshot site (#49 C7)", async () => {
    const { runtime, store, service } = setup(3);
    await service.spawn("ses_lead", { name: "worker", task: "Work" });
    runtime.sessions.delete("ses_lead");
    let first = true;
    runtime.removeSession = async () => {
      if (first) {
        first = false;
        await store.remove("ses_lead");
        throw new Error("simulated session removal failure");
      }
      throw new Error("unexpected second removal");
    };

    const errors: string[] = [];
    const errorSpy = spyOn(console, "error").mockImplementation(
      (...args: unknown[]) => {
        errors.push(
          args
            .map((arg) =>
              typeof arg === "string" ? arg : (JSON.stringify(arg) ?? String(arg)),
            )
            .join(" "),
        );
      },
    );
    try {
      const restarted = new TeamService({
        store,
        runtime,
        config: { ...DEFAULT_CONFIG, maxMembers: 3 },
        now: () => 500,
        newGeneration: () => "gen-1",
      });
      await restarted.hydrate();
    } finally {
      errorSpy.mockRestore();
    }

    expect(await store.get("ses_lead")).toBeUndefined();
    expect(
      errors.filter((l) => l.includes("member cleanup reported errors")),
    ).toHaveLength(1);
    expect(
      errors.some((l) => l.includes("simulated session removal failure")),
    ).toBe(true);
  });

  test("lead-missing cleanup reports errors when the record vanishes at the final lock (#49 C7)", async () => {
    class InjectingMutex extends KeyedMutex {
      armed = false;
      calls = 0;
      injected = false;
      constructor(private readonly onFinal: () => Promise<void>) {
        super();
      }
      override run<T>(
        key: string,
        work: () => Promise<T> | T,
        options?: KeyedMutexOptions,
      ): Promise<T> {
        if (this.armed) {
          this.calls += 1;
          if (this.calls === 2 && !this.injected) {
            this.injected = true;
            return (async () => {
              await this.onFinal();
              return super.run(key, work, options);
            })();
          }
        }
        return super.run(key, work, options);
      }
    }

    const runtime = new FakeRuntime();
    const store = new MemoryTeamStore();
    const locks = new InjectingMutex(async () => {
      await store.remove("ses_lead");
    });
    const config = { ...DEFAULT_CONFIG, maxMembers: 3 };
    const service = new TeamService({
      store,
      runtime,
      config,
      now: () => 100,
      newGeneration: () => "gen-1",
      locks,
    });
    const spawned = await service.spawn("ses_lead", {
      name: "worker",
      task: "Work",
    });
    runtime.sessions.delete("ses_lead");
    runtime.interrupt = async () => {
      throw new Error("simulated interrupt failure C7b");
    };
    const originalRemove = runtime.removeSession.bind(runtime);
    runtime.removeSession = async (sessionID: string) => {
      const result = await originalRemove(sessionID);
      locks.armed = true;
      return result;
    };

    const errors: string[] = [];
    const errorSpy = spyOn(console, "error").mockImplementation(
      (...args: unknown[]) => {
        errors.push(
          args
            .map((arg) =>
              typeof arg === "string" ? arg : (JSON.stringify(arg) ?? String(arg)),
            )
            .join(" "),
        );
      },
    );
    try {
      const restarted = new TeamService({
        store,
        runtime,
        config,
        now: () => 500,
        newGeneration: () => "gen-1",
        locks,
      });
      await restarted.hydrate();
    } finally {
      errorSpy.mockRestore();
    }

    expect(locks.injected).toBe(true);
    expect(await store.get("ses_lead")).toBeUndefined();
    expect(runtime.removedSessions).toContain(spawned.member.sessionID);
    expect(
      errors.filter((l) => l.includes("member cleanup reported errors")),
    ).toHaveLength(1);
    expect(
      errors.some((l) => l.includes("simulated interrupt failure C7b")),
    ).toBe(true);
  });

  test("removed-member eviction follows removedAt order, not spawn order (#43)", async () => {
    const runtime = new FakeRuntime();
    const store = new MemoryTeamStore();
    let tick = 1_000;
    const service = new TeamService({
      store,
      runtime,
      config: {
        ...DEFAULT_CONFIG,
        maxMembers: 8,
        maxTasks: 10,
        waitTimeoutMs: 1000,
      },
      now: () => tick,
      newGeneration: () => "gen-1",
    });
    const early = [
      "early-1",
      "early-2",
      "early-3",
      "early-4",
      "early-5",
      "early-6",
    ];
    for (const name of early) {
      await service.spawn("ses_lead", { name, task: "Work" });
    }
    // Remove in reverse spawn order, each at a later tick, so removedAt
    // order is early-6 (oldest) .. early-1 (newest of this batch).
    for (const name of [...early].reverse()) {
      tick += 100;
      await service.removeMember("ses_lead", name, { deleteSession: true });
    }
    // 49 more deleted tombstones push the total to 55, past the bound.
    for (let index = 1; index <= 49; index += 1) {
      const name = `worker-${index}`;
      await service.spawn("ses_lead", { name, task: "Work" });
      tick += 100;
      await service.removeMember("ses_lead", name, { deleteSession: true });
    }
    // No hydrate needed: completion commits prune (#46), bound holds now.

    const team = (await store.get("ses_lead"))!;
    expect(team.members).toHaveLength(50);
    // Oldest-removed evicted first; early-1 (spawned first, removed last
    // in its batch) is retained despite its array position.
    expect(team.reservedNames).toEqual([
      "early-6",
      "early-5",
      "early-4",
      "early-3",
      "early-2",
    ]);
    const names = team.members.map((member) => member.name);
    expect(names).toContain("early-1");
    expect(names).not.toContain("early-6");
  });

  test("two instances sharing storage lose updates (ADR 0011 unsupported multi-process) (#27)", async () => {
    // Characterization test: separate lock tables simulate separate server
    // processes against one shared store. Whole-record last-writer-wins
    // silently drops the other process's intervening commit. This pins the
    // documented unsupported behavior; if the host ever gains conditional
    // writes, this test must be rewritten with the fix.
    const inner = new MemoryTeamStore();
    class StaleViewStore implements TeamStore {
      snapshot: ReturnType<typeof cloneTeam> | undefined;
      async get(teamID: string) {
        return this.snapshot ? cloneTeam(this.snapshot) : inner.get(teamID);
      }
      async put(team: Parameters<TeamStore["put"]>[0]) {
        return inner.put(team);
      }
      async remove(teamID: string) {
        return inner.remove(teamID);
      }
      async list() {
        return inner.list();
      }
      async listRetainedArtifacts() {
        return inner.listRetainedArtifacts();
      }
      async putRetainedArtifacts(
        list: Parameters<TeamStore["putRetainedArtifacts"]>[0],
      ) {
        return inner.putRetainedArtifacts(list);
      }
      async removeRetainedArtifacts(
        list: Parameters<TeamStore["removeRetainedArtifacts"]>[0],
      ) {
        return inner.removeRetainedArtifacts(list);
      }
    }
    const staleStore = new StaleViewStore();
    const runtime = new FakeRuntime();
    const makeService = (store: TeamStore) =>
      new TeamService({
        store,
        runtime,
        config: { ...DEFAULT_CONFIG, maxMembers: 8 },
        now: () => 100,
        newGeneration: () => "gen-1",
        locks: new KeyedMutex({ acquireTimeoutMs: 0 }),
        notifier: new TeamNotifier(),
      });
    const serviceA = makeService(staleStore);
    const serviceB = makeService(inner);

    await serviceA.spawn("ses_lead", { name: "w1", task: "One" });
    staleStore.snapshot = (await inner.get("ses_lead"))!;

    // Process B commits a second member against the shared store.
    await serviceB.spawn("ses_lead", { name: "w2", task: "Two" });
    expect((await inner.get("ses_lead"))!.members.map((m) => m.name)).toEqual([
      "w1",
      "w2",
    ]);

    // Process A now writes from its stale whole-record snapshot: w2 is lost.
    await serviceA.createTask("ses_lead", { subject: "From A" });
    const team = (await inner.get("ses_lead"))!;
    expect(team.members.map((member) => member.name)).toEqual(["w1"]);
    expect(team.tasks).toHaveLength(1);
  });
});
