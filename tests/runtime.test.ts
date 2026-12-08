import { describe, expect, test } from "bun:test";
import { createOpenCodeRuntime, isNotFoundError } from "../src/runtime";

function makeContext() {
  const calls = {
    agentGet: [] as unknown[],
    sessionGet: [] as unknown[],
    create: [] as unknown[],
    prompt: [] as unknown[],
    interrupt: [] as unknown[],
  };

  const ctx = {
    agent: {
      get: async (input: unknown) => {
        calls.agentGet.push(input);
        const agentID = (input as { agentID: string }).agentID;
        if (agentID === "missing") {
          throw { _tag: "AgentNotFoundError" };
        }
        if (agentID === "broken") {
          throw new Error("network unavailable");
        }
        return { data: { id: "general", mode: "subagent" } };
      },
    },
    session: {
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
        };
      },
      create: async (input: unknown) => {
        calls.create.push(input);
        return { id: "ses_child" };
      },
      prompt: async (input: unknown) => {
        calls.prompt.push(input);
        return { id: "inbox_1" };
      },
      interrupt: async (input: unknown) => {
        calls.interrupt.push(input);
      },
    },
  };

  return { ctx, calls };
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
    });
    expect(await runtime.getSession("missing")).toBeUndefined();
    await expect(runtime.getSession("broken")).rejects.toThrow();
  });

  test("recognizes tagged, nested, and HTTP not-found errors", async () => {
    expect(isNotFoundError({ _tag: "SessionNotFoundError" })).toBe(true);
    expect(isNotFoundError({ cause: { status: 404 } })).toBe(true);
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

    const created = await runtime.createChild({
      parentID: "ses_parent",
      agent: "general",
      title: "Child title",
      metadata: { teamRole: "teammate" },
      model,
    });

    expect(created).toEqual({ sessionID: "ses_child" });
    expect(calls.create[0]).toMatchObject({
      parentID: "ses_parent",
      agent: "general",
      title: "Child title",
      model,
      metadata: { teamRole: "teammate" },
    });
  });

  test("forwards prompt delivery, metadata, and resume", async () => {
    const { ctx, calls } = makeContext();
    const runtime = createOpenCodeRuntime(ctx as any);

    const accepted = await runtime.prompt({
      sessionID: "ses_child",
      text: "hello",
      delivery: "queue",
      metadata: { teamID: "ses_lead" },
    });

    expect(accepted).toEqual({ messageID: "inbox_1" });
    expect(calls.prompt[0]).toMatchObject({
      sessionID: "ses_child",
      text: "hello",
      delivery: "queue",
      metadata: { teamID: "ses_lead" },
    });
  });

  test("interrupts a session", async () => {
    const { ctx, calls } = makeContext();
    const runtime = createOpenCodeRuntime(ctx as any);

    await runtime.interrupt("ses_child");
    expect(calls.interrupt).toEqual([{ sessionID: "ses_child" }]);
  });
});
