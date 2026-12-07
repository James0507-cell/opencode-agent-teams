import { describe, expect, test } from "bun:test";
import { DEFAULT_CONFIG } from "../src/config";
import type {
  CreateChildInput,
  PromptInput,
  RuntimeAgent,
  RuntimeSession,
  TeamRuntime,
} from "../src/runtime";
import { TeamService } from "../src/service";
import { MemoryTeamStore } from "../src/store";
import { TeamError } from "../src/types";

class FakeRuntime implements TeamRuntime {
  readonly agents = new Map<string, RuntimeAgent>();
  readonly sessions = new Map<string, RuntimeSession>();
  readonly prompts: PromptInput[] = [];
  readonly interrupts: string[] = [];
  failNextPrompt = false;
  private nextChild = 1;

  constructor() {
    this.agents.set("general", { id: "general", mode: "subagent" });
    this.agents.set("build", { id: "build", mode: "primary" });
    this.sessions.set("ses_lead", { id: "ses_lead", title: "Lead session" });
  }

  async getAgent(agentID: string): Promise<RuntimeAgent | undefined> {
    return this.agents.get(agentID);
  }

  async getSession(sessionID: string): Promise<RuntimeSession | undefined> {
    return this.sessions.get(sessionID);
  }

  async createChild(input: CreateChildInput): Promise<{ sessionID: string }> {
    const sessionID = `ses_child_${this.nextChild}`;
    this.nextChild += 1;
    this.sessions.set(sessionID, {
      id: sessionID,
      parentID: input.parentID,
      title: input.title,
      agent: input.agent,
    });
    return { sessionID };
  }

  async prompt(input: PromptInput): Promise<{ messageID?: string }> {
    if (this.failNextPrompt) {
      this.failNextPrompt = false;
      throw new Error("simulated prompt failure");
    }
    this.prompts.push(input);
    return { messageID: `inbox_${this.prompts.length}` };
  }

  async wait(): Promise<void> {}

  async interrupt(sessionID: string): Promise<void> {
    this.interrupts.push(sessionID);
  }
}

function setup(maxMembers = 3) {
  const runtime = new FakeRuntime();
  const store = new MemoryTeamStore();
  const service = new TeamService({
    store,
    runtime,
    config: { ...DEFAULT_CONFIG, maxMembers, maxTasks: 10, waitTimeoutMs: 1000 },
    now: () => 100,
  });
  return { runtime, store, service };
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

  test("returns timedOut when a wait is aborted", async () => {
    const { service } = setup();
    await service.spawn("ses_lead", { name: "reviewer", task: "Review" });
    const abort = new AbortController();
    const waiting = service.wait("ses_lead", 1000, abort.signal);
    abort.abort();
    const result = await waiting;
    expect(result.timedOut).toBe(true);
  });
});
