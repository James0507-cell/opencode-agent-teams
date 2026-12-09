import {
  CONVERSATION_TRUNCATION_MARKER,
  type CreateChildInput,
  type PromptInput,
  type RuntimeAgent,
  type RuntimeSession,
  type RuntimeSessionSummary,
  type RuntimeWorktreeEntry,
  type TeamRuntime,
} from "../../src/runtime";
import type { ToolContextLike } from "../../src/tools";

export class FakeRuntime implements TeamRuntime {
  readonly agents = new Map<string, RuntimeAgent>();
  readonly sessions = new Map<string, RuntimeSession>();
  readonly prompts: PromptInput[] = [];
  readonly createInputs: CreateChildInput[] = [];
  readonly interrupts: string[] = [];
  readonly removedSessions: string[] = [];
  readonly createdWorktrees: Array<{ name: string; directory: string }> = [];
  readonly removedWorktrees: string[] = [];
  readonly lastReplies = new Map<string, string>();
  /** Per-session creation times for the orphan sweep; tests set old values to simulate crash leftovers. */
  readonly sessionCreatedAt = new Map<string, number>();
  /** Per-worktree creation times for the orphan sweep; tests set old values to simulate crash leftovers. */
  readonly worktreeCreatedAt = new Map<string, number>();
  /** Per-session conversation text used by getConversationText. */
  readonly conversations = new Map<string, string>();
  /** Fallback conversation text for any session without a map entry. */
  conversation?: string;
  /** Optional hook to simulate work happening while the parent is read. */
  onConversation?: () => void;
  readonly conversationRequests: Array<{
    sessionID: string;
    maxChars: number;
  }> = [];
  failNextPrompt = false;
  /** Record the prompt (host accepted it), then throw — ambiguous failure. */
  acceptThenThrowNextPrompt = false;
  failNextCreate = false;
  failNextInterrupt = false;
  failNextWorktreeCreate = false;
  failNextWorktreeRemove = false;
  failNextRemoveSession = false;
  failSessionGet = false;
  interruptResult = true;
  promptGate?: Promise<void>;
  promptStarted = 0;
  /** Optional gate awaited inside createChild, to hold a spawn in flight. */
  createGate?: Promise<void>;
  createStarted = 0;
  private nextChild = 1;
  private nextWorktree = 1;

  constructor() {
    this.agents.set("general", {
      id: "general",
      mode: "subagent",
      permissions: [{ action: "*", resource: "*", effect: "allow" }],
    });
    this.agents.set("explore", {
      id: "explore",
      mode: "subagent",
      permissions: [
        { action: "*", resource: "*", effect: "allow" },
        { action: "*", resource: "*", effect: "deny" },
        { action: "read", resource: "*", effect: "allow" },
      ],
    });
    this.agents.set("build", { id: "build", mode: "primary" });
    this.sessions.set("ses_lead", { id: "ses_lead", title: "Lead session" });
    this.sessions.set("ses_other_root", {
      id: "ses_other_root",
      title: "Other root",
    });
    this.sessions.set("ses_other_child", {
      id: "ses_other_child",
      parentID: "ses_other_root",
      title: "Other child",
    });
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
    if (input.signal?.aborted) throw new Error("aborted");
    this.createInputs.push(input);
    this.createStarted += 1;
    if (this.createGate) await this.createGate;
    const sessionID = `ses_child_${this.nextChild}`;
    this.nextChild += 1;
    this.sessions.set(sessionID, {
      id: sessionID,
      parentID: input.parentID,
      title: input.title,
      agent: input.agent,
      ...(input.location ? { location: input.location } : {}),
    });
    this.sessionCreatedAt.set(sessionID, Date.now());
    return { sessionID };
  }

