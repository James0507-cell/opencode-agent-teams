import type { Plugin } from "@opencode/plugin";
import type { Agent } from "@opencode/schema/agent";
import type { Model } from "@opencode/schema/model";
import type { Session } from "@opencode/schema/session";
import type { PermissionRule } from "./agent-policy";
import { TeamError, type AgentMode, type Delivery, type ModelRef } from "./types";

export interface RuntimeAgent {
  id: string;
  mode: AgentMode;
  permissions?: PermissionRule[];
}

export interface RuntimeSession {
  id: string;
  parentID?: string;
  title?: string;
  agent?: string;
  location?: { directory: string };
  outcome?: "succeeded" | "failed" | "interrupted";
  cost?: number;
  tokens?: {
    input: number;
    output: number;
    reasoning: number;
    cacheRead: number;
    cacheWrite: number;
  };
  time?: {
    busy?: number;
    idle?: number;
  };
}

export interface CreateChildInput {
  parentID: string;
  agent: string;
  title: string;
  model?: ModelRef;
  /** Create the child session in this directory instead of the parent's checkout. */
  location?: { directory: string };
  signal?: AbortSignal;
}

export interface PromptInput {
  sessionID: string;
  text: string;
  delivery: Delivery;
  /** Stable inbox id, so a transport retry returns the original item. */
  id?: string;
  metadata?: Record<string, string>;
  resume?: boolean;
  signal?: AbortSignal;
}

/**
 * The narrow runtime seam used by the coordinator. Tests provide a fake
 * implementation; production provides the OpenCode adapter below.
 */
export interface TeamRuntime {
  getAgent(agentID: string): Promise<RuntimeAgent | undefined>;
  getSession(sessionID: string): Promise<RuntimeSession | undefined>;
  createChild(input: CreateChildInput): Promise<{ sessionID: string }>;
  prompt(input: PromptInput): Promise<{ messageID?: string }>;
  getLastAssistantText(sessionID: string, signal?: AbortSignal): Promise<string | undefined>;
  interrupt(sessionID: string, signal?: AbortSignal): Promise<{ interrupted: boolean }>;
  removeSession(sessionID: string, signal?: AbortSignal): Promise<void>;
  createWorktree(name: string, signal?: AbortSignal): Promise<{ directory: string }>;
  removeWorktree(directory: string, signal?: AbortSignal): Promise<void>;
}

