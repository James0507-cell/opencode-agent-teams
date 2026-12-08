import type {
  CreateChildInput,
  PromptInput,
  RuntimeAgent,
  RuntimeSession,
  TeamRuntime,
} from "../../src/runtime";
import type { ToolContextLike } from "../../src/tools";

export class FakeRuntime implements TeamRuntime {
  readonly agents = new Map<string, RuntimeAgent>();
  readonly sessions = new Map<string, RuntimeSession>();
  readonly prompts: PromptInput[] = [];
  readonly interrupts: string[] = [];
  failNextPrompt = false;
  failNextCreate = false;
  failSessionGet = false;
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
    if (this.failSessionGet) throw new Error("simulated session lookup failure");
    return this.sessions.get(sessionID);
  }

  async createChild(input: CreateChildInput): Promise<{ sessionID: string }> {
    if (this.failNextCreate) {
      this.failNextCreate = false;
      throw new Error("simulated create failure");
    }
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

  async interrupt(sessionID: string): Promise<void> {
    this.interrupts.push(sessionID);
  }}

export function toolContext(
  sessionID: string,
  overrides: Partial<ToolContextLike> = {},
): ToolContextLike {
  return {
    sessionID,
    agent: "build",
    messageID: "msg_1",
    id: "call_1",
    signal: new AbortController().signal,
    ...overrides,
  };
}
