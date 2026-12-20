import { describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createOpenCodeRuntime, isNotFoundError } from "../src/runtime";

type FakeContextMessage = {
  type: string;
  text?: string;
  content?: Array<{ type: string; text?: string }>;
};

function makeContext(conversation?: FakeContextMessage[]) {
  const calls = {
    agentGet: [] as unknown[],
    sessionGet: [] as unknown[],
    create: [] as unknown[],
    createOptions: [] as unknown[],
    prompt: [] as unknown[],
    promptOptions: [] as unknown[],
    context: [] as unknown[],
    contextOptions: [] as unknown[],
    interrupt: [] as unknown[],
    interruptOptions: [] as unknown[],
    remove: [] as unknown[],
    removeOptions: [] as unknown[],
    worktreeCreate: [] as unknown[],
    worktreeCreateOptions: [] as unknown[],
    worktreeRemove: [] as unknown[],
    worktreeRemoveOptions: [] as unknown[],
    vcsGet: [] as unknown[],
    vcsGetOptions: [] as unknown[],
    sessionList: [] as unknown[],
    worktreeList: [] as unknown[],
    sessionMove: [] as unknown[],
    sessionMoveOptions: [] as unknown[],
  };
  // Simulates hosts that honor `location` at session.create time (2.4.5)
  // versus hosts that ignore it when parentID is set (2.6.4).
  const behavior = { honorLocation: false };

  const ctx = {
    location: { directory: "/project", project: { id: "prj_1" } },
    vcs: {
      get: async (input: unknown, options: unknown) => {
        calls.vcsGet.push(input);
        calls.vcsGetOptions.push(options);
        const directory = (input as { location?: { directory?: string } })
          .location?.directory;
        if (directory?.includes("nobranch")) {
          return { location: {}, data: {} };
        }
        const base = directory?.split("/").pop() ?? "worktree";
        return {
          location: { directory },
          data: { branch: { current: `br/${base}` } },
        };
      },
    },
    worktree: {
      list: async (input: unknown, options: unknown) => {
        calls.worktreeList.push(input);
        void options;
        return [
          { directory: "/worktrees/agent-teams-a", type: "worktree" },
          { directory: "/project", type: "root" },
        ];
      },
      create: async (input: unknown, options: unknown) => {
        calls.worktreeCreate.push(input);
        calls.worktreeCreateOptions.push(options);
        const name = (input as { name?: string }).name;
        if (name === "broken") throw new Error("git unavailable");
        return { directory: `/worktrees/${name ?? "worktree"}` };
      },
      remove: async (input: unknown, options: unknown) => {
        calls.worktreeRemove.push(input);
        calls.worktreeRemoveOptions.push(options);
        if ((input as { directory: string }).directory === "/broken") {
          throw new Error("worktree is dirty");
        }
        if ((input as { directory: string }).directory === "/missing") {
          throw { _tag: "WorktreeNotFoundError" };
        }
        if ((input as { directory: string }).directory === "/gone") {
          throw {
            _tag: "Worktree.DirectoryUnavailableError",
            name: "Worktree.DirectoryUnavailableError",
            message: "",
          };
        }
      },
    },
    agent: {
      get: async (input: unknown) => {
        calls.agentGet.push(input);
        const agentID = (input as { agentID: string }).agentID;
        if (agentID === "missing") {
          throw { _tag: "AgentNotFoundError" };
        }
        if (agentID === "missing-plain") {
          // OpenCode 2.6.4 shape: plain Error, no tag, no status.
          throw new Error("Agent not found: missing-plain");
        }
        if (agentID === "broken") {
          throw new Error("network unavailable");
        }
        return { data: { id: "general", mode: "subagent" } };
      },
    },
    session: {
      list: async (input: unknown, options: unknown) => {
        calls.sessionList.push(input);
        void options;
        return {
          data: [
            {
              id: "ses_child",
              parentID: "ses_parent",
              title: "Team worker: task",
              time: { created: 1_700_000_000_000 },
            },
            { id: "ses_no_time", title: "plain" },
          ],
        };
      },
      get: async (input: unknown) => {
        calls.sessionGet.push(input);
        const sessionID = (input as { sessionID: string }).sessionID;
        if (sessionID === "missing") {
          throw { _tag: "SessionNotFoundError" };
        }
        if (sessionID === "broken") {
          throw { cause: { status: 503 } };
        }
        return {
          id: sessionID,
          parentID: "ses_parent",
          title: "Child session",
          agent: "general",
          location: { directory: "/project/lead" },
        };
      },
      create: async (input: unknown, options: unknown) => {
        calls.create.push(input);
        calls.createOptions.push(options);
        const location = (input as { location?: unknown }).location;
        return behavior.honorLocation && location
          ? { id: "ses_child", location }
          : { id: "ses_child" };
      },
      move: async (input: unknown, options: unknown) => {
        calls.sessionMove.push(input);
        calls.sessionMoveOptions.push(options);
        if ((input as { directory?: string }).directory === "/worktrees/unmovable") {
          throw new Error("move failed");
        }
      },
      prompt: async (input: unknown, options: unknown) => {
        calls.prompt.push(input);
        calls.promptOptions.push(options);
        return { id: "inbox_1" };
      },
      context: async (input: unknown, options: unknown) => {
        calls.context.push(input);
        calls.contextOptions.push(options);
        return (
          conversation ?? [
            { type: "assistant", content: [{ type: "text", text: "first" }] },
            {
              type: "assistant",
              content: [
                { type: "reasoning", text: "ignore" },
                { type: "text", text: "final" },
              ],
            },
          ]
        );
      },
      interrupt: async (input: unknown, options: unknown) => {
        calls.interrupt.push(input);
        calls.interruptOptions.push(options);
        return { interrupted: true };
      },
      remove: async (input: unknown, options: unknown) => {
        calls.remove.push(input);
        calls.removeOptions.push(options);
        if ((input as { sessionID: string }).sessionID === "missing") {
          throw { _tag: "SessionNotFoundError" };
        }
      },
    },
  };

  return { ctx, calls, behavior };
}

