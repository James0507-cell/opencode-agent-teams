import { describe, expect, test } from "bun:test";
import plugin from "../src/index";
import type { ToolDefinition } from "../src/tools";

class FakeStorage {
  readonly values = new Map<string, unknown>();
  async get(key: string): Promise<unknown> {
    return this.values.get(key);
  }
  async set(key: string, value: unknown): Promise<void> {
    this.values.set(key, value);
  }
  async remove(key: string): Promise<void> {
    this.values.delete(key);
  }
  async scan(options: { prefix: string }) {
    return {
      entries: [...this.values.entries()]
        .filter(([key]) => key.startsWith(options.prefix))
        .map(([key, value]) => ({ key, value })),
    };
  }
}

function createFakeContext() {
  const storage = new FakeStorage();
  const tools: ToolDefinition[] = [];
  const ctx = {
    options: {},
    app: { version: "2.4.5" },
    location: { directory: "/tmp/team-test" },
    storage,
    permission: { assert: async () => {} },
    event: { subscribe: async function* () {} },
    tool: {
      transform: async (callback: (editor: { add: (tool: ToolDefinition) => void }) => void) => {
        callback({ add: (tool) => tools.push(tool) });
      },
    },
    agent: {
      get: async () => ({
        data: { id: "general", mode: "subagent" },
      }),
    },
    session: {
      get: async () => ({ id: "ses_lead", title: "Lead session" }),
      create: async () => ({ id: "ses_child_1" }),
      prompt: async () => ({ id: "inbox_1" }),
      wait: async () => {},
      interrupt: async () => {},
    },
  };
  return { ctx, storage, tools };
}

describe("plugin registration", () => {
  test("has a stable plugin id", () => {
    expect(plugin.id).toBe("opencode-agent-teams");
    expect(typeof plugin.setup).toBe("function");
  });

  test("registers the team tool surface and serves team_list", async () => {
    const { ctx, tools } = createFakeContext();
    const cleanup = await plugin.setup(ctx as any);
    expect(tools.map((tool) => tool.name)).toEqual([
      "team_spawn",
      "team_list",
      "team_send",
      "team_wait",
      "team_interrupt",
      "team_task_create",
      "team_task_list",
      "team_task_get",
      "team_task_update",
    ]);

    const list = tools.find((tool) => tool.name === "team_list");
    expect(list).toBeDefined();
    const result = await list!.execute(
      {},
      {
        sessionID: "ses_lead",
        agent: "build",
        messageID: "msg_1",
        id: "call_1",
        signal: new AbortController().signal,
      },
    );
    const parsed = JSON.parse(result.content);
    expect(parsed.ok).toBe(true);
    expect(parsed.team.teamID).toBe("ses_lead");
    expect(parsed.team.members).toEqual([]);

    if (typeof cleanup === "function") await cleanup();
  });
});
