import { describe, expect, spyOn, test } from "bun:test";
import { DEFAULT_CONFIG } from "../src/config";
import { TeamService } from "../src/service";
import { MemoryTeamStore } from "../src/store";
import {
  registerTeamTools,
  type PermissionLike,
  type ToolDefinition,
} from "../src/tools";
import type { TeamConfig } from "../src/types";
import { FakeRuntime, toolContext } from "./helpers/fake-runtime";

function setup(
  overrides: Partial<TeamConfig> = {},
  permissionOverride?: PermissionLike["assert"],
) {
  const runtime = new FakeRuntime();
  const store = new MemoryTeamStore();
  const config = { ...DEFAULT_CONFIG, ...overrides };
  const service = new TeamService({ store, runtime, config, now: () => 100 });
  const tools = new Map<string, ToolDefinition>();
  const permissions: Array<Parameters<PermissionLike["assert"]>[0]> = [];
  const permission: PermissionLike = {
    assert:
      permissionOverride ??
      (async (input) => {
        permissions.push(input);
      }),
  };

  registerTeamTools(
    { add: (tool) => tools.set(tool.name, tool) },
    service,
    config,
    permission,
  );

  const call = async (
    name: string,
    input: unknown,
    sessionID = "ses_lead",
  ) => {
    const tool = tools.get(name);
    if (!tool) throw new Error(`Tool "${name}" is not registered.`);
    return tool.execute(input, toolContext(sessionID));
  };

  return { runtime, store, service, tools, permissions, call };
}

function parse(result: { content: string }) {
  return JSON.parse(result.content);
}