describe("OpenCode runtime adapter", () => {
  test("maps agent lookups and distinguishes missing agents from transient failures", async () => {
    const { ctx } = makeContext();
    const runtime = createOpenCodeRuntime(ctx as any);

    expect(await runtime.getAgent("general")).toEqual({
      id: "general",
      mode: "subagent",
    });
    expect(await runtime.getAgent("missing")).toBeUndefined();
    // OpenCode 2.6.4 rejects an unknown agent with a plain Error.
    expect(await runtime.getAgent("missing-plain")).toBeUndefined();
    await expect(runtime.getAgent("broken")).rejects.toThrow("network unavailable");
  });

  test("maps session lookups and distinguishes missing sessions from transient failures", async () => {
    const { ctx } = makeContext();
    const runtime = createOpenCodeRuntime(ctx as any);

    expect(await runtime.getSession("ses_1")).toEqual({
      id: "ses_1",
      parentID: "ses_parent",
      title: "Child session",
      agent: "general",
      location: { directory: "/project/lead" },
    });
    expect(await runtime.getSession("missing")).toBeUndefined();
    await expect(runtime.getSession("broken")).rejects.toThrow();
  });

  test("maps session and worktree inventories for the orphan sweep (#29)", async () => {
    const { ctx, calls } = makeContext();
    const runtime = createOpenCodeRuntime(ctx as any);

    expect(await runtime.listSessions?.()).toEqual([
      {
        id: "ses_child",
        parentID: "ses_parent",
        title: "Team worker: task",
        createdAt: 1_700_000_000_000,
      },
      { id: "ses_no_time", title: "plain" },
    ]);
    expect(calls.sessionList[0]).toEqual({ directory: "/project" });
    expect(await runtime.listWorktrees?.()).toEqual([
      { directory: "/worktrees/agent-teams-a" },
      { directory: "/project" },
    ]);
    expect(calls.worktreeList[0]).toEqual({ projectID: "prj_1" });
  });

  test("follows session.list cursor pagination for the inventory", async () => {
    const { ctx, calls } = makeContext();
    const pages = [
      {
        data: [
          {
            id: "ses_page_1",
            parentID: "ses_parent",
            title: "Team a: one",
            time: { created: 10 },
          },
        ],
        cursor: { previous: null, next: "cursor-2" },
      },
      {
        data: [{ id: "ses_page_2", title: "Team b: two" }],
        cursor: { previous: "cursor-1", next: null },
      },
    ];
    (ctx.session as { list: unknown }).list = async (input: unknown) => {
      calls.sessionList.push(input);
      const cursor = (input as { cursor?: string }).cursor;
      return cursor ? pages[1] : pages[0];
    };
    const runtime = createOpenCodeRuntime(ctx as any);

    const entries = await runtime.listSessions?.();

    expect(entries).toEqual([
      {
        id: "ses_page_1",
        parentID: "ses_parent",
        title: "Team a: one",
        createdAt: 10,
      },
      { id: "ses_page_2", title: "Team b: two" },
    ]);
    expect(calls.sessionList).toEqual([
      { directory: "/project" },
      { directory: "/project", cursor: "cursor-2" },
    ]);
  });

  test("stops session.list pagination on a repeated cursor", async () => {
    const { ctx, calls } = makeContext();
    (ctx.session as { list: unknown }).list = async (input: unknown) => {
      calls.sessionList.push(input);
      return { data: [{ id: "ses_loop" }], cursor: { next: "same-cursor" } };
    };
    const runtime = createOpenCodeRuntime(ctx as any);

    const entries = await runtime.listSessions?.();

    expect(calls.sessionList).toEqual([
      { directory: "/project" },
      { directory: "/project", cursor: "same-cursor" },
    ]);
    expect(entries?.length).toBe(2);
  });

  test("reports worktree creation time from the filesystem for the sweep grace bound (#29)", async () => {
    const { ctx } = makeContext();
    const dir = await mkdtemp(join(tmpdir(), "agent-teams-wt-"));
    try {
      (ctx.worktree as { list: unknown }).list = async () => [
        { directory: dir, type: "worktree" },
      ];
      const runtime = createOpenCodeRuntime(ctx as any);
      const entries = await runtime.listWorktrees?.();
      expect(entries).toHaveLength(1);
      expect(entries![0]!.directory).toBe(dir);
      expect(entries![0]!.createdAt).toBeGreaterThan(0);
      expect(Math.abs(Date.now() - entries![0]!.createdAt!)).toBeLessThan(60_000);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("recognizes tagged, nested, and HTTP not-found errors", async () => {
    expect(isNotFoundError({ _tag: "SessionNotFoundError" })).toBe(true);
    expect(isNotFoundError({ cause: { status: 404 } })).toBe(true);
    expect(isNotFoundError({ cause: { response: { status: 404 } } })).toBe(true);
    expect(isNotFoundError({ status: 404 })).toBe(true);
    expect(isNotFoundError({ response: { status: 404 } })).toBe(true);
    expect(isNotFoundError(new Error("network"))).toBe(false);
    expect(isNotFoundError({ cause: { status: 503 } })).toBe(false);
    expect(isNotFoundError(null)).toBe(false);
  });

  test("forwards child creation fields", async () => {
    const { ctx, calls } = makeContext();
    const runtime = createOpenCodeRuntime(ctx as any);
    const model = { providerID: "anthropic", id: "claude", variant: "fast" };
    const controller = new AbortController();

    const created = await runtime.createChild({
      parentID: "ses_parent",
      agent: "general",
      title: "Child title",
      model,
      location: { directory: "/worktrees/reviewer" },
      signal: controller.signal,
    });

    expect(created).toEqual({ sessionID: "ses_child" });
    expect(calls.create[0]).toMatchObject({
      parentID: "ses_parent",
      agent: "general",
      title: "Child title",
      model,
      location: { directory: "/worktrees/reviewer" },
    });
    expect(calls.createOptions[0]).toMatchObject({ signal: controller.signal });
    // The fake create ignored location (2.6.4 behavior), so the child is moved.
    expect(calls.sessionMove).toEqual([
      { sessionID: "ses_child", directory: "/worktrees/reviewer" },
    ]);
    expect(calls.sessionMoveOptions[0]).toMatchObject({
      signal: controller.signal,
    });
  });

  test("does not move a child when create already honored the requested location", async () => {
    const { ctx, calls, behavior } = makeContext();
    behavior.honorLocation = true;
    const runtime = createOpenCodeRuntime(ctx as any);

    await runtime.createChild({
      parentID: "ses_parent",
      agent: "general",
      title: "Child title",
      location: { directory: "/worktrees/reviewer" },
    });

    expect(calls.sessionMove).toEqual([]);
  });

  test("propagates a failed move, removes the created child, and does not report isolation", async () => {
    const { ctx, calls } = makeContext();
    const runtime = createOpenCodeRuntime(ctx as any);

    await expect(
      runtime.createChild({
        parentID: "ses_parent",
        agent: "general",
        title: "Child title",
        location: { directory: "/worktrees/unmovable" },
      }),
    ).rejects.toThrow("move failed");
    expect(calls.sessionMove).toEqual([
      { sessionID: "ses_child", directory: "/worktrees/unmovable" },
    ]);
    // The child was created before the move failed: it must be removed
    // best-effort so a failed worktree spawn leaves no orphaned session.
    expect(calls.remove).toEqual([{ sessionID: "ses_child" }]);
  });

  test("moves a child whose created location differs from the requested one, but not for equivalent paths", async () => {
    const { ctx, calls } = makeContext();
    let returned = "/project";
    (ctx.session as { create: unknown }).create = async (
      input: unknown,
      options: unknown,
    ) => {
      calls.create.push(input);
      calls.createOptions.push(options);
      return { id: "ses_child", location: { directory: returned } };
    };
    const runtime = createOpenCodeRuntime(ctx as any);

    await runtime.createChild({
      parentID: "ses_parent",
      agent: "general",
      title: "Child title",
      location: { directory: "/worktrees/reviewer" },
    });
    expect(calls.sessionMove).toEqual([
      { sessionID: "ses_child", directory: "/worktrees/reviewer" },
    ]);

    calls.sessionMove.length = 0;
    returned = "/worktrees/reviewer";
    await runtime.createChild({
      parentID: "ses_parent",
      agent: "general",
      title: "Child title",
      location: { directory: "/worktrees/reviewer/" },
    });
    expect(calls.sessionMove).toEqual([]);
  });

  test("creates and removes worktrees through the project worktree API", async () => {
    const { ctx, calls } = makeContext();
    const runtime = createOpenCodeRuntime(ctx as any);
    const controller = new AbortController();

    const created = await runtime.createWorktree("agent-teams-reviewer", controller.signal);
    expect(created).toEqual({
      directory: "/worktrees/agent-teams-reviewer",
      branch: "br/agent-teams-reviewer",
    });
    expect(calls.vcsGet[0]).toEqual({
      location: { directory: "/worktrees/agent-teams-reviewer" },
    });
    expect(calls.worktreeCreate[0]).toEqual({
      projectID: "prj_1",
      name: "agent-teams-reviewer",
    });
    expect(calls.worktreeCreateOptions[0]).toMatchObject({
      signal: controller.signal,
    });

    await runtime.removeWorktree(created.directory, controller.signal);
    expect(calls.worktreeRemove[0]).toEqual({
      projectID: "prj_1",
      directory: "/worktrees/agent-teams-reviewer",
      force: false,
    });
    expect(calls.worktreeRemoveOptions[0]).toMatchObject({
      signal: controller.signal,
    });
  });

  test("wraps worktree failures and honors abort", async () => {
    const { ctx } = makeContext();
    const runtime = createOpenCodeRuntime(ctx as any);

    await expect(runtime.createWorktree("broken")).rejects.toMatchObject({
      code: "WORKTREE_CREATE_FAILED",
    });
    await expect(runtime.removeWorktree("/broken")).rejects.toMatchObject({
      code: "WORKTREE_REMOVE_FAILED",
    });
    // Already-removed is success (#37): cleanup retries must be idempotent,
    // mirroring session removal.
    await runtime.removeWorktree("/missing");
    // OpenCode 2.6.4 reports an already-gone directory as
    // Worktree.DirectoryUnavailableError, which must also count as success.
    await runtime.removeWorktree("/gone");

    const controller = new AbortController();
    controller.abort();
    await expect(
      runtime.createWorktree("any", controller.signal),
    ).rejects.toMatchObject({ code: "ABORTED" });
    await expect(
      runtime.removeWorktree("/any", controller.signal),
    ).rejects.toMatchObject({ code: "ABORTED" });
  });

  test("forwards prompt delivery, id, metadata, and resume", async () => {
    const { ctx, calls } = makeContext();
    const runtime = createOpenCodeRuntime(ctx as any);

    const accepted = await runtime.prompt({
      sessionID: "ses_child",
      id: "msg_team_ses_lead_gen-1_msg-1",
      text: "hello",
      delivery: "queue",
      metadata: { teamID: "ses_lead" },
    });

    expect(accepted).toEqual({ messageID: "inbox_1" });
    expect(calls.prompt[0]).toMatchObject({
      sessionID: "ses_child",
      id: "msg_team_ses_lead_gen-1_msg-1",
      text: "hello",
      delivery: "queue",
      metadata: { teamID: "ses_lead" },
    });
    expect(calls.promptOptions[0]).toBeUndefined();
  });

  test("reads the last assistant text from session context", async () => {
    const { ctx, calls } = makeContext();
    const runtime = createOpenCodeRuntime(ctx as any);

    const text = await runtime.getLastAssistantText("ses_child");
    expect(text).toBe("final");
    expect(calls.context[0]).toMatchObject({ sessionID: "ses_child" });
  });

  test("formats recent user and assistant text and ignores non-text parts", async () => {
    const { ctx, calls } = makeContext([
      { type: "user", text: "Add OAuth login" },
      {
        type: "assistant",
        content: [
          { type: "reasoning", text: "hidden reasoning" },
          { type: "text", text: "Use PKCE." },
        ],
      },
      { type: "tool", text: "ignored tool output" },
    ]);
    const runtime = createOpenCodeRuntime(ctx as any);
    const controller = new AbortController();

    const text = await runtime.getConversationText(
      "ses_child",
      1_000,
      controller.signal,
    );

    expect(text).toBe("user: Add OAuth login\n\nassistant: Use PKCE.");
    expect(calls.context[0]).toMatchObject({ sessionID: "ses_child" });
    expect(calls.contextOptions[0]).toMatchObject({
      signal: controller.signal,
    });
  });

  test("keeps the newest conversation text within the character budget", async () => {
    const oldest = "oldest message body here";
    const middle = "middle message body here";
    const newest = "newest message body here";
    const { ctx } = makeContext([
      { type: "user", text: oldest },
      { type: "assistant", content: [{ type: "text", text: middle }] },
      { type: "user", text: newest },
    ]);
    const runtime = createOpenCodeRuntime(ctx as any);

    const text = await runtime.getConversationText("ses_child", 80);

    expect(text).toContain("truncated");
    expect(text).toContain(newest);
    expect(text).not.toContain(middle);
    expect(text).not.toContain(oldest);
    expect(text!.length).toBeLessThanOrEqual(80);
  });

  test("keeps the end of an oversized newest message", async () => {
    const newest = `user: ${"a".repeat(300)}CONCLUSION`;
    const { ctx } = makeContext([{ type: "user", text: newest }]);
    const runtime = createOpenCodeRuntime(ctx as any);

    const text = await runtime.getConversationText("ses_child", 120);

    expect(text).toContain("truncated");
    expect(text).toContain("CONCLUSION");
    expect(text).not.toContain("a".repeat(200));
    expect(text!.length).toBeLessThanOrEqual(120);
  });

  test("returns undefined when the conversation has no text", async () => {
    const { ctx } = makeContext([
      { type: "user", text: "   " },
      { type: "assistant", content: [{ type: "reasoning", text: "only" }] },
    ]);
    const runtime = createOpenCodeRuntime(ctx as any);
    expect(await runtime.getConversationText("ses_child", 1_000)).toBeUndefined();
  });

  test("interrupts and removes sessions with the signal", async () => {
    const { ctx, calls } = makeContext();
    const runtime = createOpenCodeRuntime(ctx as any);
    const controller = new AbortController();

    await runtime.interrupt("ses_child", controller.signal);
    await runtime.removeSession("ses_child", controller.signal);
    // Already-gone sessions are success for idempotent cleanup retries.
    await expect(runtime.removeSession("missing")).resolves.toBeUndefined();
    expect(calls.interrupt[0]).toMatchObject({ sessionID: "ses_child" });
    expect(calls.interruptOptions[0]).toMatchObject({ signal: controller.signal });
    expect(calls.remove[0]).toMatchObject({ sessionID: "ses_child" });
    expect(calls.removeOptions[0]).toMatchObject({ signal: controller.signal });
  });
});
