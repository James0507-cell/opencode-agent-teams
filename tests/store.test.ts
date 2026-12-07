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