describe("team tools", () => {
  test("registers the complete tool surface in order", () => {
    const { tools } = setup();
    expect([...tools.keys()]).toEqual([
      "team_spawn",
      "team_list",
      "team_send",
      "team_wait",
      "team_message_list",
      "team_result",
      "team_interrupt",
      "team_remove",
      "team_disband",
      "team_task_create",
      "team_task_list",
      "team_task_get",
      "team_task_update",
    ]);
  });

  test("spawns through the tool and asserts the subagent permission", async () => {
    const { permissions, call } = setup();
    const body = parse(
      await call("team_spawn", {
        name: "reviewer",
        agent: "general",
        task: "Review the diff",
      }),
    );

    expect(body.ok).toBe(true);
    expect(body.member.name).toBe("reviewer");
    expect(permissions).toHaveLength(1);
    expect(permissions[0]).toMatchObject({
      sessionID: "ses_lead",
      agent: "build",
      action: "subagent",
      resources: ["general"],
    });
  });

  test("passes the worktree option through the spawn tool", async () => {
    const { runtime, call } = setup();
    const body = parse(
      await call("team_spawn", {
        name: "reviewer",
        task: "Review the diff",
        worktree: true,
      }),
    );

    expect(body.ok).toBe(true);
    const directory = runtime.createdWorktrees[0]?.directory;
    expect(directory).toBeDefined();
    expect(body.member.worktree).toBe(directory);
    // Mutation results carry a brief team view; the roster comes from team_list.
    expect(body.team.members).toBeUndefined();
    expect(body.team.generation).toBeDefined();
    const listed = parse(await call("team_list", {}));
    expect(listed.team.members[0].worktree).toBe(directory);
    expect(runtime.createInputs[0]?.location).toEqual({ directory });
  });

  test("mutation results return a brief team view, not the full roster", async () => {
    const { call } = setup();
    const spawned = parse(
      await call("team_spawn", { name: "reviewer", task: "Review the diff" }),
    );
    expect(spawned.team).toMatchObject({
      teamID: "ses_lead",
      generation: expect.any(String),
      capacity: { running: 1, limit: 8 },
      tasks: { total: 0, pending: 0, in_progress: 0, completed: 0 },
    });
    expect(spawned.team.members).toBeUndefined();
    expect(spawned.team.lead).toBeUndefined();
    // Warnings ride along on mutation results so the actor causing an
    // overlap sees it without a follow-up team_list.
    expect(spawned.team.warnings).toEqual([]);

    const created = parse(
      await call("team_task_create", { subject: "Review diff" }),
    );
    expect(created.task.subject).toBe("Review diff");
    expect(created.team.tasks).toMatchObject({ total: 1, pending: 1 });
    expect(created.team.members).toBeUndefined();

    const listed = parse(await call("team_list", {}));
    expect(listed.team.members).toHaveLength(1);
    expect(listed.team.warnings).toEqual([]);
  });

  test("exposes seed_context and returns seed metadata", async () => {
    const { runtime, tools, call } = setup();
    const spawnSchema = tools.get("team_spawn")?.input as {
      properties: Record<string, { type?: string }>;
    };
    expect(spawnSchema.properties.seed_context?.type).toBe("boolean");
    runtime.conversation = "user: Build the auth flow";

    const body = parse(
      await call("team_spawn", {
        name: "reviewer",
        task: "Review the diff",
        seed_context: true,
      }),
    );

    expect(body.ok).toBe(true);
    expect(body.member.seededContext).toBe(true);
    expect(body.member.contextSeedChars).toBe(
      "user: Build the auth flow".length,
    );
    expect(body.team.members).toBeUndefined();
    const listed = parse(await call("team_list", {}));
    expect(listed.team.members[0]).toMatchObject({
      seededContext: true,
      contextSeedChars: "user: Build the auth flow".length,
    });
    expect(runtime.prompts[0]?.text).toContain(
      "Parent context excerpt (not a fork; text only)",
    );
    expect(runtime.prompts[0]?.text).toContain("Build the auth flow");
  });

  test("propagates a permission rejection instead of returning an error envelope", async () => {
    const { runtime, store, call } = setup({}, async () => {
      throw new Error("denied by the user");
    });

    await expect(
      call("team_spawn", { name: "reviewer", task: "Review" }),
    ).rejects.toThrow("denied by the user");
    expect(runtime.prompts).toHaveLength(0);
    expect(await store.list()).toHaveLength(0);
  });

  test("supports member messaging, removal, and removed-member denial", async () => {
    const { runtime, permissions, call } = setup();
    const spawned = parse(
      await call("team_spawn", { name: "reviewer", task: "Review" }),
    );
    const memberID = spawned.member.sessionID as string;

    const sent = parse(
      await call("team_send", { to: "lead", message: "I found an issue." }, memberID),
    );
    expect(sent.ok).toBe(true);
    expect(sent.to).toBe("lead");
    expect(permissions.at(-1)).toMatchObject({
      action: "team",
      resources: ["send"],
      metadata: { target: "lead" },
    });
    expect(runtime.prompts.at(-1)?.sessionID).toBe("ses_lead");

    const removed = parse(
      await call("team_remove", {
        name: "reviewer",
        generation: spawned.team.generation,
      }),
    );
    expect(removed.ok).toBe(true);
    expect(removed.member.status).toBe("removed");
    expect(permissions.at(-1)).toMatchObject({
      action: "team",
      resources: ["remove"],
      metadata: { name: "reviewer", deleteSession: false },
    });

    const denied = parse(await call("team_list", {}, memberID));
    expect(denied.ok).toBe(false);
    expect(denied.error.code).toBe("NOT_A_TEAM_MEMBER");

    const undeliverable = parse(
      await call("team_send", { to: "reviewer", message: "hello" }),
    );
    expect(undeliverable.ok).toBe(false);
    expect(undeliverable.error.code).toBe("MEMBER_NOT_FOUND");
  });

  test("cleans up worktrees only when the tool flags request it", async () => {
    const { runtime, permissions, call } = setup();
    const first = parse(
      await call("team_spawn", {
        name: "reviewer",
        task: "Review",
        worktree: true,
      }),
    );
    const kept = parse(
      await call("team_remove", {
        name: "reviewer",
        generation: first.team.generation,
      }),
    );
    expect(kept.worktreeRemoved).toBeUndefined();
    expect(runtime.removedWorktrees).toEqual([]);

    const second = parse(
      await call("team_spawn", {
        name: "tester",
        task: "Test",
        worktree: true,
      }),
    );
    const removed = parse(
      await call("team_remove", {
        name: "tester",
        generation: second.team.generation,
        remove_worktree: true,
      }),
    );
    expect(removed.worktreeRemoved).toBe(second.member.worktree);
    expect(permissions.at(-1)).toMatchObject({
      action: "team",
      resources: ["remove"],
      metadata: { name: "tester", removeWorktree: true },
    });

    const third = parse(
      await call("team_spawn", {
        name: "builder",
        task: "Build",
        worktree: true,
      }),
    );
    const disbanded = parse(
      await call("team_disband", {
        generation: third.team.generation,
        remove_worktrees: true,
      }),
    );
    // The removed tester's worktree was already cleaned; the worktree kept by
    // the first remove and the builder's worktree are cleaned at disband.
    expect(disbanded.removedWorktrees.sort()).toEqual(
      [first.member.worktree, third.member.worktree].sort(),
    );
    expect(permissions.at(-1)).toMatchObject({
      action: "team",
      resources: ["disband"],
      metadata: { removeWorktrees: true },
    });
  });

  test("applies a task compare-and-set and exposes stale revisions", async () => {
    const { permissions, call } = setup();
    const created = parse(
      await call("team_task_create", {
        subject: "Review auth",
        write_scopes: ["src/auth"],
      }),
    );
    expect(created.ok).toBe(true);
    expect(created.task.id).toBe("task-1");

    const claimed = parse(
      await call("team_task_update", {
        id: "task-1",
        generation: created.task.generation,
        revision: 1,
        action: "claim",
      }),
    );
    expect(claimed.ok).toBe(true);
    expect(claimed.task.revision).toBe(2);
    expect(claimed.task.owner.name).toBe("lead");

    const stale = parse(
      await call("team_task_update", {
        id: "task-1",
        generation: created.task.generation,
        revision: 1,
        action: "complete",
      }),
    );
    expect(stale.ok).toBe(false);
    expect(stale.error.code).toBe("TASK_STALE_REVISION");
    expect(stale.error.details.currentRevision).toBe(2);
    expect(permissions.at(-1)).toMatchObject({
      action: "team",
      resources: ["task:update"],
      metadata: { taskID: "task-1", action: "complete" },
    });

    const completed = parse(
      await call("team_task_update", {
        id: "task-1",
        generation: created.task.generation,
        revision: 2,
        action: "complete",
      }),
    );
    expect(completed.ok).toBe(true);
    expect(completed.task.status).toBe("completed");
  });

  test("unexpected errors are wrapped in the INTERNAL envelope", async () => {
    class ThrowingStore extends MemoryTeamStore {
      override async list(): Promise<never> {
        throw new Error("storage exploded");
      }
    }
    const runtime = new FakeRuntime();
    const store = new ThrowingStore();
    const config = { ...DEFAULT_CONFIG };
    const service = new TeamService({ store, runtime, config, now: () => 100 });
    const tools = new Map<string, ToolDefinition>();
    registerTeamTools(
      { add: (tool) => tools.set(tool.name, tool) },
      service,
      config,
      { assert: async () => {} } as never,
    );
    const errorSpy = spyOn(console, "error").mockImplementation(() => {});
    try {
      const result = parse(
        await tools.get("team_list")!.execute({}, toolContext("ses_lead")),
      );
      expect(result.ok).toBe(false);
      expect(result.error.code).toBe("INTERNAL");
      expect(result.error.details.cause).toContain("storage exploded");
    } finally {
      errorSpy.mockRestore();
    }
  });

  test("passes a completion result payload through and reads it back", async () => {
    const { tools, call } = setup();

    // The payload accepts any JSON value (no object-only restriction).
    const updateInput = tools.get("team_task_update")?.input as {
      properties: Record<string, { type?: string }>;
    };
    expect(updateInput.properties.result).toBeDefined();
    expect(updateInput.properties.result?.type).toBeUndefined();

    const spawned = parse(
      await call("team_spawn", {
        name: "reviewer",
        task: "Return a summary",
        result_schema: {
          type: "object",
          required: ["summary"],
          properties: { summary: { type: "string" } },
        },
      }),
    );
    expect(spawned.ok).toBe(true);
    const memberID = spawned.member.sessionID as string;

    const created = parse(
      await call("team_task_create", { subject: "Summarize" }),
    );
    const claimed = parse(
      await call(
        "team_task_update",
        {
          id: "task-1",
          generation: created.task.generation,
          revision: 1,
          action: "claim",
        },
        memberID,
      ),
    );
    expect(claimed.ok).toBe(true);

    const invalid = parse(
      await call(
        "team_task_update",
        {
          id: "task-1",
          generation: created.task.generation,
          revision: 2,
          action: "complete",
          result: { summary: 42 },
        },
        memberID,
      ),
    );
    expect(invalid.ok).toBe(false);
    expect(invalid.error.code).toBe("RESULT_INVALID");

    const completed = parse(
      await call(
        "team_task_update",
        {
          id: "task-1",
          generation: created.task.generation,
          revision: 2,
          action: "complete",
          result: { summary: "done" },
        },
        memberID,
      ),
    );
    expect(completed.ok).toBe(true);
    expect(completed.task.status).toBe("completed");

    const result = parse(await call("team_result", { name: "reviewer" }));
    expect(result.ok).toBe(true);
    expect(result.valid).toBe(true);
    expect(result.json).toEqual({ summary: "done" });
    expect(result.source).toBe("completion_payload");
    expect(result.taskID).toBe("task-1");
  });

  test("lists and reads stored messages, including queued ones", async () => {
    const { store, service, call } = setup();
    const reviewer = parse(
      await call("team_spawn", { name: "reviewer", task: "Review" }),
    );
    const memberID = reviewer.member.sessionID as string;

    await call("team_send", { to: "lead", message: "first" }, memberID);
    await call("team_send", { to: "lead", message: "second" }, memberID);

    const team = await store.get("ses_lead");
    team!.messages.push({
      id: "msg-queued",
      from: { sessionID: "ses_lead", name: "lead" },
      to: { sessionID: memberID, name: "reviewer" },
      text: "queued payload",
      status: "queued",
      createdAt: 3,
    });
    await store.put(team!);

    const all = parse(await call("team_message_list", {}));
    expect(all.ok).toBe(true);
    expect(all.total).toBe(3);
    expect(all.messages.map((message: { id: string }) => message.id)).toEqual([
      "msg-1",
      "msg-2",
      "msg-queued",
    ]);

    const queued = parse(
      await call("team_message_list", { status: "queued" }),
    );
    expect(queued.messages).toHaveLength(1);
    expect(queued.messages[0].text).toBe("queued payload");

    const one = parse(
      await call("team_message_list", { id: "msg-1" }),
    );
    expect(one.messages).toHaveLength(1);
    expect(one.messages[0].text).toBe("first");

    const missing = parse(
      await call("team_message_list", { id: "msg-404" }),
    );
    expect(missing.ok).toBe(false);
    expect(missing.error.code).toBe("MESSAGE_NOT_FOUND");
  });

  test("uses coarse permission resources for interrupt, remove, and task delete", async () => {
    const { runtime, permissions, call } = setup();
    const first = parse(
      await call("team_spawn", { name: "one", task: "One" }),
    );
    const second = parse(
      await call("team_spawn", { name: "two", task: "Two" }),
    );

    const interrupted = parse(
      await call("team_interrupt", {
        to: "one",
        generation: first.team.generation,
      }),
    );
    expect(interrupted.ok).toBe(true);
    expect(permissions.at(-1)).toMatchObject({
      action: "team",
      resources: ["interrupt"],
      metadata: { target: "one" },
    });

    const removed = parse(
      await call("team_remove", {
        name: "one",
        generation: first.team.generation,
        delete_session: true,
      }),
    );
    expect(removed.ok).toBe(true);
    expect(runtime.removedSessions).toContain(first.member.sessionID);
    expect(permissions.at(-1)).toMatchObject({
      action: "team",
      resources: ["remove"],
      metadata: { name: "one", deleteSession: true },
    });

    const created = parse(
      await call("team_task_create", { subject: "Delete me" }),
    );
    const deleted = parse(
      await call("team_task_update", {
        id: created.task.id,
        generation: created.task.generation,
        revision: 1,
        action: "delete",
      }),
    );
    expect(deleted.ok).toBe(true);
    expect(deleted.task.status).toBe("deleted");
    expect(permissions.at(-1)).toMatchObject({
      action: "team",
      resources: ["task:delete"],
    });

    const stale = parse(
      await call("team_remove", {
        name: "two",
        generation: "stale-generation",
      }),
    );
    expect(stale.ok).toBe(false);
    expect(stale.error.code).toBe("TEAM_GENERATION_CHANGED");

    const disbanded = parse(
      await call("team_disband", {
        generation: first.team.generation,
        delete_sessions: true,
      }),
    );
    expect(disbanded.ok).toBe(true);
    expect(disbanded.deletedSessions.sort()).toEqual(["two"]);
    expect(runtime.removedSessions).toContain(second.member.sessionID);
  });

  test("bounds list descriptions while preserving full arrays and reads", async () => {
    const { call } = setup();
    const description = "x".repeat(400);
    const scopes = Array.from({ length: 12 }, (_, index) => `src/${index}`);
    const created = parse(
      await call("team_task_create", {
        subject: "Long task",
        description,
        write_scopes: scopes,
      }),
    );

    const listed = parse(await call("team_task_list", {}));
    const brief = listed.tasks.find(
      (task: { id: string }) => task.id === created.task.id,
    );
    expect(brief.description).toHaveLength(240);
    expect(brief.descriptionTruncated).toBe(true);
    // Dependency/scope arrays are returned in full so list output can be
    // fed back into edits without silently dropping entries.
    expect(brief.writeScopes).toHaveLength(12);
    expect(brief.writeScopesTruncated).toBeUndefined();
    expect(brief.blockedByTruncated).toBeUndefined();

    const read = parse(
      await call("team_task_get", { id: created.task.id }),
    );
    expect(read.task.description).toBe(description);
    expect(read.task.writeScopes).toHaveLength(12);
  });

  test("team_send retry_id resends under the same stable prompt id", async () => {
    const { runtime, call } = setup();
    const reviewer = parse(
      await call("team_spawn", { name: "reviewer", task: "Review" }),
    );
    runtime.prompts.length = 0;
    runtime.acceptThenThrowNextPrompt = true;

    const first = parse(
      await call("team_send", { to: "reviewer", message: "check this" }),
    );
    expect(first.ok).toBe(false);
    expect(first.error.code).toBe("MESSAGE_DELIVERY_FAILED");
    const firstPromptID = runtime.prompts[0]?.id;

    const retried = parse(
      await call("team_send", { retry_id: first.error.details.messageID }),
    );
    expect(retried.ok).toBe(true);
    expect(retried.retried).toBe(true);
    expect(retried.to).toBe("reviewer");
    expect(runtime.prompts).toHaveLength(2);
    expect(runtime.prompts[1]?.id).toBe(firstPromptID);
  });

  test("truncates long message text in list mode but not by ID", async () => {
    const { call } = setup();
    const reviewer = parse(
      await call("team_spawn", { name: "reviewer", task: "Review" }),
    );
    const text = "m".repeat(3_000);
    const sent = parse(
      await call(
        "team_send",
        { to: "lead", message: text },
        reviewer.member.sessionID,
      ),
    );
    const listed = parse(await call("team_message_list", {}));
    const brief = listed.messages.find(
      (message: { id: string }) => message.id === sent.messageID,
    );
    expect(brief.text).toHaveLength(2_000);
    expect(brief.textTruncated).toBe(true);

    const full = parse(
      await call("team_message_list", { id: sent.messageID }),
    );
    expect(full.messages[0].text).toBe(text);
  });

  test("truncates long descriptions in task lists but not in task reads", async () => {
    const { call } = setup();
    const description = "x".repeat(400);
    const created = parse(
      await call("team_task_create", {
        subject: "Long task",
        description,
      }),
    );

    const listed = parse(await call("team_task_list", {}));
    const brief = listed.tasks.find(
      (task: { id: string }) => task.id === created.task.id,
    );
    expect(brief.description).toHaveLength(240);
    expect(brief.description.endsWith("...")).toBe(true);
    expect(brief.descriptionTruncated).toBe(true);

    const read = parse(
      await call("team_task_get", { id: created.task.id }),
    );
    expect(read.task.description).toBe(description);
  });

  test("team_wait accepts an until predicate and reports satisfaction", async () => {
    const { call } = setup();
    const spawned = parse(
      await call("team_spawn", { name: "reviewer", task: "Review" }),
    );
    await call(
      "team_interrupt",
      { to: "reviewer", generation: spawned.team.generation },
    );

    const waited = parse(
      await call("team_wait", {
        until: "member_idle",
        member: "reviewer",
        timeout_ms: 1000,
      }),
    );
    expect(waited.ok).toBe(true);
    expect(waited.satisfied).toBe(true);
    expect(waited.timedOut).toBe(false);
    expect(waited.team.members[0].status).toBe("inactive");
  });

  test("team_wait rejects a non-number timeout_ms instead of using the default", async () => {
    const { call } = setup();
    const waited = parse(await call("team_wait", { timeout_ms: "5000" }));
    expect(waited.ok).toBe(false);
    expect(waited.error.code).toBe("INVALID_ARGUMENT");
  });

  test("disbands through the tool and interrupts active members", async () => {
    const { runtime, store, permissions, call } = setup();
    const spawned = parse(
      await call("team_spawn", { name: "reviewer", task: "Review" }),
    );

    const disbanded = parse(
      await call("team_disband", { generation: spawned.team.generation }),
    );
    expect(disbanded.ok).toBe(true);
    expect(disbanded.teamID).toBe("ses_lead");
    expect(disbanded.interrupted).toEqual(["reviewer"]);
    expect(runtime.interrupts).toEqual([spawned.member.sessionID]);
    expect(await store.get("ses_lead")).toBeUndefined();
    expect(permissions.at(-1)).toMatchObject({
      action: "team",
      resources: ["disband"],
      metadata: { deleteSessions: false },
    });
  });

  test("normalizes the agent before asserting the spawn permission", async () => {
    const { permissions, call } = setup();
    const body = parse(
      await call("team_spawn", {
        name: "spaced",
        agent: " general ",
        task: "Review",
      }),
    );
    expect(body.ok).toBe(true);
    expect(body.member.agent).toBe("general");
    expect(permissions.at(-1)).toMatchObject({
      action: "subagent",
      resources: ["general"],
    });
  });

  test("permission denial rejects send and task-create before the guard", async () => {
    const { call } = setup({}, async () => {
      throw new Error("denied by policy");
    });
    await expect(
      call("team_send", { to: "lead", message: "hi" }),
    ).rejects.toThrow("denied by policy");
    await expect(
      call("team_task_create", { subject: "Nope" }),
    ).rejects.toThrow("denied by policy");
  });

  test("team_task_update release, edit, reopen, and reassign at the tool surface", async () => {
    const { call } = setup();
    const spawned = parse(
      await call("team_spawn", { name: "reviewer", task: "Review" }),
    );
    const memberID = spawned.member.sessionID as string;
    const created = parse(
      await call("team_task_create", { subject: "Original" }),
    );
    const gen = created.task.generation as string;
    const update = async (
      input: Record<string, unknown>,
      sessionID?: string,
    ) =>
      parse(
        await call(
          "team_task_update",
          { id: "task-1", generation: gen, ...input },
          sessionID,
        ),
      );

    const claimed = await update({ revision: 1, action: "claim" }, memberID);
    expect(claimed.ok).toBe(true);
    expect(claimed.task.owner.name).toBe("reviewer");

    const edited = await update(
      { revision: 2, action: "edit", subject: "Renamed" },
      memberID,
    );
    expect(edited.ok).toBe(true);
    expect(edited.task.subject).toBe("Renamed");

    const released = await update({ revision: 3, action: "release" }, memberID);
    expect(released.ok).toBe(true);
    expect(released.task.status).toBe("pending");
    expect(released.task.owner).toBeUndefined();

    const leadClaimed = await update({ revision: 4, action: "claim" });
    expect(leadClaimed.ok).toBe(true);
    const completed = await update({ revision: 5, action: "complete" });
    expect(completed.task.status).toBe("completed");

    const reopened = await update({ revision: 6, action: "reopen" });
    expect(reopened.ok).toBe(true);
    expect(reopened.task.status).toBe("pending");

    const reassigned = await update({
      revision: 7,
      action: "reassign",
      owner: "reviewer",
    });
    expect(reassigned.ok).toBe(true);
    expect(reassigned.task.status).toBe("in_progress");
    expect(reassigned.task.owner.name).toBe("reviewer");
  });

  test("team_wait any-mode resolves on the next team event", async () => {
    const { service, call } = setup();
    const spawned = parse(
      await call("team_spawn", { name: "reviewer", task: "Review" }),
    );
    const waiting = call("team_wait", {});
    await service.handleEvent({
      type: "session.idle",
      created: 200,
      data: { sessionID: spawned.member.sessionID },
    });
    const result = parse(await waiting);
    expect(result.ok).toBe(true);
    expect(result.timedOut).toBe(false);
    expect(result.aborted).toBe(false);
    expect(result.satisfied).toBe(true);
  });

  test("reads a structured result through the tool surface", async () => {
    const { runtime, call } = setup();
    const spawned = parse(
      await call("team_spawn", {
        name: "reviewer",
        task: "Return JSON",
        result_schema: {
          type: "object",
          required: ["answer"],
          properties: { answer: { type: "number" } },
        },
      }),
    );
    runtime.lastReplies.set(
      spawned.member.sessionID,
      JSON.stringify({ answer: 42 }),
    );

    const result = parse(
      await call("team_result", { name: "reviewer" }),
    );
    expect(result.ok).toBe(true);
    expect(result.valid).toBe(true);
    expect(result.json).toEqual({ answer: 42 });

    const missing = parse(await call("team_result", { name: "nobody" }));
    expect(missing.ok).toBe(false);
    expect(missing.error.code).toBe("MEMBER_NOT_FOUND");
  });

  test("returns model-visible errors for unknown teams and tasks", async () => {
    const { call } = setup();

    const missingSession = parse(await call("team_list", {}, "ses_missing"));
    expect(missingSession.ok).toBe(true);
    expect(missingSession.team.members).toEqual([]);

    const foreignChild = parse(
      await call("team_list", {}, "ses_other_child"),
    );
    expect(foreignChild.ok).toBe(false);
    expect(foreignChild.error.code).toBe("NOT_A_TEAM_MEMBER");

    const noTeam = parse(
      await call("team_task_get", { id: "task-404" }, "ses_lead"),
    );
    expect(noTeam.ok).toBe(false);
    expect(noTeam.error.code).toBe("TEAM_NOT_FOUND");

    await call("team_task_create", { subject: "A" });
    const noTask = parse(
      await call("team_task_get", { id: "task-404" }),
    );
    expect(noTask.ok).toBe(false);
    expect(noTask.error.code).toBe("TASK_NOT_FOUND");
  });

  test("keeps read-only tools free of permission prompts", async () => {
    const { permissions, call } = setup();
    const listed = parse(await call("team_list", {}));
    expect(listed.ok).toBe(true);
    expect(permissions).toHaveLength(0);
  });
});
