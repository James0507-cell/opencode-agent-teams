import type { Plugin } from "@opencode/plugin";
import type { Agent } from "@opencode/schema/agent";
import type { Model } from "@opencode/schema/model";
import type { Session } from "@opencode/schema/session";
import type { AgentMode, Delivery, ModelRef } from "./types";

export interface RuntimeAgent {
  id: string;
  mode: AgentMode;
}

export interface RuntimeSession {
  id: string;
  parentID?: string;
  title?: string;
  agent?: string;
}

export interface CreateChildInput {
  parentID: string;
  agent: string;
  title: string;
  metadata: Record<string, unknown>;
  model?: ModelRef;
}

export interface PromptInput {
  sessionID: string;
  text: string;
  delivery: Delivery;
  metadata?: Record<string, unknown>;
  resume?: boolean;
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
  interrupt(sessionID: string): Promise<void>;
}

export function createOpenCodeRuntime(ctx: Plugin.Context): TeamRuntime {
  return {
    async getAgent(agentID) {
      try {
        const result = await ctx.agent.get({ agentID: agentID as Agent.ID });
        return {
          id: result.data.id,
          mode: result.data.mode as AgentMode,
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
        };
      } catch (error) {
        if (isNotFoundError(error)) return undefined;
        throw error;
      }
    },

    async createChild(input) {
      const session = await ctx.session.create({
        parentID: input.parentID as Session.ID,
        agent: input.agent as Agent.ID,
        title: input.title,
        model: input.model as Model.Ref | undefined,
        metadata: input.metadata as any,
      });
      return { sessionID: session.id };
    },

    async prompt(input) {
      const accepted = await ctx.session.prompt({
        sessionID: input.sessionID as Session.ID,
        text: input.text,
        delivery: input.delivery,
        metadata: input.metadata as any,
        resume: input.resume,
      });
      return { messageID: accepted.id };
    },

    async interrupt(sessionID) {
      await ctx.session.interrupt({ sessionID: sessionID as Session.ID });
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
    cause?: { _tag?: unknown; status?: unknown } | undefined;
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
    value.response?.status === 404
  );
}