  async prompt(input: PromptInput): Promise<{ messageID?: string }> {
    if (this.failNextPrompt) {
      this.failNextPrompt = false;
      throw new Error("simulated prompt failure");
    }
    if (input.signal?.aborted) throw new Error("aborted");
    this.promptStarted += 1;
    if (this.promptGate) await this.promptGate;
    this.prompts.push(input);
    if (this.acceptThenThrowNextPrompt) {
      this.acceptThenThrowNextPrompt = false;
      throw new Error("simulated accept-then-throw prompt failure");
    }
    return { messageID: `inbox_${this.prompts.length}` };
  }

  async interrupt(sessionID: string): Promise<{ interrupted: boolean }> {
    if (this.failNextInterrupt) {
      this.failNextInterrupt = false;
      throw new Error("simulated interrupt failure");
    }
    this.interrupts.push(sessionID);
    return { interrupted: this.interruptResult };
  }

  async getLastAssistantText(sessionID: string): Promise<string | undefined> {
    return this.lastReplies.get(sessionID);
  }

  async getConversationText(
    sessionID: string,
    maxChars: number,
  ): Promise<string | undefined> {
    this.conversationRequests.push({ sessionID, maxChars });
    this.onConversation?.();
    const text = this.conversations.get(sessionID) ?? this.conversation;
    if (!text) return undefined;
    const budget = Math.max(0, Math.floor(maxChars));
    if (text.length <= budget) return text;
    const contentBudget =
      budget - CONVERSATION_TRUNCATION_MARKER.length - 2;
    if (contentBudget <= 0) {
      return CONVERSATION_TRUNCATION_MARKER.slice(0, budget);
    }
    return `${CONVERSATION_TRUNCATION_MARKER}\n\n${text.slice(-contentBudget)}`;
  }

  async removeSession(sessionID: string): Promise<void> {
    if (this.failNextRemoveSession) {
      this.failNextRemoveSession = false;
      throw new Error("simulated session removal failure");
    }
    this.removedSessions.push(sessionID);
    this.sessions.delete(sessionID);
    this.sessionCreatedAt.delete(sessionID);
  }

  async createWorktree(
    name: string,
    signal?: AbortSignal,
  ): Promise<{ directory: string; branch: string }> {
    if (this.failNextWorktreeCreate) {
      this.failNextWorktreeCreate = false;
      throw new Error("simulated worktree create failure");
    }
    if (signal?.aborted) throw new Error("aborted");
    const directory = `/tmp/agent-teams-worktrees/${name}-${this.nextWorktree}`;
    this.nextWorktree += 1;
    this.createdWorktrees.push({ name, directory });
    this.worktreeCreatedAt.set(directory, Date.now());
    return { directory, branch: `wt/${name}` };
  }

  async removeWorktree(
    directory: string,
    signal?: AbortSignal,
  ): Promise<void> {
    if (this.failNextWorktreeRemove) {
      this.failNextWorktreeRemove = false;
      throw new Error("simulated worktree remove failure");
    }
    if (signal?.aborted) throw new Error("aborted");
    this.removedWorktrees.push(directory);
    this.worktreeCreatedAt.delete(directory);
  }

  async listSessions(): Promise<RuntimeSessionSummary[]> {
    return [...this.sessions.values()].map((session) => ({
      id: session.id,
      ...(session.parentID ? { parentID: session.parentID } : {}),
      ...(session.title ? { title: session.title } : {}),
      ...(this.sessionCreatedAt.has(session.id)
        ? { createdAt: this.sessionCreatedAt.get(session.id)! }
        : {}),
    }));
  }

  async listWorktrees(): Promise<RuntimeWorktreeEntry[]> {
    const removed = new Set(this.removedWorktrees);
    return this.createdWorktrees
      .filter((entry) => !removed.has(entry.directory))
      .map((entry) => ({
        directory: entry.directory,
        ...(this.worktreeCreatedAt.has(entry.directory)
          ? { createdAt: this.worktreeCreatedAt.get(entry.directory)! }
          : {}),
      }));
  }
}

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