export function createOpenCodeRuntime(ctx: Plugin.Context): TeamRuntime {
  return {
    async getAgent(agentID) {
      try {
        const result = await ctx.agent.get({ agentID: agentID as Agent.ID });
        return {
          id: result.data.id,
          mode: result.data.mode as AgentMode,
          ...(result.data.permissions
            ? { permissions: result.data.permissions as PermissionRule[] }
            : {}),
        };
      } catch (error) {
        if (isNotFoundError(error)) return undefined;
        throw error;
      }
    },

    async getSession(sessionID) {
      try {
        const session = await ctx.session.get({
          sessionID: sessionID as Session.ID,
        });
        return {
          id: session.id,
          parentID: session.parentID,
          title: session.title,
          agent: session.agent,
          ...(session.location
            ? { location: { directory: session.location.directory } }
            : {}),
          outcome: session.outcome,
          cost: session.cost,
          tokens: session.tokens
            ? {
                input: session.tokens.input,
                output: session.tokens.output,
                reasoning: session.tokens.reasoning,
                cacheRead: session.tokens.cache.read,
                cacheWrite: session.tokens.cache.write,
              }
            : undefined,
          time: session.time
            ? { busy: session.time.busy, idle: session.time.idle }
            : undefined,
        };
      } catch (error) {
        if (isNotFoundError(error)) return undefined;
        throw error;
      }
    },

    async createChild(input) {
      const session = await ctx.session.create(
        {
          parentID: input.parentID as Session.ID,
          agent: input.agent as Agent.ID,
          title: input.title,
          model: input.model as Model.Ref | undefined,
          ...(input.location ? { location: input.location } : {}),
        },
        input.signal ? { signal: input.signal } : undefined,
      );
      return { sessionID: session.id };
    },

    async prompt(input) {
      const accepted = await ctx.session.prompt(
        {
          sessionID: input.sessionID as Session.ID,
          id: input.id,
          text: input.text,
          delivery: input.delivery,
          metadata: input.metadata,
          resume: input.resume,
        },
        input.signal ? { signal: input.signal } : undefined,
      );
      return { messageID: accepted.id };
    },

    async getLastAssistantText(sessionID, signal) {
      const messages = await ctx.session.context(
        { sessionID: sessionID as Session.ID },
        signal ? { signal } : undefined,
      );
      for (let index = messages.length - 1; index >= 0; index -= 1) {
        const message = messages[index]!;
        if (message.type !== "assistant") continue;
        const text = message.content
          .filter((part) => part.type === "text")
          .map((part) => part.text)
          .join("\n")
          .trim();
        if (text) return text;
      }
      return undefined;
    },

    async interrupt(sessionID, signal) {
      const result = await ctx.session.interrupt(
        { sessionID: sessionID as Session.ID },
        signal ? { signal } : undefined,
      );
      return { interrupted: result.interrupted };
    },

    async removeSession(sessionID, signal) {
      await ctx.session.remove(
        { sessionID: sessionID as Session.ID },
        signal ? { signal } : undefined,
      );
    },

    async createWorktree(name, signal) {
      if (signal?.aborted) {
        throw new TeamError("ABORTED", "Worktree creation was aborted.");
      }
      try {
        const worktree = await ctx.worktree.create(
          {
            projectID: ctx.location.project.id,
            name,
          },
          signal ? { signal } : undefined,
        );
        return { directory: worktree.directory };
      } catch (error) {
        if (signal?.aborted) {
          throw new TeamError("ABORTED", "Worktree creation was aborted.");
        }
        throw new TeamError(
          "WORKTREE_CREATE_FAILED",
          `Could not create worktree "${name}".`,
          { name, cause: String(error) },
        );
      }
    },

    async removeWorktree(directory, signal) {
      if (signal?.aborted) {
        throw new TeamError("ABORTED", "Worktree removal was aborted.");
      }
      try {
        // Never discard uncommitted work implicitly. A dirty worktree fails to
        // remove and the caller reports that failure to the lead.
        await ctx.worktree.remove(
          {
            projectID: ctx.location.project.id,
            directory,
            force: false,
          },
          signal ? { signal } : undefined,
        );
      } catch (error) {
        if (signal?.aborted) {
          throw new TeamError("ABORTED", "Worktree removal was aborted.");
        }
        throw new TeamError(
          "WORKTREE_REMOVE_FAILED",
          `Could not remove worktree "${directory}".`,
          { directory, cause: String(error) },
        );
      }
    },
  };
}

/**
 * OpenCode surfaces not-found errors as a tagged protocol error or an HTTP 404
 * wrapper. Treat only those as "missing"; transient failures must not delete
 * roster state or masquerade as a missing agent.
 */
export function isNotFoundError(error: unknown): boolean {
  if (typeof error !== "object" || error === null) return false;
  const value = error as {
    _tag?: unknown;
    status?: unknown;
    cause?: {
      _tag?: unknown;
      status?: unknown;
      response?: { status?: unknown } | undefined;
    } | undefined;
    response?: { status?: unknown } | undefined;
  };
  const tags = [value._tag, value.cause?._tag];
  if (
    tags.some(
      (tag) => typeof tag === "string" && tag.endsWith("NotFoundError"),
    )
  ) {
    return true;
  }
  return (
    value.status === 404 ||
    value.cause?.status === 404 ||
    value.cause?.response?.status === 404 ||
    value.response?.status === 404
  );
}
