import { describe, expect, spyOn, test } from "bun:test";
import plugin from "../src/index";
import type { ToolDefinition } from "../src/tools";

class FakeStorage {
  readonly values = new Map<string, unknown>();
  failScan = false;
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
    if (this.failScan) throw new Error("storage temporarily unavailable");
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
  const rpcRegistrations: Array<{
    definition: any;
    handlers: any;
    disposed: boolean;
  }> = [];
  const skillRegistrations: Array<{
    skills: Map<string, any>;
    disposed: boolean;
  }> = [];
  const sessionMoves: unknown[] = [];
  const ctx = {
    options: {},
    app: { version: "2.4.5" },
    location: {
      directory: "/tmp/team-test",
      project: { id: "prj_team_test" },
    },
    storage,
    permission: { assert: async () => {} },
    worktree: {
      create: async (input: { name?: string }) => ({
        directory: `/tmp/team-worktrees/${input.name ?? "worktree"}`,
      }),
      remove: async () => {},
    },
    event: {
      subscribe: async function* (options?: { signal?: AbortSignal }) {
        await new Promise<void>((resolve) => {
          if (options?.signal?.aborted) {
            resolve();
            return;
          }
          options?.signal?.addEventListener("abort", () => resolve(), {
            once: true,
          });
        });
      },
    },
    tool: {
      transform: async (callback: (editor: { add: (tool: ToolDefinition) => void }) => void) => {
        callback({ add: (tool) => tools.push(tool) });
      },
    },
    rpc: {
      register: async (definition: any, handlers: any) => {
        const entry = { definition, handlers, disposed: false };
        rpcRegistrations.push(entry);
        return {
          dispose: async () => {
            entry.disposed = true;
          },
          events: { emit: async () => {} },
        };
      },
    },
    skill: {
      transform: async (callback: (editor: any) => void) => {
        const skills = new Map<string, any>();
        callback({
          get: (id: string) => skills.get(id),
          add: (skill: any) => skills.set(skill.id, skill),
        });
        const entry = { skills, disposed: false };
        skillRegistrations.push(entry);
        return {
          dispose: async () => {
            entry.disposed = true;
          },
        };
      },
    },
    agent: {
      get: async () => ({
        data: { id: "general", mode: "subagent" },
      }),
    },
    session: {
      get: async () => ({ id: "ses_lead", title: "Lead session" }),
      // OpenCode 2.6.4 shape: create ignores `location` with parentID, so
      // the adapter must move the child into the worktree explicitly.
      create: async () => ({ id: "ses_child_1" }),
      move: async (input: unknown) => {
        sessionMoves.push(input);
      },
      prompt: async () => ({ id: "inbox_1" }),
      wait: async () => {},
      interrupt: async () => {},
    },
  };
  return { ctx, storage, tools, rpcRegistrations, skillRegistrations, sessionMoves };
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

  test("spawns a teammate in a worktree through the plugin adapter", async () => {
    const { ctx, tools, sessionMoves } = createFakeContext();
    const cleanup = await plugin.setup(ctx as any);
    const spawn = tools.find((tool) => tool.name === "team_spawn");
    expect(spawn).toBeDefined();

    const result = await spawn!.execute(
      { name: "reviewer", task: "Review", worktree: true },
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
    expect(
      (parsed.member.worktree as string).startsWith(
        "/tmp/team-worktrees/agent-teams-reviewer-",
      ),
    ).toBe(true);
    expect(parsed.team.members).toBeUndefined();
    expect(parsed.team.generation).toBeDefined();
    // The child is moved into the worktree when create ignored location.
    expect(sessionMoves).toEqual([
      { sessionID: "ses_child_1", directory: parsed.member.worktree },
    ]);
    const list = tools.find((tool) => tool.name === "team_list");
    const listed = JSON.parse(
      (
        await list!.execute(
          {},
          {
            sessionID: "ses_lead",
            agent: "build",
            messageID: "msg_2",
            id: "call_2",
            signal: new AbortController().signal,
          },
        )
      ).content,
    );
    expect(listed.team.members[0].worktree).toBe(parsed.member.worktree);

    if (typeof cleanup === "function") await cleanup();
  });

  test("registers the lead usage skill and disposes it on cleanup", async () => {
    const { ctx, skillRegistrations } = createFakeContext();
    const cleanup = await plugin.setup(ctx as any);

    expect(skillRegistrations).toHaveLength(1);
    const skill = skillRegistrations[0]!.skills.get("agent-teams");
    expect(skill).toBeDefined();
    expect(skill.name).toBe("Agent Teams");
    expect(skill.description).toContain("named teammates");
    expect(skill.path).toBe("/builtin/agent-teams/SKILL.md");
    expect(skill.content).toContain("team_wait");
    expect(skill.content).toContain("AGENT_MISSING_TEAM_TOOLS");
    expect(skill.content).toContain("all_tasks_completed");
    expect(skill.content).toContain("context boundary");
    expect(skill.content).toContain("## Verification");

    if (typeof cleanup === "function") await cleanup();
    expect(skillRegistrations[0]!.disposed).toBe(true);
  });

  test("registers no tools when the plugin is disabled", async () => {
    const { ctx, tools } = createFakeContext();
    ctx.options = { enabled: false };
    const cleanup = await plugin.setup(ctx as any);
    expect(tools).toHaveLength(0);
    if (typeof cleanup === "function") await cleanup();
  });

  test("registers the team state and control RPC and disposes it on cleanup", async () => {
    const { ctx, rpcRegistrations } = createFakeContext();
    const cleanup = await plugin.setup(ctx as any);

    expect(rpcRegistrations).toHaveLength(1);
    expect(rpcRegistrations[0]!.definition.id).toBe("opencode.agent-teams");
    expect(Object.keys(rpcRegistrations[0]!.definition.methods)).toEqual([
      "state",
      "interrupt",
      "remove",
      "disband",
      "send",
    ]);

    const missing = await rpcRegistrations[0]!.handlers.state({
      teamID: "ses_absent",
    });
    expect(missing).toEqual({ found: false });

    if (typeof cleanup === "function") await cleanup();
    expect(rpcRegistrations[0]!.disposed).toBe(true);
  });

  test("still registers tools when hydration cannot read storage", async () => {
    const { ctx, storage, tools } = createFakeContext();
    storage.failScan = true;
    const errorSpy = spyOn(console, "error").mockImplementation(() => {});

    let cleanup: (() => void) | undefined;
    try {
      const result = await plugin.setup(ctx as any);
      cleanup = typeof result === "function" ? result : undefined;
    } finally {
      errorSpy.mockRestore();
    }

    expect(tools).toHaveLength(13);
    if (cleanup) await cleanup();
  });

  test("still registers tools when RPC registration throws (#37)", async () => {
    const { ctx, tools } = createFakeContext();
    ctx.rpc.register = async () => {
      throw new Error("rpc domain unavailable");
    };
    const errorSpy = spyOn(console, "error").mockImplementation(() => {});

    let cleanup: (() => void) | undefined;
    try {
      const result = await plugin.setup(ctx as any);
      cleanup = typeof result === "function" ? result : undefined;
    } finally {
      errorSpy.mockRestore();
    }

    expect(tools).toHaveLength(13);
    if (cleanup) await cleanup();
  });
});
