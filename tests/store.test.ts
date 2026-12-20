import { describe, expect, test } from "bun:test";
import {
  MemoryTeamStore,
  PluginStorageTeamStore,
  createTeamRecord,
  normalizeTeam,
  type StorageLike,
} from "../src/store";
import { readConfig } from "../src/config";

class FakeStorage implements StorageLike {
  readonly values = new Map<string, unknown>();

  async get(key: string): Promise<unknown> {
    return this.values.get(key);
  }

  async set(key: string, value: any): Promise<void> {
    this.values.set(key, value);
  }

  async remove(key: string): Promise<void> {
    this.values.delete(key);
  }

  async scan(options: { prefix: string; after?: string; limit?: number }) {
    const entries = [...this.values.entries()]
      .filter(([key]) => key.startsWith(options.prefix))
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([key, value]) => ({ key, value }));
    return { entries };
  }
}

describe("team store", () => {
  test("persists and lists teams through the plugin storage adapter", async () => {
    const storage = new FakeStorage();
    const store = new PluginStorageTeamStore(storage);
    const team = createTeamRecord("ses_lead", "My team", 10);
    await store.put(team);

    const loaded = await store.get("ses_lead");
    expect(loaded?.title).toBe("My team");
    expect(loaded?.schemaVersion).toBe(1);

    const listed = await store.list();
    expect(listed).toHaveLength(1);
    expect(listed[0]?.id).toBe("ses_lead");

    await store.remove("ses_lead");
    expect(await store.get("ses_lead")).toBeUndefined();
  });

  test("retained artifacts roundtrip through plugin storage without polluting the team list (#47)", async () => {
    const storage = new FakeStorage();
    const store = new PluginStorageTeamStore(storage);
    await store.put(createTeamRecord("ses_lead", "My team", 10));
    await store.putRetainedArtifacts([
      {
        kind: "session",
        key: "ses_child_1",
        leadSessionID: "ses_lead",
        name: "worker",
        retainedAt: 42,
      },
      {
        kind: "worktree",
        key: "/tmp/wt/agent-teams-worker:gen-1",
        leadSessionID: "ses_lead",
        name: "worker",
        retainedAt: 43,
      },
    ]);

    // Keys live outside the team/ prefix, URI-encoded.
    expect(
      [...storage.values.keys()].some((key) =>
        key.startsWith("artifact/session/ses_child_1"),
      ),
    ).toBe(true);
    expect(
      [...storage.values.keys()].some((key) =>
        key.startsWith("artifact/worktree/%2Ftmp%2Fwt%2Fagent-teams-worker%3Agen-1"),
      ),
    ).toBe(true);
    expect((await store.list()).map((team) => team.id)).toEqual(["ses_lead"]);

    const listed = await store.listRetainedArtifacts();
    expect(listed).toEqual([
      {
        kind: "session",
        key: "ses_child_1",
        leadSessionID: "ses_lead",
        name: "worker",
        retainedAt: 42,
      },
      {
        kind: "worktree",
        key: "/tmp/wt/agent-teams-worker:gen-1",
        leadSessionID: "ses_lead",
        name: "worker",
        retainedAt: 43,
      },
    ]);

    // Removal identity is kind+key only.
    await store.removeRetainedArtifacts([
      { kind: "session", key: "ses_child_1", leadSessionID: "ignored", retainedAt: 0 },
    ]);
    expect((await store.listRetainedArtifacts()).map((a) => a.key)).toEqual([
      "/tmp/wt/agent-teams-worker:gen-1",
    ]);
    expect((await store.list()).map((team) => team.id)).toEqual(["ses_lead"]);
  });

  test("retained artifacts roundtrip through the memory store and clone on read (#47)", async () => {
    const store = new MemoryTeamStore();
    await store.putRetainedArtifacts([
      {
        kind: "worktree",
        key: "/tmp/wt/agent-teams-a-1",
        leadSessionID: "ses_lead",
        retainedAt: 7,
      },
    ]);
    const listed = await store.listRetainedArtifacts();
    expect(listed).toHaveLength(1);
    listed[0]!.key = "/mutated";
    expect((await store.listRetainedArtifacts())[0]?.key).toBe(
      "/tmp/wt/agent-teams-a-1",
    );
    await store.removeRetainedArtifacts([
      { kind: "worktree", key: "/tmp/wt/agent-teams-a-1", leadSessionID: "", retainedAt: 0 },
    ]);
    expect(await store.listRetainedArtifacts()).toEqual([]);
    expect(await store.list()).toEqual([]);
  });

  test("memory store clones values so callers cannot mutate persisted state", async () => {
    const store = new MemoryTeamStore();
    const team = createTeamRecord("ses_lead", "My team", 10);
    await store.put(team);
    team.title = "mutated";
    const loaded = await store.get("ses_lead");
    expect(loaded?.title).toBe("My team");
  });

  test("normalizes older or partial records", () => {
    const normalized = normalizeTeam({
      id: "ses_lead",
      leadSessionID: "ses_lead",
    });
    expect(normalized?.members).toEqual([]);
    expect(normalized?.tasks).toEqual([]);
    expect(normalized?.nextTaskNumber).toBe(1);
    expect(normalizeTeam(null)).toBeUndefined();
  });

  test("preserves task claimedAt through normalizeTeam and PluginStorageTeamStore reads", async () => {
    const team = createTeamRecord("ses_lead", "My team", 10);
    team.tasks.push({
      id: "task-1",
      generation: team.generation,
      revision: 2,
      subject: "In progress",
      description: "",
      status: "in_progress",
      owner: { sessionID: "ses_child", name: "worker" },
      blockedBy: [],
      writeScopes: [],
      createdAt: 10,
      updatedAt: 20,
      claimedAt: 20,
    });

    const normalized = normalizeTeam(JSON.parse(JSON.stringify(team)));
    expect(normalized?.tasks[0]?.claimedAt).toBe(20);

    // Invalid claimedAt values are dropped like other optional timestamps.
    const bogus = normalizeTeam({
      ...JSON.parse(JSON.stringify(team)),
      tasks: [{ ...team.tasks[0], claimedAt: -5 }],
    });
    expect(bogus?.tasks[0]?.claimedAt).toBeUndefined();

    // Production storage normalizes on every read: claimedAt must survive.
    const storage = new FakeStorage();
    const store = new PluginStorageTeamStore(storage);
    await store.put(team);
    const loaded = await store.get("ses_lead");
    expect(loaded?.tasks[0]?.claimedAt).toBe(20);
  });

  test("preserves retiredUsage through normalizeTeam and PluginStorageTeamStore reads", async () => {
    const team = createTeamRecord("ses_lead", "My team", 10);
    team.retiredUsage = { cost: 0.5, tokens: 200 };

    const normalized = normalizeTeam(JSON.parse(JSON.stringify(team)));
    expect(normalized?.retiredUsage).toEqual({ cost: 0.5, tokens: 200 });

    const storage = new FakeStorage();
    const store = new PluginStorageTeamStore(storage);
    await store.put(team);
    expect((await store.get("ses_lead"))?.retiredUsage).toEqual({
      cost: 0.5,
      tokens: 200,
    });

    const base = JSON.parse(JSON.stringify(team));
    for (const bad of [
      { cost: -1, tokens: 5 },
      { cost: 0.5, tokens: -1 },
      { cost: 0.5 },
      "nope",
      { cost: 0, tokens: 0 },
    ]) {
      expect(
        normalizeTeam({ ...base, retiredUsage: bad })?.retiredUsage,
      ).toBeUndefined();
    }
  });

  test("normalizes nested records, drops invalid entries, and recovers counters", () => {
    const normalized = normalizeTeam({
      id: "ses_lead",
      leadSessionID: "ses_lead",
      members: [
        {
          name: "reviewer",
          sessionID: "ses_reviewer",
          agent: "general",
          status: "bogus",
          worktree: "/worktrees/reviewer",
          seededContext: true,
          contextSeedChars: 1234,
        },
        { name: "incomplete" },
      ],
      tasks: [
        {
          id: "task-5",
          subject: "A task",
          status: "bogus",
          revision: 0,
          blockedBy: ["task-1", 4],
          writeScopes: ["src/auth", null],
        },
        { id: "broken" },
      ],
      messages: [
        {
          id: "msg-7",
          from: { sessionID: "ses_a", name: "a" },
          to: { sessionID: "ses_b", name: "b" },
          text: "hello",
          status: "bogus",
        },
        { id: "broken" },
      ],
      nextTaskNumber: 2,
      nextMessageNumber: 2,
    });

    expect(normalized?.members).toHaveLength(1);
    expect(normalized?.members[0]?.status).toBe("inactive");
    expect(normalized?.members[0]?.worktree).toBe("/worktrees/reviewer");
    expect(normalized?.members[0]?.seededContext).toBe(true);
    expect(normalized?.members[0]?.contextSeedChars).toBe(1234);
    expect(normalized?.tasks).toHaveLength(1);
    expect(normalized?.tasks[0]?.status).toBe("pending");
    expect(normalized?.tasks[0]?.revision).toBe(1);
    expect(normalized?.tasks[0]?.blockedBy).toEqual(["task-1"]);
    expect(normalized?.tasks[0]?.writeScopes).toEqual(["src/auth"]);
    expect(normalized?.messages).toHaveLength(1);
    expect(normalized?.messages[0]?.status).toBe("failed");
    expect(normalized?.nextTaskNumber).toBe(6);
    expect(normalized?.nextMessageNumber).toBe(8);
  });

  test("normalizes stored completion results and drops malformed envelopes", () => {
    const memberWith = (storedResult: unknown) => ({
      id: "ses_lead",
      leadSessionID: "ses_lead",
      members: [
        {
          name: "reviewer",
          sessionID: "ses_reviewer",
          agent: "general",
          storedResult,
        },
      ],
    });

    // Any JSON value survives, including null/0/false (envelope distinguishes
    // an explicit payload from an absent one).
    for (const value of [{ summary: "done" }, ["a"], "text", 0, false, null]) {
      const normalized = normalizeTeam(
        memberWith({ value, taskID: "task-1", completedAt: 42 }),
      );
      expect(normalized?.members[0]?.storedResult).toEqual({
        value,
        taskID: "task-1",
        completedAt: 42,
      });
    }

    // Malformed envelopes drop whole; the member itself is kept.
    for (const bad of [
      { taskID: "task-1", completedAt: 42 },
      { value: { summary: "done" }, completedAt: 42 },
      { value: { summary: "done" }, taskID: "task-1" },
      { value: undefined, taskID: "task-1", completedAt: 42 },
      "not-an-object",
    ]) {
      const normalized = normalizeTeam(memberWith(bad));
      expect(normalized?.members).toHaveLength(1);
      expect(normalized?.members[0]?.storedResult).toBeUndefined();
    }
  });

  test("rejects a future schema version and dedupes legacy records", () => {
    expect(
      normalizeTeam({
        schemaVersion: 2,
        id: "ses_lead",
        leadSessionID: "ses_lead",
      }),
    ).toBeUndefined();

    const normalized = normalizeTeam({
      id: "ses_lead",
      leadSessionID: "ses_lead",
      members: [
        { name: "reviewer", sessionID: "ses_a", agent: "general" },
        { name: "reviewer", sessionID: "ses_b", agent: "general" },
      ],
      tasks: [
        {
          id: "task-1",
          subject: "A",
          blockedBy: [" task-2 ", "task-2"],
        },
        { id: "task-1", subject: "duplicate" },
      ],
      messages: [
        {
          id: "msg-1",
          from: { sessionID: "ses_a", name: "a" },
          to: { sessionID: "ses_b", name: "b" },
          text: "one",
        },
        {
          id: "msg-1",
          from: { sessionID: "ses_a", name: "a" },
          to: { sessionID: "ses_b", name: "b" },
          text: "duplicate",
        },
      ],
    });

    expect(normalized?.members).toHaveLength(1);
    expect(normalized?.members[0]?.sessionID).toBe("ses_a");
    expect(normalized?.tasks).toHaveLength(1);
    expect(normalized?.tasks[0]?.blockedBy).toEqual(["task-2"]);
    expect(normalized?.messages).toHaveLength(1);
    expect(normalized?.messages[0]?.text).toBe("one");
  });

  test("reports unsupported or unreadable records instead of treating them as absent", async () => {
    const storage = new FakeStorage();
    const store = new PluginStorageTeamStore(storage);
    storage.values.set("team/ses_lead", {
      schemaVersion: 2,
      id: "ses_lead",
      leadSessionID: "ses_lead",
    });

    await expect(store.get("ses_lead")).rejects.toMatchObject({
      code: "TEAM_SCHEMA_UNSUPPORTED",
    });
    expect(storage.values.get("team/ses_lead")).toBeDefined();

    storage.values.set("team/ses_string", {
      schemaVersion: "2",
      id: "ses_string",
      leadSessionID: "ses_string",
    });
    await expect(store.get("ses_string")).rejects.toMatchObject({
      code: "TEAM_SCHEMA_UNSUPPORTED",
    });

    storage.values.set("team/ses_bad", { id: "other" });
    await expect(store.get("ses_bad")).rejects.toMatchObject({
      code: "TEAM_RECORD_UNREADABLE",
    });
  });

  test("rejects a storage scan that repeats its cursor", async () => {
    const storage: StorageLike = {
      get: async () => undefined,
      set: async () => {},
      remove: async () => {},
      scan: async () => ({ entries: [], next: "same-cursor" }),
    };
    const store = new PluginStorageTeamStore(storage);
    await expect(store.list()).rejects.toThrow("repeated cursor");
  });
});

describe("config", () => {
  test("applies defaults and clamps unsafe values", () => {
    const defaults = readConfig(undefined);
    expect(defaults.maxMembers).toBe(8);
    expect(defaults.maxTasks).toBe(256);
    expect(defaults.defaultDelivery).toBe("queue");

    const clamped = readConfig({
      maxMembers: 999,
      maxTasks: -4,
      maxMessageBytes: 1,
      waitTimeoutMs: 1,
      defaultDelivery: "invalid",
    });
    expect(clamped.maxMembers).toBe(32);
    expect(clamped.maxTasks).toBe(1);
    expect(clamped.maxMessageBytes).toBe(1024);
    expect(clamped.waitTimeoutMs).toBe(1000);
    expect(clamped.defaultDelivery).toBe("queue");
  });
});
